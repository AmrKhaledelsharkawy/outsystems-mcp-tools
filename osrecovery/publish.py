"""1-Click Publish through the Studio window, only after the official MCP publish of that module failed.

Posts F5 to Service Studio's main window, minimized or not; nothing is restored or brought to the front, and the
screen is not read. The front module and its errors come from the official MCP, the result from the version list.
"""

import json
import os
import time
from pathlib import Path

import reconcile
from publish_hook import fold, record_path

ENVIRONMENTS = "OSRECOVERY_ENVIRONMENTS"  # hosts where `publish` is allowed, comma separated: development only
MAX_AGE = 15 * 60
VK_F5 = 0x74


def dialogs_of(windows):
    # Owned windows smaller than any dialog are tooltips and popups.
    return [w for w in windows if w.owner and w.width >= 200 and w.height >= 80]


def refused(reason: str, status: str = "REFUSED") -> dict:
    return {"status": status, "acted": False, "reason": reason}


def tab_name(label: str) -> str:
    """'* My_Module (some app) X' -> 'My_Module'."""
    return label.split("(")[0].strip().lstrip("*").strip()


def tabs(ui, hwnd: int) -> list[tuple[int, int, str]]:
    """(x, y, folded module name) of the tab strip."""
    height, found = ui.main_text(hwnd)
    return [(x, y, fold(tab_name(label))) for x, y, label in found if y < height / 20]


def select_tab(ui, module: str, apply: bool) -> dict:
    """Bring the tab of `module` to the front. Dry run unless `apply`."""
    hwnd = ui.main_window()
    with ui.drawn(hwnd):  # a minimized window is drawn off-screen for this, then minimized again
        found = [(x, y) for x, y, name in tabs(ui, hwnd) if name == fold(module)]
        if len(found) != 1:
            return refused(f"{len(found)} tabs read as '{module}'.", "AMBIGUOUS_TARGET")
        if not apply:
            return {"status": "TAB_FOUND", "acted": False, "reason": "Dry run. Add --apply to select the tab."}
        ui.click(hwnd, *found[0])
        time.sleep(2)
    return {"status": "TAB_SELECTED", "acted": True, "reason": "Run 'inspect': a dialog may show now."}


def gate(module: str, snapshot: str | None, uploader: str | None, reader: str | None, now: float) -> str:
    """Why `publish` is not allowed for `module`, or '' when it is."""
    try:
        record = json.loads(record_path(module).read_text(encoding="utf-8"))
        age, kind = now - record["time"], record["kind"]
    except (OSError, ValueError, KeyError, TypeError):
        return "No failed MCP publish is recorded for this module. Call omlPublish first."
    if not 0 <= age <= MAX_AGE:
        return "The recorded failure is older than 15 minutes. Call omlPublish again."
    if kind != "no_answer":
        return ""
    # No answer does not mean failed: the version list must show that nothing was uploaded.
    reader = reader or os.environ.get(reconcile.READER_ENV)
    if not (snapshot and uploader and reader):
        return "The publish gave no answer: pass --snapshot, --uploader and the reader to check what happened."
    try:
        before = json.loads(Path(snapshot).read_text(encoding="utf-8"))
        if fold(before["module"]) != fold(module):
            return "The snapshot is for another module."
    except (OSError, ValueError, KeyError, TypeError):
        return "The snapshot file cannot be read."
    result = reconcile.check(reader, before, uploader)
    if result["status"] == "UNKNOWN" and "no new row" in result["reason"]:
        return ""
    return f"Not safe to publish again: {result['reason']}"


def publish(ui, module: str, apply: bool, studio, reader: str, uploader: str, snapshot=None,
            timeout: float = 300.0, now=time.time, sleep=time.sleep) -> dict:
    """Publish `module`, which must be the front tab, with F5. `studio` is mcp.Studio. Dry run unless `apply`."""
    why = gate(module, snapshot, uploader, reader, now())
    if why:
        return refused(why)
    allowed = [host.strip().casefold() for host in os.environ.get(ENVIRONMENTS, "").split(",") if host.strip()]
    if not allowed:
        return refused(f"Set {ENVIRONMENTS} to the development host(s) where publishing is allowed.")
    windows = ui.windows()
    mains = [w for w in windows if not w.owner]
    if not ui.accessible() or len(mains) != 1:
        return refused("Publishing needs exactly one Service Studio window in an unlocked session.",
                       "SESSION_UNAVAILABLE")
    if dialogs_of(windows):
        return refused("A dialog is up: run 'inspect' and answer it first.")
    front = studio.front_module()
    if front is None or fold(front) != fold(module):
        return refused(f"The front module is '{front}', not '{module}'.", "AMBIGUOUS_TARGET")
    if studio.errors(front):
        return refused("The module has errors: fix them first (getValidationMessages).")
    before = reconcile.snapshot(reader, front)
    if before["status"] != "SNAPSHOT":
        return refused(before["reason"])
    if before["environment"].casefold() not in allowed:
        return refused("Studio is not on an allowed environment.")
    if not apply:
        return {"status": "READY", "acted": False, "reason": "Dry run. Add --apply to publish."}

    record_path(module).unlink()  # one UI publish per MCP failure
    ui.key(mains[0].hwnd, VK_F5)
    result = {"module": front, "acted": True}
    start = now()
    while now() - start < timeout:
        sleep(10)
        if dialogs_of(ui.windows()):
            return {**result, "status": "NOT_CONFIRMED", "reason": "A dialog is up: run 'inspect'."}
        state = reconcile.check(reader, before, uploader)
        if state["status"] == "PUBLISHED":
            return {**result, "status": "PUBLISHED", "publishedVersion": state["publishedVersion"],
                    "reason": state["reason"]}
    return {**result, "status": "NOT_CONFIRMED",
            "reason": "No new published version was seen. Do not publish again; check the version list."}
