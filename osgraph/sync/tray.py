"""A notification-area (system tray) icon: a disc in the state's colour, a tooltip and a small menu.

It runs a hidden window and message loop on its own thread. It never calls Tk: what the user clicks is
reported through `emit("open" | "run" | "quit")`.
"""
import ctypes
import struct
import threading
from ctypes import wintypes

user32 = ctypes.WinDLL("user32", use_last_error=True)
shell32 = ctypes.WinDLL("shell32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

WM_DESTROY, WM_CLOSE, WM_NULL = 0x0002, 0x0010, 0x0000
WM_LBUTTONUP, WM_RBUTTONUP = 0x0202, 0x0205
WM_CLICK, WM_OPEN = 0x8000 + 1, 0x8000 + 2  # the icon's callback; "show your window" from a second start
NIM_ADD, NIM_MODIFY, NIM_DELETE = 0, 1, 2
NIF_MESSAGE, NIF_ICON, NIF_TIP = 1, 2, 4
MENU = ((1, "Open", "open"), (2, "Run now", "run"), (3, "Quit", "quit"))

LRESULT = ctypes.c_ssize_t
WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)


class WNDCLASS(ctypes.Structure):
    _fields_ = [("style", wintypes.UINT), ("lpfnWndProc", WNDPROC), ("cbClsExtra", ctypes.c_int),
                ("cbWndExtra", ctypes.c_int), ("hInstance", wintypes.HINSTANCE), ("hIcon", wintypes.HICON),
                ("hCursor", wintypes.HANDLE), ("hbrBackground", wintypes.HBRUSH),
                ("lpszMenuName", wintypes.LPCWSTR), ("lpszClassName", wintypes.LPCWSTR)]


class NOTIFYICONDATA(ctypes.Structure):
    _fields_ = [("cbSize", wintypes.DWORD), ("hWnd", wintypes.HWND), ("uID", wintypes.UINT),
                ("uFlags", wintypes.UINT), ("uCallbackMessage", wintypes.UINT), ("hIcon", wintypes.HICON),
                ("szTip", wintypes.WCHAR * 128), ("dwState", wintypes.DWORD), ("dwStateMask", wintypes.DWORD),
                ("szInfo", wintypes.WCHAR * 256), ("uVersion", wintypes.UINT), ("szInfoTitle", wintypes.WCHAR * 64),
                ("dwInfoFlags", wintypes.DWORD), ("guidItem", ctypes.c_byte * 16), ("hBalloonIcon", wintypes.HICON)]


def _declare(function, result, *arguments):
    function.restype, function.argtypes = result, list(arguments)


_declare(user32.DefWindowProcW, LRESULT, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
_declare(user32.RegisterClassW, wintypes.ATOM, ctypes.POINTER(WNDCLASS))
_declare(user32.CreateWindowExW, wintypes.HWND, wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
         ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.HWND, wintypes.HMENU,
         wintypes.HINSTANCE, wintypes.LPVOID)
_declare(user32.FindWindowW, wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR)
_declare(user32.PostMessageW, wintypes.BOOL, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
_declare(user32.GetMessageW, wintypes.BOOL, ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT)
_declare(user32.DispatchMessageW, LRESULT, ctypes.POINTER(wintypes.MSG))
_declare(user32.RegisterWindowMessageW, wintypes.UINT, wintypes.LPCWSTR)
_declare(user32.CreateIconFromResourceEx, wintypes.HICON, ctypes.c_char_p, wintypes.DWORD, wintypes.BOOL,
         wintypes.DWORD, ctypes.c_int, ctypes.c_int, wintypes.UINT)
_declare(user32.CreatePopupMenu, wintypes.HMENU)
_declare(user32.AppendMenuW, wintypes.BOOL, wintypes.HMENU, wintypes.UINT, ctypes.c_size_t, wintypes.LPCWSTR)
_declare(user32.TrackPopupMenu, ctypes.c_int, wintypes.HMENU, wintypes.UINT, ctypes.c_int, ctypes.c_int,
         ctypes.c_int, wintypes.HWND, wintypes.LPVOID)
_declare(user32.DestroyMenu, wintypes.BOOL, wintypes.HMENU)
_declare(user32.GetCursorPos, wintypes.BOOL, ctypes.POINTER(wintypes.POINT))
_declare(user32.SetForegroundWindow, wintypes.BOOL, wintypes.HWND)
_declare(user32.DestroyWindow, wintypes.BOOL, wintypes.HWND)
_declare(user32.PostQuitMessage, None, ctypes.c_int)
_declare(shell32.Shell_NotifyIconW, wintypes.BOOL, wintypes.DWORD, ctypes.POINTER(NOTIFYICONDATA))
_declare(kernel32.GetModuleHandleW, wintypes.HMODULE, wintypes.LPCWSTR)


def disc(colour, size=32):
    """An icon handle for a filled circle of `colour` ("#RRGGBB") on a transparent ground."""
    red, green, blue = (int(colour[i:i + 2], 16) for i in (1, 3, 5))
    middle, radius = (size - 1) / 2, size / 2 - 1
    pixels = bytearray()
    for y in range(size):
        for x in range(size):
            edge = radius + 0.5 - ((x - middle) ** 2 + (y - middle) ** 2) ** 0.5
            pixels += bytes((blue, green, red, round(255 * min(1.0, max(0.0, edge)))))
    mask = bytes((size + 31) // 32 * 4 * size)
    header = struct.pack("<IiiHHIIiiII", 40, size, size * 2, 1, 32, 0, 0, 0, 0, 0, 0)
    image = header + bytes(pixels) + mask
    return user32.CreateIconFromResourceEx(image, len(image), True, 0x00030000, size, size, 0)


def show_existing(name):
    """Ask the running instance that owns the icon `name` to show its window."""
    hwnd = user32.FindWindowW(name, None)
    if hwnd:
        user32.PostMessageW(hwnd, WM_OPEN, 0, 0)
    return bool(hwnd)


class Tray(threading.Thread):
    def __init__(self, name, emit, colour="#6B7280", tip="Graph sync"):
        super().__init__(daemon=True)
        self.name_, self.emit = name, emit
        self.colour, self.tip, self.icons = colour, tip, {}
        self.hwnd, self.added, self.ready = None, False, threading.Event()
        self.lock = threading.Lock()

    def open(self):
        """Start the thread; True once the icon is in the notification area."""
        self.start()
        self.ready.wait(5)
        return self.added

    def update(self, colour, tip):
        if (colour, tip) != (self.colour, self.tip):
            self.colour, self.tip = colour, tip
            self.notify(NIM_MODIFY)

    def close(self):
        if self.hwnd:
            user32.PostMessageW(self.hwnd, WM_CLOSE, 0, 0)
            self.join(3)

    def notify(self, action):
        if not self.hwnd:
            return False
        with self.lock:
            if self.colour not in self.icons:
                self.icons[self.colour] = disc(self.colour)
            data = NOTIFYICONDATA(cbSize=ctypes.sizeof(NOTIFYICONDATA), hWnd=self.hwnd, uID=1,
                                  uFlags=NIF_MESSAGE | NIF_ICON | NIF_TIP, uCallbackMessage=WM_CLICK,
                                  hIcon=self.icons[self.colour], szTip=self.tip[:127])
            return bool(shell32.Shell_NotifyIconW(action, ctypes.byref(data)))

    def menu(self):
        menu = user32.CreatePopupMenu()
        for number, label, _ in MENU:
            user32.AppendMenuW(menu, 0, number, label)
        point = wintypes.POINT()
        user32.GetCursorPos(ctypes.byref(point))
        user32.SetForegroundWindow(self.hwnd)  # or the menu does not close on a click elsewhere
        chosen = user32.TrackPopupMenu(menu, 0x0100 | 0x0002, point.x, point.y, 0, self.hwnd, None)
        user32.PostMessageW(self.hwnd, WM_NULL, 0, 0)
        user32.DestroyMenu(menu)
        for number, _, event in MENU:
            if number == chosen:
                self.emit(event)

    def run(self):
        restarted = user32.RegisterWindowMessageW("TaskbarCreated")  # Explorer restarted: add the icon again

        def window_proc(hwnd, message, wparam, lparam):
            if message == WM_CLICK and lparam == WM_LBUTTONUP or message == WM_OPEN:
                self.emit("open")
            elif message == WM_CLICK and lparam == WM_RBUTTONUP:
                self.menu()
            elif message == restarted:
                self.notify(NIM_ADD)
            elif message == WM_CLOSE:
                self.notify(NIM_DELETE)
                user32.DestroyWindow(hwnd)
            elif message == WM_DESTROY:
                user32.PostQuitMessage(0)
            else:
                return user32.DefWindowProcW(hwnd, message, wparam, lparam)
            return 0

        try:
            self.proc = WNDPROC(window_proc)  # Windows keeps no reference
            instance = kernel32.GetModuleHandleW(None)
            user32.RegisterClassW(ctypes.byref(WNDCLASS(lpfnWndProc=self.proc, hInstance=instance,
                                                        lpszClassName=self.name_)))
            self.hwnd = user32.CreateWindowExW(0, self.name_, "Graph sync", 0, 0, 0, 0, 0, None, None, instance, None)
            self.added = self.notify(NIM_ADD)
        finally:
            self.ready.set()
        message = wintypes.MSG()
        while self.hwnd and user32.GetMessageW(ctypes.byref(message), None, 0, 0) > 0:
            user32.DispatchMessageW(ctypes.byref(message))
