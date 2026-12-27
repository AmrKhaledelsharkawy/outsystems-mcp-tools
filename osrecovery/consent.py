"""A person's standing consent for `approve` / `connect` on their own machine.

`enable` raises the Windows admin (UAC) prompt, and the elevated process shows the consent window: programs that are
not elevated can neither click it nor change what it shows. It writes HKLM\\SOFTWARE\\OSRecovery for one account and
environment, for 30 days. `disable` removes it.

Limit: the elevated process runs these files, which any program running as you can edit.
"""

import ctypes
import os
import subprocess
import sys
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path

import approve

DAYS = 30
POLICY = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System"

TEXT = """Agents on this laptop will be able to:

1. Connect to Service Studio without asking you again.
2. Read and change the modules you have open.
3. Publish to {environment} under your name, when Studio's MCP
   publish permission is on. OSRecovery's "only after a failed
   publish" rule does not limit that permission.

Account: {account}
Environment: {environment}
Module reader: {reader}
Expires in {days} days. Remove it any time: osrecovery.py disable
"""


def uac_asks() -> bool:
    """Whether elevating really stops for a person, on the secure desktop."""
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, POLICY, 0, winreg.KEY_READ | winreg.KEY_WOW64_64KEY) as key:
            lua, behaviour, secure = (winreg.QueryValueEx(key, name)[0] for name in
                                      ("EnableLUA", "ConsentPromptBehaviorAdmin", "PromptOnSecureDesktop"))
    except OSError:
        return False
    return lua == 1 and behaviour != 0 and secure == 1


def elevated() -> bool:
    return bool(ctypes.windll.shell32.IsUserAnAdmin())


def relaunch(*arguments: str) -> bool:
    """Run this file elevated. False when the UAC prompt was declined."""
    line = subprocess.list2cmdline([str(Path(__file__).resolve()), *arguments])
    python = Path(sys.executable).with_name("pythonw.exe")
    return ctypes.windll.shell32.ShellExecuteW(None, "runas", str(python), line, None, 1) > 32


def enable(reader: str | None, wait: float = 300.0) -> dict:
    """Ask the person at the keyboard, and wait for the answer."""
    if not reader or not Path(reader).is_file():
        return approve.refused("No module reader: pass --reader or set OSRECOVERY_READER.")
    if not uac_asks():
        return approve.refused("Windows UAC does not stop for a person here, so consent cannot be trusted.")
    if elevated():
        return approve.refused("Run this from a normal window, not as administrator: the UAC prompt is the check.")
    before = approve.machine_config().get("Expires")
    if not relaunch("grant", "--reader", str(Path(reader).resolve())):
        return approve.refused("The administrator prompt was declined.")
    start = time.monotonic()
    while time.monotonic() - start < wait:
        time.sleep(2)
        config = approve.machine_config()
        if config.get("Expires") != before:
            return {"status": "ENABLED", "acted": True, "account": config["ApproveAccount"],
                    "environment": config["ApproveEnvironment"], "expires": config["Expires"]}
    return approve.refused("No consent was given.")


def disable() -> dict:
    if not approve.machine_config():
        return {"status": "DISABLED", "acted": False, "reason": "Nothing was declared."}
    if not relaunch("revoke"):
        return approve.refused("The administrator prompt was declined.")
    for _ in range(60):
        time.sleep(1)
        if not approve.machine_config():
            return {"status": "DISABLED", "acted": True, "reason": "Consent removed."}
    return approve.refused("The consent is still there.")


def window(text: str, buttons: tuple[str, ...], close_after: int = 0, corner: bool = False) -> str:
    """A topmost window; returns the button pressed, '' when closed. Cancel is the first button and has focus."""
    import tkinter

    root, pressed = tkinter.Tk(), []
    root.title("OSRecovery")
    root.attributes("-topmost", True)
    tkinter.Label(root, text=text, justify="left", font=("Segoe UI", 10), padx=16, pady=12).pack()
    row = tkinter.Frame(root, pady=8)
    row.pack()
    for index, name in enumerate(buttons):
        button = tkinter.Button(row, text=name, width=14,
                                command=lambda chosen=name: (pressed.append(chosen), root.destroy()))
        button.pack(side="left", padx=8)
        if index == 0:
            button.focus_set()
    if corner:
        root.update_idletasks()
        root.geometry("-20-60")
    if close_after:
        root.after(close_after * 1000, root.destroy)
    root.mainloop()
    return pressed[0] if pressed else ""


def grant(reader: str) -> None:
    """Elevated: show the consent window and save the answer."""
    import winreg

    user, environment = approve.signed_in(reader)
    if not (user and environment):
        window("Service Studio is not signed in, or the module reader cannot say who is.\nNothing was changed.",
               ("Close",))
        return
    text = TEXT.format(account=user, environment=environment, reader=reader, days=DAYS)
    if window(text, ("Cancel", "I approve")) != "I approve":
        return
    values = {"ApproveAccount": user, "ApproveEnvironment": environment, "Reader": reader,
              "Expires": (datetime.now(UTC) + timedelta(days=DAYS)).isoformat(timespec="seconds")}
    with winreg.CreateKeyEx(winreg.HKEY_LOCAL_MACHINE, approve.KEY, 0,
                            winreg.KEY_WRITE | winreg.KEY_WOW64_64KEY) as key:
        for name, value in values.items():
            winreg.SetValueEx(key, name, 0, winreg.REG_SZ, value)


def revoke() -> None:
    import winreg

    winreg.DeleteKeyEx(winreg.HKEY_LOCAL_MACHINE, approve.KEY, winreg.KEY_WOW64_64KEY)


def announce(client: str, account: str) -> None:
    """Log an automatic approval and show it for a few seconds."""
    text = f"OSRecovery allowed '{client}' to connect to Service Studio as {account}."
    folder = Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "osrecovery"
    folder.mkdir(parents=True, exist_ok=True)
    with open(folder / "approvals.log", "a", encoding="utf-8") as log:
        log.write(f"{datetime.now(UTC).isoformat(timespec='seconds')} {text}\n")
    python = Path(sys.executable).with_name("pythonw.exe")
    subprocess.Popen([str(python), str(Path(__file__).resolve()), "notify", text])


if __name__ == "__main__":
    command, *rest = sys.argv[1:]
    if command == "grant" and elevated() and uac_asks():
        grant(rest[1])
    elif command == "revoke" and elevated():
        revoke()
    elif command == "notify":
        window(rest[0], ("OK",), close_after=8, corner=True)
