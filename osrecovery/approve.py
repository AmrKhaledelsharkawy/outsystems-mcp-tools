"""Clicks Allow on Studio's "connect" prompt, for an unattended server whose Studio account is read-only.

An approved agent can read and modify what Studio has open, so this acts only on a machine where an administrator
(or the person, through `enable`, for 30 days) declared the read-only account in HKLM\\SOFTWARE\\OSRecovery (ApproveAccount, ApproveEnvironment, Reader). Nothing
on the command line can set those. It cannot check the account's rights: keep the account read-only on the platform.
"""

import json
import subprocess
import threading
import time
from datetime import UTC, datetime
from pathlib import Path

from publish import dialogs_of, refused
from publish_hook import fold

KEY = r"SOFTWARE\OSRecovery"
NAMES = ("ApproveAccount", "ApproveEnvironment", "Reader")


def machine_config() -> dict:
    """The values only an administrator can write; {} when any is missing."""
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, KEY, 0, winreg.KEY_READ | winreg.KEY_WOW64_64KEY) as key:
            found = {name: str(winreg.QueryValueEx(key, name)[0]).strip() for name in NAMES}
            try:
                found["Expires"] = str(winreg.QueryValueEx(key, "Expires")[0])
            except FileNotFoundError:
                pass  # an administrator's server setup does not expire
    except OSError:
        return {}
    return found if all(found.values()) else {}


def expired(config: dict) -> bool:
    if "Expires" not in config:
        return False
    try:
        return datetime.fromisoformat(config["Expires"]) <= datetime.now(UTC)
    except (ValueError, TypeError):
        return True


def signed_in(reader: str) -> tuple[str, str]:
    """(user, environment) of the Studio the module reader is inside; blanks when it cannot say."""
    try:
        done = subprocess.run([reader, "studio", "status"], capture_output=True, text=True, encoding="utf-8",
                              timeout=60, check=False)
        status = json.loads(done.stdout)
        return str(status.get("user") or ""), str(status.get("environment") or "")
    except (OSError, subprocess.TimeoutExpired, ValueError, AttributeError):
        return "", ""


def asks_for(lines: list[str], client: str) -> bool:
    """Whether this is the connect prompt of exactly this client."""
    text = fold("".join(lines))
    buttons = {fold(line) for line in lines}
    return (fold("agent to connect?") in text and fold(f'agent "{client}" is trying to connect') in text
            and {fold("Allow"), fold("Deny")} <= buttons)


def declared(config: dict) -> str:
    """Why this machine may not approve; '' when it may."""
    if not config:
        return f"Nobody has allowed this here: run 'enable', or set {', '.join(NAMES)} in HKLM\\{KEY}."
    if expired(config):
        return "The consent has expired: run 'enable' again."
    user, environment = signed_in(config["Reader"])
    if (user.casefold(), environment.casefold()) != (
            config["ApproveAccount"].casefold(), config["ApproveEnvironment"].casefold()):
        return "Studio is not signed in as the declared account and environment."
    return ""


def approve(ui, client: str, apply: bool, config: dict | None = None, timeout: float = 15.0) -> dict:
    """Allow `client` to connect. Dry run unless `apply`."""
    config = machine_config() if config is None else config
    why = declared(config)
    if why:
        return refused(why)
    if not ui.accessible():
        return refused("The session is locked.", "SESSION_UNAVAILABLE")
    dialogs = dialogs_of(ui.windows())
    if len(dialogs) != 1:
        return refused(f"Expected one dialog, found {len(dialogs)}.", "AMBIGUOUS_TARGET")
    hwnd = dialogs[0].hwnd
    with ui.drawn(hwnd):
        _, found = ui.main_text(hwnd, 2)
        if not asks_for([label for _, _, label in found], client):
            return refused(f"The dialog is not the connect prompt of '{client}'.", "AMBIGUOUS_TARGET")
        buttons = [(x, y) for x, y, label in found if fold(label) == fold("Allow")]
        if len(buttons) != 1:
            return refused("No single Allow button was read.", "AMBIGUOUS_TARGET")
        if not apply:
            return {"status": "READY", "acted": False, "reason": "Dry run. Add --apply to allow the connection."}
        ui.click(hwnd, *buttons[0])
        start = time.monotonic()
        while time.monotonic() - start < timeout:
            time.sleep(1)
            if all(w.hwnd != hwnd for w in ui.windows()):
                return {"status": "APPROVED", "acted": True, "client": client, "account": config["ApproveAccount"],
                        "reason": "The prompt closed after Allow."}
    return {"status": "NOT_CONFIRMED", "acted": True, "reason": "The prompt is still up after the click."}


def connect(ui, studio, client: str, token_file: str, apply: bool, config: dict | None = None,
            wait: float = 60.0) -> dict:
    """Ask Studio for a session token, allow that request, and save the token. Dry run unless `apply`."""
    config = machine_config() if config is None else config
    why = declared(config)  # before anything is requested: elsewhere no prompt is raised
    if why:
        return refused(why)
    if dialogs_of(ui.windows()):
        return refused("A dialog is already up: run 'inspect' first.")
    if not apply:
        return {"status": "READY", "acted": False, "reason": "Dry run. Add --apply to request and allow a token."}

    answer: list = []

    def ask():
        try:
            answer.append(studio.request_token(client))
        except (OSError, ValueError, KeyError) as error:
            answer.append(error)

    asking = threading.Thread(target=ask, daemon=True)
    asking.start()
    start = time.monotonic()
    while not dialogs_of(ui.windows()) and not answer and time.monotonic() - start < wait:
        time.sleep(1)
    if answer and isinstance(answer[0], OSError):
        return refused("Studio's MCP server did not answer: start it (Edit > MCP Server).", "SESSION_UNAVAILABLE")
    time.sleep(2)  # let the prompt draw
    clicked = not (answer and isinstance(answer[0], str))  # it may have been allowed without this tool
    if clicked:
        allowed = approve(ui, client, True, config)
        asking.join(30 if allowed["status"] == "APPROVED" else 5)
        if not (answer and isinstance(answer[0], str)):
            if allowed["status"] == "APPROVED":
                return {"status": "NOT_CONFIRMED", "acted": True, "reason": "Allowed, but no token came back."}
            return {**allowed, "reason": allowed["reason"] + " The request is unanswered or refused."}
        clicked = allowed["status"] == "APPROVED"
    Path(token_file).write_text(answer[0], encoding="utf-8")
    return {"status": "APPROVED", "acted": True, "clicked": clicked, "client": client, "tokenFile": str(token_file),
            "reason": "Token saved. It was not printed."
                      + ("" if clicked else " The request was allowed without a click from this tool.")}
