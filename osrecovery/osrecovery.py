"""OS Recovery: inspect Service Studio dialogs; close only verified ones, with their own close (X).

    python osrecovery.py inspect
    python osrecovery.py keep-open --module MODULE [--apply]
    python osrecovery.py skip-dependencies [--apply]
    python osrecovery.py select-tab --module MODULE [--apply]
    python osrecovery.py publish --module MODULE [--apply]     (only after a failed omlPublish)
    python osrecovery.py publish-snapshot --module MODULE --out FILE
    python osrecovery.py publish-check --snapshot FILE --uploader USER

Prints one JSON object. Nothing is saved or discarded. Only select-tab and publish post input (a tab click, F5),
to Studio's own window, without moving the cursor or focus.
OCR text is returned only with --evidence.
"""

import argparse
import contextlib
import ctypes
import json
import os
import re
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

import approve
import consent
import mcp
import publish
import reconcile
from publish import dialogs_of
from publish_hook import fold

PROCESS = "servicestudio.exe"
# Dialogs captured on Service Studio 11.55.102, each with X seen live: close prompts 'save' and 'upload' (never-saved
# module) keep the module open; the dependency warning on open cancels, and the module then opens.
SAVE_PROMPT = re.compile(
    r"do\s*you\s*want\s*to\s*(?P<verb>save|upload)\s*the\s*changes\s*to\s*the\s*'?\s*(?P<module>[\w ]+?)\s*'?\s*module\s*before\s*closing",
    re.IGNORECASE,
)

# Window title each recognised dialog had in its capture; another title is not that dialog.
TITLES = {
    "save_prompt": "Service Studio",
    "upload_prompt": "Service Studio",
    "incompatible_dependencies": "Incompatible or missing dependencies found",
}

# Why each recognised dialog may be closed.
REASONS = {
    "save_prompt": "Save prompt on close; 'keep-open' changes nothing.",
    "upload_prompt": "Upload prompt on close of a never-saved module; 'keep-open' changes nothing.",
    "incompatible_dependencies": (
        "Dependency warning on open; 'skip-dependencies' cancels it. Then refresh the references with the official MCP."
    ),
}


@dataclass(frozen=True)
class Window:
    hwnd: int
    pid: int
    owner: int
    title: str
    width: int
    height: int
    minimized: bool


def classify(lines: list[str]) -> dict:
    text = " ".join(lines)
    match = SAVE_PROMPT.search(text)
    buttons = re.sub(r"[^a-z]", "", text.lower())
    if match and "keepopen" in buttons:
        verb, module = match["verb"].lower(), match["module"].strip()
        if verb == "save" and "dontsave" in buttons:
            return {"dialogType": "save_prompt", "module": module, "allowedActions": ["keep-open"]}
        if verb == "upload" and "dontupload" in buttons:
            return {"dialogType": "upload_prompt", "module": module, "allowedActions": ["keep-open"]}
    if all(word in buttons for word in ("incompatibleormissingdependencies", "managedependencies", "cancel")):
        return {"dialogType": "incompatible_dependencies", "module": None, "allowedActions": ["skip-dependencies"]}
    return {"dialogType": "unknown", "module": None, "allowedActions": []}


def inspect(ui) -> dict:
    if not ui.accessible():
        return {"status": "SESSION_UNAVAILABLE", "reason": "No access to the input desktop (locked session?)."}
    windows = ui.windows()
    mains = [w for w in windows if not w.owner]
    if not mains:
        return {"status": "SESSION_UNAVAILABLE", "reason": "No visible Service Studio window."}
    dialogs = dialogs_of(windows)
    if not dialogs:
        return {"status": "NO_BLOCKER", "reason": "No dialog window. In-window overlays are not detected."}
    if len(dialogs) > 1:
        return {
            "status": "AMBIGUOUS_TARGET",
            "reason": f"{len(dialogs)} dialog windows are open.",
            "windowIds": [w.hwnd for w in dialogs],
        }
    window = dialogs[0]
    if ui.hung(window.hwnd):  # capture waits on the target's message loop
        return {"status": "SESSION_UNAVAILABLE", "reason": "Service Studio is not responding; dialog not read."}
    lines = ui.read(window.hwnd)
    found = classify(lines)
    if window.title != TITLES.get(found["dialogType"]):
        found = {"dialogType": "unknown", "module": None, "allowedActions": []}
    result = {"windowId": window.hwnd, "processId": window.pid, "title": window.title, "evidence": lines, **found}
    if found["allowedActions"]:
        return {"status": "RECOVERABLE", "reason": REASONS[found["dialogType"]], **result}
    return {"status": "UNKNOWN_DIALOG", "reason": "Not a verified dialog. Ask the developer.", **result}


def keep_open(ui, module: str, apply: bool, timeout: float = 5.0) -> dict:
    """Dismiss the close prompt for `module`, leaving it open and unsaved. Dry run unless `apply`."""
    return dismiss(ui, "keep-open", module, apply, timeout)


def skip_dependencies(ui, apply: bool, timeout: float = 5.0) -> dict:
    """Cancel the dependency warning (it names no module). Dry run unless `apply`."""
    return dismiss(ui, "skip-dependencies", None, apply, timeout)


def dismiss(ui, action: str, module: str | None, apply: bool, timeout: float) -> dict:
    """Close the one dialog that allows `action`.

    `acted` says whether WM_CLOSE was posted, also when something failed afterwards.
    """
    posted = False
    try:
        state = inspect(ui)
        if state["status"] != "RECOVERABLE":
            return {**state, "acted": False}
        if action not in state["allowedActions"]:
            return {**state, "status": "AMBIGUOUS_TARGET", "acted": False,
                    "reason": f"'{action}' is not allowed on this dialog."}
        if module is not None and fold(state["module"]) != fold(module):
            return {**state, "status": "AMBIGUOUS_TARGET", "acted": False,
                    "reason": f"The prompt is for '{state['module']}', not '{module}'."}
        if not apply:
            return {**state, "acted": False, "reason": "Dry run. Add --apply to dismiss the dialog."}
        # Re-read immediately before acting: the window or its content may have changed.
        again = inspect(ui)
        same = ("status", "windowId", "processId", "dialogType", "module")
        if any(again.get(key) != state[key] for key in same):
            return {**again, "status": "AMBIGUOUS_TARGET", "acted": False,
                    "reason": "The dialog changed; nothing done."}
        ui.close(state["windowId"])
        posted = True
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if all(w.hwnd != state["windowId"] for w in ui.windows()):
                return dismissed(inspect(ui), state["module"])
            time.sleep(0.2)
        return {**state, "status": "UNKNOWN_DIALOG", "allowedActions": [], "acted": True,
                "reason": "The dialog is still there. Do not retry."}
    except Exception as error:  # noqa: BLE001 (fail closed)
        reason = f"{type(error).__name__}: {error}"
        if posted:
            reason = f"The close was sent, then checking failed ({reason}). Do not retry; ask the developer."
        return {"status": "SESSION_UNAVAILABLE", "acted": posted, "reason": reason}


def dismissed(after: dict, module: str | None) -> dict:
    """Result of a close that worked. Whatever is up now is nested, so it cannot pass for this run's target."""
    result = {"status": "NO_BLOCKER", "acted": True, "module": module,
              "reason": "Dialog dismissed. Confirm with the official MCP before carrying on."}
    if after["status"] != "NO_BLOCKER":
        after.pop("evidence", None)
        result.update(status="NOT_CLEAR", next=after,
                      reason="Dialog dismissed, but Studio is not clear: see 'next', then run 'inspect'.")
    return result


class WindowsUi:
    """Win32 adapter. Window-handle targeted: PrintWindow capture and WM_CLOSE only."""

    def __init__(self):
        from ctypes import wintypes

        self.wt = wintypes
        self.user32 = ctypes.WinDLL("user32", use_last_error=True)
        self.kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
        self.kernel32.OpenProcess.restype = wintypes.HANDLE
        self.kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        self.kernel32.QueryFullProcessImageNameW.argtypes = [
            wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
        self.user32.GetWindow.restype = wintypes.HWND
        self.user32.GetWindow.argtypes = [wintypes.HWND, wintypes.UINT]
        self.user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        self.user32.OpenInputDesktop.restype = wintypes.HANDLE
        self.user32.OpenInputDesktop.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        self.user32.CloseDesktop.argtypes = [wintypes.HANDLE]
        self.user32.IsHungAppWindow.argtypes = [wintypes.HWND]
        self.user32.ChildWindowFromPointEx.restype = wintypes.HWND
        self.user32.ChildWindowFromPointEx.argtypes = [wintypes.HWND, wintypes.POINT, wintypes.UINT]
        self.user32.MapWindowPoints.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_void_p, wintypes.UINT]
        self.user32.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                             ctypes.c_int, wintypes.UINT]
        self.user32.GetWindowPlacement.argtypes = self.user32.SetWindowPlacement.argtypes = [
            wintypes.HWND, ctypes.c_void_p]

    def accessible(self) -> bool:
        """False when the input desktop cannot be opened, as expected of a locked session (unverified live)."""
        desktop = self.user32.OpenInputDesktop(0, False, 0x0001)  # DESKTOP_READOBJECTS
        if not desktop:
            return False
        self.user32.CloseDesktop(desktop)
        return True

    def hung(self, hwnd: int) -> bool:
        return bool(self.user32.IsHungAppWindow(hwnd))

    def _image(self, pid: int) -> str:
        handle = self.kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return ""
        try:
            buffer = ctypes.create_unicode_buffer(1024)
            size = self.wt.DWORD(len(buffer))
            ok = self.kernel32.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size))
            return Path(buffer.value).name.lower() if ok else ""
        finally:
            self.kernel32.CloseHandle(handle)

    def windows(self) -> list[Window]:
        found: list[Window] = []
        callback_type = ctypes.WINFUNCTYPE(self.wt.BOOL, self.wt.HWND, self.wt.LPARAM)

        errors: list[Exception] = []

        def add(hwnd):
            if not self.user32.IsWindowVisible(hwnd):
                owner = self.user32.GetWindow(hwnd, 4)  # a minimized owner hides its dialogs
                if not (owner and self.user32.IsIconic(owner)):
                    return
            pid = self.wt.DWORD()
            self.user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            if self._image(pid.value) != PROCESS:
                return
            rect = self.wt.RECT()
            self.user32.GetWindowRect(hwnd, ctypes.byref(rect))
            title = ctypes.create_unicode_buffer(512)
            self.user32.GetWindowTextW(hwnd, title, len(title))
            found.append(Window(
                hwnd=hwnd, pid=pid.value, owner=self.user32.GetWindow(hwnd, 4) or 0, title=title.value,
                width=rect.right - rect.left, height=rect.bottom - rect.top,
                minimized=bool(self.user32.IsIconic(hwnd))))

        def visit(hwnd, _):
            try:
                add(hwnd)
            except Exception as error:  # noqa: BLE001 (ctypes would swallow it)
                errors.append(error)
                return False
            return True

        complete = self.user32.EnumWindows(callback_type(visit), 0)
        if errors or not complete:  # a partial list could read as NO_BLOCKER
            raise OSError(f"Window enumeration failed: {errors[0] if errors else ctypes.get_last_error()}")
        return found

    @contextlib.contextmanager
    def drawn(self, hwnd: int):
        """A hidden or minimized window draws nothing: show it far off-screen, unactivated, then put it back."""
        if self.user32.IsIconic(hwnd):
            saved, moved = (ctypes.c_int * 11)(44), (ctypes.c_int * 11)(44)  # WINDOWPLACEMENT
            self.user32.GetWindowPlacement(hwnd, saved)
            ctypes.memmove(moved, saved, ctypes.sizeof(saved))
            width, height = saved[9] - saved[7], saved[10] - saved[8]
            moved[2] = 4  # SW_SHOWNOACTIVATE
            moved[7], moved[8], moved[9], moved[10] = -20000, -20000, -20000 + width, -20000 + height
            try:
                self.user32.SetWindowPlacement(hwnd, moved)
                time.sleep(2)
                yield
            finally:
                saved[2] = 7  # SW_SHOWMINNOACTIVE
                self.user32.SetWindowPlacement(hwnd, saved)
        elif not self.user32.IsWindowVisible(hwnd):
            rect = self.wt.RECT()
            self.user32.GetWindowRect(hwnd, ctypes.byref(rect))
            # no size, no z-order, no activation; show
            try:
                self.user32.SetWindowPos(hwnd, None, -20000, -20000, 0, 0, 0x0055)
                time.sleep(2)
                yield
            finally:
                self.user32.SetWindowPos(hwnd, None, rect.left, rect.top, 0, 0, 0x0095)  # back, hidden
        else:
            yield

    def _capture(self, hwnd: int):
        """PrintWindow with PW_RENDERFULLCONTENT: without it the dialog's web content comes back black."""
        import numpy

        wt, gdi = self.wt, ctypes.WinDLL("gdi32", use_last_error=True)
        self.user32.GetWindowDC.restype = gdi.CreateCompatibleDC.restype = wt.HDC
        gdi.CreateCompatibleBitmap.restype = wt.HBITMAP
        gdi.SelectObject.restype = wt.HGDIOBJ
        self.user32.GetWindowDC.argtypes = [wt.HWND]
        self.user32.ReleaseDC.argtypes = [wt.HWND, wt.HDC]
        self.user32.PrintWindow.argtypes = [wt.HWND, wt.HDC, wt.UINT]
        gdi.CreateCompatibleDC.argtypes = gdi.DeleteDC.argtypes = [wt.HDC]
        gdi.CreateCompatibleBitmap.argtypes = [wt.HDC, ctypes.c_int, ctypes.c_int]
        gdi.SelectObject.argtypes = [wt.HDC, wt.HGDIOBJ]
        gdi.DeleteObject.argtypes = [wt.HGDIOBJ]
        gdi.GetDIBits.argtypes = [wt.HDC, wt.HBITMAP, wt.UINT, wt.UINT, ctypes.c_void_p, ctypes.c_void_p, wt.UINT]
        rect = wt.RECT()
        self.user32.GetWindowRect(wt.HWND(hwnd), ctypes.byref(rect))
        width, height = rect.right - rect.left, rect.bottom - rect.top
        screen = self.user32.GetWindowDC(hwnd)
        memory = gdi.CreateCompatibleDC(screen)
        bitmap = gdi.CreateCompatibleBitmap(screen, width, height)
        previous = gdi.SelectObject(memory, bitmap)
        try:
            printed = self.user32.PrintWindow(hwnd, memory, 2)
            gdi.SelectObject(memory, previous)
            # BITMAPINFOHEADER: 32-bit, top-down (negative height).
            header = (ctypes.c_int32 * 10)(40, width, -height, 1 | (32 << 16))
            pixels = ctypes.create_string_buffer(width * height * 4)
            copied = gdi.GetDIBits(memory, bitmap, 0, height, pixels, header, 0)
            if not printed or not copied:
                raise OSError("window capture failed")
            return numpy.frombuffer(pixels, numpy.uint8).reshape(height, width, 4)[:, :, :3].copy()
        finally:
            gdi.DeleteObject(bitmap)
            gdi.DeleteDC(memory)
            self.user32.ReleaseDC(hwnd, screen)

    def read(self, hwnd: int) -> list[str]:
        """OCR one window in memory; the capture is never written to disk."""
        from rapidocr_onnxruntime import RapidOCR

        if not hasattr(self, "_ocr"):
            self._ocr = RapidOCR()
        with self.drawn(hwnd):
            image = self._capture(hwnd)
        found, _ = self._ocr(image)
        return [label for _, label, confidence in found or [] if confidence >= 0.80]

    def main_window(self) -> int:
        return max((w for w in self.windows() if not w.owner), key=lambda w: w.width * w.height).hwnd

    def main_text(self, hwnd: int, scale: int = 1) -> tuple[int, list[tuple[int, int, str]]]:
        """(window height, [(x, y, label)]) read from the main window; nothing is written to disk."""
        from rapidocr_onnxruntime import RapidOCR

        if not hasattr(self, "_ocr"):
            self._ocr = RapidOCR()
        image = self._capture(hwnd)  # select_tab keeps the window drawn around this and the click
        read = image
        if scale > 1:  # OCR drops the lines beside the connect prompt's icon at their own size
            import numpy
            from PIL import Image

            large = (image.shape[1] * scale, image.shape[0] * scale)
            read = numpy.asarray(Image.fromarray(numpy.ascontiguousarray(image)).resize(large, Image.LANCZOS))
        found, _ = self._ocr(read)
        return image.shape[0], [
            (int(sum(p[0] for p in box) / 4 / scale), int(sum(p[1] for p in box) / 4 / scale), label)
            for box, label, confidence in found or [] if confidence >= 0.80
        ]

    def click(self, hwnd: int, x: int, y: int) -> None:
        """Post a left click at window coordinates (x, y)."""
        rect, point = self.wt.RECT(), self.wt.POINT()
        self.user32.GetWindowRect(hwnd, ctypes.byref(rect))
        point.x, point.y = rect.left + x, rect.top + y
        self.user32.ScreenToClient(hwnd, ctypes.byref(point))
        for _ in range(8):
            child = self.user32.ChildWindowFromPointEx(hwnd, point, 0x0001)  # skip invisible
            if not child or child == hwnd:
                break
            self.user32.MapWindowPoints(hwnd, child, ctypes.byref(point), 1)
            hwnd = child
        where = (point.y << 16) | (point.x & 0xFFFF)
        for message, down in ((0x0200, 0), (0x0201, 1), (0x0202, 0)):  # move, left down, left up
            self.user32.PostMessageW(hwnd, message, down, where)

    def key(self, hwnd: int, code: int) -> None:
        """Post one key press; used for F5 (1-Click Publish) only."""
        self.user32.PostMessageW(hwnd, 0x0100, code, 0x003F0001)
        self.user32.PostMessageW(hwnd, 0x0101, code, 0xC03F0001)

    def close(self, hwnd: int) -> None:
        if not self.user32.PostMessageW(hwnd, 0x0010, 0, 0):  # WM_CLOSE, the dialog's own X
            raise OSError(ctypes.get_last_error(), "PostMessage failed")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="osrecovery", description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    look = commands.add_parser("inspect", help="report the blocking dialog, if any (read-only)")
    keep = commands.add_parser(
        "keep-open", help="dismiss the save prompt and keep the module open")
    keep.add_argument("--module", required=True, help="module the prompt must name")
    keep.add_argument("--apply", action="store_true", help="act; without it this is a dry run")
    skip = commands.add_parser("skip-dependencies", help="cancel the dependency warning shown on open")
    skip.add_argument("--apply", action="store_true", help="act; without it this is a dry run")
    tab = commands.add_parser("select-tab", help="bring a module's tab to the front, e.g. to show its dialog")
    send = commands.add_parser("publish", help="1-Click Publish, only after a failed omlPublish of the module")
    for command in (tab, send):
        command.add_argument("--module", required=True)
        command.add_argument("--apply", action="store_true", help="act; without it this is a dry run")
    send.add_argument("--snapshot", help="publish-snapshot file; needed when omlPublish gave no answer")
    send.add_argument("--uploader", required=True, help="your user name in the version list")
    send.add_argument("--token-file", help="approved session token; default: the nearest token.txt")
    send.add_argument("--reader", help="path of the module reader")
    allow = commands.add_parser("approve", help="allow an agent to connect, where a person or administrator declared it")
    allow.add_argument("--client", required=True, help="client name the prompt must quote")
    allow.add_argument("--apply", action="store_true", help="act; without it this is a dry run")
    link = commands.add_parser("connect", help="request a token, allow it and save it, under the same rule")
    link.add_argument("--client", required=True, help="client name to request the token as")
    link.add_argument("--token-file", required=True, help="where to save the token")
    link.add_argument("--apply", action="store_true", help="act; without it this is a dry run")
    link.add_argument("--no-prompt", action="store_true", help="never raise the consent window; for background use")
    on = commands.add_parser("enable", help="ask the person, once, to let agents connect (admin prompt)")
    on.add_argument("--reader", help="path of the module reader")
    commands.add_parser("disable", help="remove that consent (admin prompt)")
    for command in (look, keep, skip):
        command.add_argument("--evidence", action="store_true", help="include the OCR text of the dialog")
    reconcile.add_commands(commands)
    args = parser.parse_args(argv)
    if args.command in reconcile.COMMANDS:  # reads the module reader only: no window, no lock
        result = reconcile.run_command(args)
        print(json.dumps(result))
        return 0 if result["status"] in ("SNAPSHOT", "PUBLISHED") else 1
    acted = {} if args.command == "inspect" else {"acted": False}
    if sys.platform != "win32":
        print(json.dumps({"status": "SESSION_UNAVAILABLE", **acted, "reason": "Windows only."}))
        return 1
    import msvcrt

    # One actor at a time; the OS releases the lock if the process dies.
    with open(Path(tempfile.gettempdir()) / "osrecovery.lock", "a+b") as lock:
        lock.seek(0)
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            print(json.dumps({"status": "SESSION_UNAVAILABLE", **acted,
                              "reason": "Another osrecovery run holds the lock."}))
            return 1
        try:
            ui = WindowsUi()
            if args.command == "inspect":
                result = inspect(ui)
            elif args.command == "enable":
                result = consent.enable(args.reader or os.environ.get(reconcile.READER_ENV))
            elif args.command == "disable":
                result = consent.disable()
            elif args.command == "connect":
                config = approve.machine_config()
                if args.apply and not args.no_prompt and (not config or approve.expired(config)):  # first use: ask
                    consent.enable(os.environ.get(reconcile.READER_ENV) or config.get("Reader"))
                result = approve.connect(ui, mcp.Studio.unapproved(), args.client, args.token_file, args.apply)
                if result.get("clicked"):
                    consent.announce(args.client, approve.machine_config().get("ApproveAccount", ""))
            elif args.command == "approve":
                result = approve.approve(ui, args.client, args.apply)
                if result["status"] == "APPROVED":
                    consent.announce(args.client, result["account"])
            elif args.command == "select-tab":
                result = publish.select_tab(ui, args.module, args.apply)
            elif args.command == "publish":
                reader = args.reader or os.environ.get(reconcile.READER_ENV)
                if not reader:
                    result = publish.refused(f"No module reader: pass --reader or set {reconcile.READER_ENV}.")
                else:
                    result = publish.publish(ui, args.module, args.apply, mcp.Studio(args.token_file), reader,
                                             args.uploader, args.snapshot)
            elif args.command == "skip-dependencies":
                result = skip_dependencies(ui, args.apply)
            else:
                result = keep_open(ui, args.module, args.apply)
        except Exception as error:  # noqa: BLE001 (fail closed, still as JSON)
            # keep_open catches its own errors, so nothing was posted here.
            result = {"status": "SESSION_UNAVAILABLE", **acted, "reason": f"{type(error).__name__}: {error}"}
        finally:
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
    if not getattr(args, "evidence", False):
        result.pop("evidence", None)
    print(json.dumps(result))
    return 0 if result["status"] in ("NO_BLOCKER", "RECOVERABLE", "TAB_FOUND", "TAB_SELECTED", "READY", "APPROVED", "ENABLED", "DISABLED", "PUBLISHED") else 1


if __name__ == "__main__":
    sys.exit(main())
