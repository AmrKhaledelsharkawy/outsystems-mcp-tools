"""OS Recovery: inspect Service Studio dialogs; dismiss only a confirmed save prompt (Keep Open).

    python osrecovery.py inspect
    python osrecovery.py keep-open --module MODULE [--apply]

Prints one JSON object. Nothing is saved, discarded, published or typed; no mouse or keyboard input is sent.
"""

import argparse
import ctypes
import json
import re
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

PROCESS = "servicestudio.exe"
# The only dialog seen and verified so far (Service Studio 11.55.102). Anything else is unknown.
SAVE_PROMPT = re.compile(
    r"do\s*you\s*want\s*to\s*save\s*the\s*changes\s*to\s*the\s*'?\s*(?P<module>[\w ]+?)\s*'?\s*module\s*before\s*closing",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class Window:
    hwnd: int
    pid: int
    owner: int
    title: str
    width: int
    height: int
    minimized: bool


def fold(name: str) -> str:
    """Module names as OCR can be trusted to read them: case, spaces and I / l / 1 are ambiguous."""
    return re.sub(r"[\s]", "", name).lower().replace("i", "l").replace("1", "l")


def classify(lines: list[str]) -> dict:
    text = " ".join(lines)
    match = SAVE_PROMPT.search(text)
    buttons = re.sub(r"[^a-z]", "", text.lower())
    if match and "keepopen" in buttons and "dontsave" in buttons:
        return {"dialogType": "save_prompt", "module": match["module"].strip(), "allowedActions": ["keep-open"]}
    return {"dialogType": "unknown", "module": None, "allowedActions": []}


def dialogs_of(windows: list[Window]) -> list[Window]:
    # Owned windows smaller than any dialog are tooltips and popups.
    return [w for w in windows if w.owner and w.width >= 200 and w.height >= 80]


def inspect(ui) -> dict:
    windows = ui.windows()
    mains = [w for w in windows if not w.owner]
    if not mains:
        return {"status": "SESSION_UNAVAILABLE", "reason": "No visible Service Studio window."}
    dialogs = dialogs_of(windows)
    if not dialogs:
        if all(w.minimized for w in mains):
            return {"status": "SESSION_UNAVAILABLE", "reason": "Service Studio is minimized."}
        return {"status": "NO_BLOCKER", "reason": "No dialog window. In-window overlays are not detected."}
    if len(dialogs) > 1:
        return {
            "status": "AMBIGUOUS_TARGET",
            "reason": f"{len(dialogs)} dialog windows are open.",
            "windowIds": [w.hwnd for w in dialogs],
        }
    window = dialogs[0]
    lines = ui.read(window.hwnd)
    found = classify(lines)
    result = {"windowId": window.hwnd, "evidence": lines, **found}
    if found["dialogType"] == "save_prompt":
        return {"status": "RECOVERABLE", "reason": "Unsaved-changes prompt; 'keep-open' changes nothing.", **result}
    return {"status": "UNKNOWN_DIALOG", "reason": "Not a verified dialog. Ask the developer.", **result}


def keep_open(ui, module: str, apply: bool, timeout: float = 5.0) -> dict:
    """Dismiss the save prompt for `module`, leaving the module open and unsaved. Dry run unless `apply`."""
    state = inspect(ui)
    if state["status"] != "RECOVERABLE":
        return {**state, "acted": False}
    if fold(state["module"]) != fold(module):
        return {**state, "status": "AMBIGUOUS_TARGET", "acted": False,
                "reason": f"The prompt is for '{state['module']}', not '{module}'."}
    if not apply:
        return {**state, "acted": False, "reason": "Dry run. Add --apply to dismiss the prompt."}
    # Re-read immediately before acting: the window or its content may have changed.
    again = inspect(ui)
    if (again["status"], again.get("windowId"), again.get("module")) != (
        "RECOVERABLE", state["windowId"], state["module"]
    ):
        return {**again, "status": "AMBIGUOUS_TARGET", "acted": False, "reason": "The dialog changed; nothing done."}
    ui.close(state["windowId"])
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if all(w.hwnd != state["windowId"] for w in ui.windows()):
            after = inspect(ui)
            return {"status": after["status"], "acted": True, "module": state["module"],
                    "reason": "Prompt dismissed. Confirm with listOpenModules that the module is still open."}
        time.sleep(0.2)
    return {**state, "status": "UNKNOWN_DIALOG", "acted": True, "reason": "The prompt is still there. Do not retry."}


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

        def visit(hwnd, _):
            if not self.user32.IsWindowVisible(hwnd):
                return True
            pid = self.wt.DWORD()
            self.user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            if self._image(pid.value) != PROCESS:
                return True
            rect = self.wt.RECT()
            self.user32.GetWindowRect(hwnd, ctypes.byref(rect))
            title = ctypes.create_unicode_buffer(512)
            self.user32.GetWindowTextW(hwnd, title, len(title))
            found.append(Window(
                hwnd=hwnd, pid=pid.value, owner=self.user32.GetWindow(hwnd, 4) or 0, title=title.value,
                width=rect.right - rect.left, height=rect.bottom - rect.top,
                minimized=bool(self.user32.IsIconic(hwnd))))
            return True

        self.user32.EnumWindows(callback_type(visit), 0)
        return found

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
        found, _ = self._ocr(self._capture(hwnd))
        return [label for _, label, confidence in found or [] if confidence >= 0.80]

    def close(self, hwnd: int) -> None:
        if not self.user32.PostMessageW(hwnd, 0x0010, 0, 0):  # WM_CLOSE, the dialog's own X
            raise OSError(ctypes.get_last_error(), "PostMessage failed")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="osrecovery", description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("inspect", help="report the blocking dialog, if any (read-only)")
    keep = commands.add_parser("keep-open", help="dismiss the save prompt and keep the module open")
    keep.add_argument("--module", required=True, help="module the prompt must name")
    keep.add_argument("--apply", action="store_true", help="act; without it this is a dry run")
    args = parser.parse_args(argv)
    if sys.platform != "win32":
        print(json.dumps({"status": "SESSION_UNAVAILABLE", "reason": "Windows only."}))
        return 1
    import msvcrt

    # One actor at a time; the OS releases the lock if the process dies.
    with open(Path(tempfile.gettempdir()) / "osrecovery.lock", "a+b") as lock:
        lock.seek(0)
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            print(json.dumps({"status": "SESSION_UNAVAILABLE", "reason": "Another osrecovery run holds the lock."}))
            return 1
        try:
            ui = WindowsUi()
            result = inspect(ui) if args.command == "inspect" else keep_open(ui, args.module, args.apply)
        except Exception as error:  # fail closed, still as JSON
            result = {"status": "SESSION_UNAVAILABLE", "reason": f"{type(error).__name__}: {error}"}
        finally:
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
    print(json.dumps(result))
    return 0 if result["status"] in ("NO_BLOCKER", "RECOVERABLE") else 1


if __name__ == "__main__":
    sys.exit(main())
