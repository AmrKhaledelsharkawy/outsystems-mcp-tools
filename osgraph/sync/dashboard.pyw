"""Graph sync dashboard: a window that shows the scheduled sync's runs, modules, log and schedule.

    pythonw dashboard.pyw --config <sync.config.json> [--tray]

Closing the window leaves a coloured icon in the notification area (tray.py); Quit is in its menu.
--tray starts with the icon only.

Read-only, except "Run now", which starts the existing scheduled task. All logic is in dashboard_data.py.
"""
import ctypes
import hashlib
import json
import os
import queue
import re
import sys
import threading
import time
import tkinter as tk
import traceback
from collections import deque
from ctypes import wintypes
from datetime import datetime, timezone
from tkinter import messagebox, ttk

import dashboard_data as data
import tray

COLOURS = {"amber": "#B45309", "green": "#15803D", "red": "#B91C1C", "blue": "#1D4ED8", "grey": "#6B7280"}
RESULTS = {  # result -> (label, colour, filter name)
    "rebuilt": ("Rebuilt", "green", "Rebuilt"), "no-changes": ("No changes", "grey", "No changes"),
    "skipped": ("Skipped", "amber", "Skipped"), "failed": ("Failed", "red", "Failed"),
    "dry-run": ("Dry run", "blue", "Dry runs"),
}
FILTERS = [name for _, _, name in RESULTS.values()]
TASK_RESULTS = {0: "0 (ok)", 1: "1 (the run failed)", 0x41301: "running", 0x41303: "has not run yet"}
LOG_LINES, LINE_LENGTH = 1000, 400
# The tray shows three colours and grey: anything that keeps the graph from updating is red.
TRAY_COLOURS = {"green": "green", "blue": "blue", "red": "red", "amber": "red", "grey": "grey"}

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
kernel32.CreateMutexW.restype = wintypes.HANDLE
kernel32.CreateMutexW.argtypes = [wintypes.LPVOID, wintypes.BOOL, wintypes.LPCWSTR]
user32.MonitorFromRect.restype = wintypes.HANDLE
user32.MonitorFromRect.argtypes = [ctypes.POINTER(wintypes.RECT), wintypes.DWORD]
for name in ("SetForegroundWindow",):
    getattr(user32, name).argtypes = [wintypes.HWND]


def utc_now():
    return datetime.now(timezone.utc)


def fmt_time(when, now=None):
    """`Thu 12:10` today, with the date on other days."""
    if not when:
        return "-"
    local = when.astimezone()
    today = local.date() == (now or utc_now()).astimezone().date()
    return f"{local:%a %H:%M}" if today else f"{local:%a %d %b %Y %H:%M}"


def fmt_full(when, utc=False):
    if not when:
        return "-"
    text = f"{when.astimezone():%Y-%m-%d %H:%M:%S}"
    return f"{text}  ({when.astimezone(timezone.utc):%Y-%m-%d %H:%M:%S} UTC)" if utc else text


# --- background work ----------------------------------------------------------------------------------


class Worker(threading.Thread):
    """Does everything that can block and posts the results; never touches Tk."""

    def __init__(self, config, out, on_error):
        super().__init__(daemon=True)
        self.files, self.port, self.out, self.on_error = data.Files(config), config.port, out, on_error
        self.wake, self.probing = threading.Event(), threading.Lock()

    def run(self):
        port, was_running, next_port, next_probe = None, False, 0.0, 0.0
        while True:
            try:
                now = time.monotonic()
                if now >= next_port:
                    before, port, next_port = port, data.port_open(self.port), now + 5
                    if before is not None and before != port:
                        next_probe = now  # Studio was probably opened or closed
                snap, lines, reset = self.files.poll()
                snap.port = port
                if was_running and not snap.lock.running:
                    next_probe = now
                was_running = snap.lock.running
                self.out.put(("files", snap, lines, reset))
                if now >= next_probe:
                    next_probe = now + 60
                    self.probe()
            except Exception:
                self.on_error(traceback.format_exc())
            if self.wake.wait(2):
                self.wake.clear()
                next_probe = 0.0

    def probe(self):
        """In a thread of its own: it takes seconds, and a starting run must still show at once."""
        def work():
            if self.probing.acquire(blocking=False):
                try:
                    self.out.put(("probe", data.probe_tasks()))
                finally:
                    self.probing.release()
        threading.Thread(target=work, daemon=True).start()

    def start_sync(self):
        threading.Thread(target=lambda: self.out.put(("started", data.start_sync_task())), daemon=True).start()


# --- widgets --------------------------------------------------------------------------------------------


class Tooltip:
    def __init__(self, widget):
        self.widget, self.text, self.window = widget, "", None
        widget.bind("<Enter>", self.show)
        widget.bind("<Leave>", self.hide)

    def show(self, _):
        if self.text and not self.window:
            self.window = tk.Toplevel(self.widget)
            self.window.overrideredirect(True)
            self.window.attributes("-topmost", True)
            self.window.geometry(f"+{self.widget.winfo_rootx()}+{self.widget.winfo_rooty() + self.widget.winfo_height() + 4}")
            tk.Label(self.window, text=self.text, bg="#111827", fg="white", padx=8, pady=4).pack()

    def hide(self, _):
        if self.window:
            self.window.destroy()
            self.window = None


def scrolled(parent, widget, horizontal=False):
    """Grid `widget` in `parent` with its scroll bars."""
    parent.rowconfigure(0, weight=1)
    parent.columnconfigure(0, weight=1)
    widget.grid(row=0, column=0, sticky="nsew")
    bar = ttk.Scrollbar(parent, command=widget.yview)
    bar.grid(row=0, column=1, sticky="ns")
    widget.configure(yscrollcommand=bar.set)
    if horizontal:
        bar = ttk.Scrollbar(parent, orient="horizontal", command=widget.xview)
        bar.grid(row=1, column=0, sticky="ew")
        widget.configure(xscrollcommand=bar.set)


def set_text(widget, chunks):
    """Replace a read-only Text's content with (text, tag) chunks, keeping the scroll position."""
    top = widget.yview()[0]
    widget.configure(state="normal")
    widget.delete("1.0", "end")
    for text, tag in chunks:
        widget.insert("end", text, tag)
    widget.configure(state="disabled")
    widget.yview_moveto(top)


class Dashboard:
    def __init__(self, root, config, on_error, instance):
        self.root, self.config, self.on_error = root, config, on_error
        self.snap, self.probe, self.log = data.Snapshot(), None, deque(maxlen=LOG_LINES)
        self.shown_history = self.shown_done = self.shown_imported = None
        self.starting_until, self.colour, self.day = 0.0, None, None
        self.retried = None  # the approval a run was already started for
        self.groups, self.jobs, self.sort = {}, {}, ("last", True)
        self.log_shown, self.fitted = [], 0
        self.events = queue.Queue()
        self.tray = tray.Tray(instance, lambda name: self.events.put(("tray", name)))
        self.in_tray = self.tray.open()
        self.scale = root.winfo_fpixels("1i") / 96
        self.settings = self.load_settings()
        self.vars = {}

        self.style()
        self.build_header()
        self.tabs = ttk.Notebook(root)
        self.build_runs()
        self.build_modules()
        self.build_log()
        self.build_status()
        root.minsize(self.px(420), self.px(110))
        self.restore_window()
        root.protocol("WM_DELETE_WINDOW", self.close)

        self.worker = Worker(config, self.events, on_error)
        self.worker.start()
        self.drain()
        self.tick()

    # --- set-up

    def px(self, value):
        return round(value * self.scale)

    def style(self):
        style = ttk.Style()
        if "vista" in style.theme_names():
            style.theme_use("vista")
        self.root.option_add("*Font", "{Segoe UI} 9")
        self.root.configure(bg="white")
        style.configure(".", font=("Segoe UI", 9))
        style.configure("Treeview", rowheight=self.px(22))
        style.configure("Treeview.Heading", font=("Segoe UI", 9, "bold"))
        style.configure("TNotebook.Tab", padding=(self.px(12), self.px(4)))
        style.configure("TButton", padding=(self.px(8), self.px(2)))
        style.configure("Head.TCheckbutton", background="white")
        style.configure("Head.TButton", background="white")
        style.configure("Head.TRadiobutton", background="white")
        style.configure("Title.TLabel", font=("Segoe UI", 10, "bold"))

    def var(self, key, default):
        """A Tk variable whose value is kept in the settings file."""
        value = self.settings.get(key, default)
        if type(value) is not type(default):
            value = default
        self.vars[key] = tk.BooleanVar(value=value) if isinstance(default, bool) else tk.StringVar(value=value)
        return self.vars[key]

    def soon(self, name, call, ms=150):
        """Run `call` once, shortly after the last request (typing in a search box)."""
        if name in self.jobs:
            self.root.after_cancel(self.jobs[name])
        self.jobs[name] = self.root.after(ms, lambda: (self.jobs.pop(name, None), call()))

    def search_box(self, parent, key, label, call):
        ttk.Label(parent, text=label).pack(side="left", padx=(self.px(12), self.px(4)))
        var = self.var(key, "")
        var.set("")  # a filter left over from last time would only hide rows
        ttk.Entry(parent, textvariable=var, width=26).pack(side="left")
        ttk.Button(parent, text="Clear", width=6, command=lambda: var.set("")).pack(side="left", padx=4)
        var.trace_add("write", lambda *_: self.soon(key, call))
        return var

    def check(self, parent, key, text, default, call, **options):
        var = self.var(key, default)
        ttk.Checkbutton(parent, text=text, variable=var, command=call, **options).pack(side="left", padx=(0, self.px(8)))
        return var

    def tree(self, parent, columns, **options):
        """columns: (id, heading, width, anchor, stretch)"""
        tree = ttk.Treeview(parent, columns=[c[0] for c in columns], show="headings", selectmode="browse", **options)
        for name, heading, width, anchor, stretch in columns:
            tree.heading(name, text=heading, anchor=anchor)
            tree.column(name, width=self.px(width), minwidth=self.px(40), anchor=anchor, stretch=stretch)
        for name, colour in COLOURS.items():
            tree.tag_configure(name, foreground=colour)
        scrolled(parent, tree)
        return tree

    def text(self, parent, wrap="word", **options):
        text = tk.Text(parent, wrap=wrap, state="disabled", relief="flat", bg="white", padx=self.px(8), pady=self.px(6), **options)
        text.tag_configure("bold", font=("Segoe UI", 9, "bold"))
        text.tag_configure("head", font=("Segoe UI", 10, "bold"), spacing1=self.px(10), spacing3=self.px(3))
        for name, colour in COLOURS.items():
            text.tag_configure(name, foreground=colour)
        scrolled(parent, text, horizontal=wrap == "none")
        return text

    def build_header(self):
        self.header = tk.Frame(self.root, bg="white")
        self.header.pack(fill="x")
        self.badge = tk.Label(self.header, text="Starting...", bg=COLOURS["grey"], fg="white", anchor="w", justify="left",
                              font=("Segoe UI", 13, "bold"), padx=self.px(12), pady=self.px(7))
        self.badge.pack(fill="x")
        self.last_label = tk.Label(self.header, bg="white", fg="#111827", anchor="w", justify="left", font=("Segoe UI", 10))
        self.info_label = tk.Label(self.header, bg="white", fg="#374151", anchor="w", justify="left")
        self.last_label.pack(fill="x", padx=self.px(12), pady=(self.px(6), 0))
        self.info_label.pack(fill="x", padx=self.px(12), pady=(self.px(2), 0))
        row = tk.Frame(self.header, bg="white")
        row.pack(fill="x", padx=self.px(12), pady=self.px(6))
        self.run_button = ttk.Button(row, text="Run now", command=self.run_now, style="Head.TButton", state="disabled")
        self.run_button.pack(side="left", padx=(0, self.px(12)))
        self.run_tip = Tooltip(self.run_button)
        self.check(row, "topmost", "Always on top", False, self.apply_topmost, style="Head.TCheckbutton")
        self.check(row, "compact", "Compact", False, self.toggle_compact, style="Head.TCheckbutton")
        if len(self.config.environments) > 1:
            self.build_environments()
        self.header.bind("<Configure>", self.wrap_header)

    def build_environments(self):
        row = tk.Frame(self.header, bg="white")
        row.pack(fill="x", padx=self.px(12), pady=(0, self.px(6)))
        tk.Label(row, text="Sync from", bg="white", fg="#374151").pack(side="left", padx=(0, self.px(8)))
        self.environment = tk.StringVar(value=self.config.picked)
        for host in self.config.environments:
            label = f"{host} (default)" if host == self.config.default_environment else host
            ttk.Radiobutton(row, text=label, value=host, variable=self.environment, style="Head.TRadiobutton",
                            command=self.pick_environment).pack(side="left", padx=(0, self.px(8)))
        self.environment_note = tk.Label(row, bg="white", fg="#b45309")
        self.environment_note.pack(side="left")
        self.note_environment()

    def pick_environment(self):
        try:
            self.config.pick(self.environment.get())
        except OSError as e:
            messagebox.showerror("Environment", f"The choice was not saved:\n\n{e}", parent=self.root)
        self.environment.set(self.config.picked)
        self.note_environment()

    def note_environment(self):
        new = self.config.suffix and not os.path.exists(self.config.state_file)
        self.environment_note.configure(text="Never synced: the next run pulls every module" if new else "")

    def wrap_header(self, event):
        for label in (self.badge, self.last_label, self.info_label):
            label.configure(wraplength=max(100, event.width - self.px(26)))
        if self.vars["compact"].get():
            self.soon("fit", self.fit_compact, 50)

    def build_runs(self):
        tab = ttk.Frame(self.tabs, padding=self.px(6))
        self.tabs.add(tab, text="Runs")
        row = ttk.Frame(tab)
        row.pack(fill="x", pady=(0, self.px(6)))
        for name in FILTERS:
            self.check(row, f"show {name}", name, name != "Dry runs", self.show_runs)
        self.check(row, "group", "Group repeats", True, self.show_runs)
        self.search = self.search_box(row, "search", "Module name", self.show_runs)

        panes = ttk.PanedWindow(tab, orient="vertical")
        panes.pack(fill="both", expand=True)
        top, bottom = ttk.Frame(panes), ttk.Frame(panes)
        panes.add(top, weight=3)
        panes.add(bottom, weight=2)
        self.runs_tree = self.tree(top, [("time", "Time", 165, "w", False), ("result", "Result", 120, "w", False),
                                         ("modules", "Modules", 65, "e", False), ("duration", "Duration", 75, "e", False),
                                         ("details", "Details", 480, "w", True)], height=9)
        self.runs_tree.bind("<<TreeviewSelect>>", lambda _: self.show_detail())

        head = ttk.Frame(bottom)
        head.pack(fill="x", pady=(self.px(6), self.px(4)))
        self.detail_title = ttk.Label(head, style="Title.TLabel")
        self.detail_title.pack(side="left")
        ttk.Button(head, text="Copy", command=self.copy_detail).pack(side="right")
        body = ttk.PanedWindow(bottom, orient="horizontal")
        body.pack(fill="both", expand=True)
        left, right = ttk.Frame(body), ttk.Frame(body)
        body.add(left, weight=3)
        body.add(right, weight=2)
        self.detail_tree = self.tree(left, [("name", "Module", 260, "w", True), ("app", "Application", 170, "w", True),
                                            ("at", "Published at", 125, "w", False)], height=6)
        self.detail_tree.tag_configure("match", background="#FEF3C7")
        self.detail_text = self.text(right, height=6, width=44)
        self.detail_run = None

    def build_modules(self):
        tab = ttk.Frame(self.tabs, padding=self.px(6))
        self.tabs.add(tab, text="Modules")
        row = ttk.Frame(tab)
        row.pack(fill="x", pady=(0, self.px(6)))
        self.only_rebuilt = self.check(row, "only rebuilt", "Only rebuilt", True, self.show_modules)
        self.module_search = self.search_box(row, "module search", "Module name", self.show_modules)
        self.modules_label = ttk.Label(row)
        self.modules_label.pack(side="right")
        holder = ttk.Frame(tab)
        holder.pack(fill="both", expand=True)
        self.module_columns = [("name", "Module", 300, "w", True), ("application", "Application", 220, "w", True),
                               ("times", "Times rebuilt", 95, "e", False), ("last", "Last rebuilt", 150, "w", False),
                               ("published", "Last published", 150, "w", False)]
        self.modules_tree = self.tree(holder, self.module_columns)
        for name, *_ in self.module_columns:
            self.modules_tree.heading(name, command=lambda n=name: self.sort_modules(n))
        self.modules_tree.bind("<Double-1>", self.open_module)
        self.modules_data = []

    def build_log(self):
        tab = ttk.Frame(self.tabs, padding=self.px(6))
        self.tabs.add(tab, text="Log")
        row = ttk.Frame(tab)
        row.pack(fill="x", pady=(0, self.px(6)))
        self.local_time = self.check(row, "local time", "Local time", True, self.show_log)
        self.follow = self.check(row, "follow", "Follow", True, self.show_log)
        self.log_filter = self.search_box(row, "log filter", "Filter", self.show_log)
        ttk.Label(row, text="Double-click a line to see all of it", foreground=COLOURS["grey"]).pack(side="right")
        holder = ttk.Frame(tab)
        holder.pack(fill="both", expand=True)
        self.log_text = self.text(holder, wrap="none", font=("Consolas", 9))
        self.log_text.bind("<Double-1>", self.open_log_line)

    def build_status(self):
        tab = ttk.Frame(self.tabs, padding=self.px(6))
        self.tabs.add(tab, text="Status")
        row = ttk.Frame(tab)
        row.pack(fill="x", pady=(0, self.px(6)))
        for text, path in (("Open sync folder", self.config.home), ("Open log", self.config.file("sync.log")),
                           ("Open graph folder", None)):  # asked at the click: it follows the picked environment
            ttk.Button(row, text=text, command=lambda p=path: self.open_path(p or self.config.graph)
                       ).pack(side="left", padx=(0, self.px(6)))
        holder = ttk.Frame(tab)
        holder.pack(fill="both", expand=True)
        self.status_text = self.text(holder, tabs=(self.px(170),))
        self.status_text.tag_configure("row", lmargin2=self.px(170))
        self.status_shown = None

    # --- settings and window

    def settings_path(self):
        return self.config.file("dashboard.ui.json")

    def load_settings(self):
        try:
            with open(self.settings_path(), encoding="utf-8") as f:
                value = json.load(f)
            return value if isinstance(value, dict) else {}
        except (OSError, ValueError):
            return {}

    def restore_window(self):
        size = f"{self.px(980)}x{self.px(640)}"
        self.full_size = self.settings.get("size") if self.valid_geometry(self.settings.get("size")) else size
        geometry = self.settings.get("geometry")
        if not self.valid_geometry(geometry, on_screen=True):
            geometry = self.full_size
        if not self.vars["compact"].get():
            low = lambda text: int(re.split(r"[x+]", text)[1]) < self.px(300)  # only the header would show
            self.full_size = size if low(self.full_size) else self.full_size
            geometry = re.sub(r"^\d+x\d+", self.full_size, geometry) if low(geometry) else geometry
        self.root.geometry(geometry)
        self.apply_topmost()
        if self.vars["compact"].get():
            self.root.update_idletasks()
            self.soon("fit", self.fit_compact, 50)
        else:
            self.tabs.pack(fill="both", expand=True)

    @staticmethod
    def valid_geometry(text, on_screen=False):
        """`WxH` or `WxH+X+Y`; with on_screen, the title bar must be on a monitor that exists now."""
        m = re.fullmatch(r"(\d+)x(\d+)(?:\+(-?\d+)\+(-?\d+))?", text if isinstance(text, str) else "")
        if not m or not on_screen:
            return bool(m)
        if m.group(3) is None:
            return False
        w, _, x, y = map(int, m.groups())
        bar = wintypes.RECT(x + 40, y + 5, x + max(41, w - 40), y + 30)
        return bool(user32.MonitorFromRect(ctypes.byref(bar), 0))

    def apply_topmost(self):
        self.root.attributes("-topmost", self.vars["topmost"].get())

    def fit_compact(self, width=None):
        """Make the window as high as the header, whose text can wrap to more lines."""
        if not self.vars["compact"].get():
            return  # unticked again before a queued call ran
        self.root.update_idletasks()
        self.fitted = self.header.winfo_reqheight()
        self.root.geometry(f"{width or self.root.winfo_width()}x{self.fitted}")

    def remember_size(self):
        """Keep the full window's size, unless it is so low that the tabs do not show."""
        if self.root.winfo_height() > self.header.winfo_reqheight() + self.px(100):
            self.full_size = f"{self.root.winfo_width()}x{self.root.winfo_height()}"

    def toggle_compact(self):
        if self.vars["compact"].get():
            self.root.state("normal")
            self.remember_size()
            self.tabs.pack_forget()
            self.fit_compact(min(self.root.winfo_width(), self.px(560)))
        else:
            self.tabs.pack(fill="both", expand=True)
            self.root.geometry(self.full_size)

    def close(self):
        """The window's X: keep running as the tray icon."""
        self.save_settings()
        if self.in_tray:
            self.root.withdraw()
        else:
            self.root.destroy()  # no icon to come back from

    def show(self):
        self.root.deiconify()
        self.root.state("normal")
        self.root.lift()
        self.root.update_idletasks()
        user32.SetForegroundWindow(int(self.root.wm_frame(), 16))

    def quit(self):
        self.save_settings()
        self.tray.close()
        self.root.destroy()

    def save_settings(self):
        if self.root.state() == "withdrawn":
            return  # saved when it was closed
        if self.root.state() != "normal":
            self.root.state("normal")
            self.root.update_idletasks()
        if not self.vars["compact"].get():
            self.remember_size()
        values = {key: var.get() for key, var in self.vars.items()}
        values.update(size=self.full_size, geometry=self.root.geometry())
        try:
            with open(self.settings_path(), "w", encoding="utf-8") as f:
                json.dump(values, f, indent=1)
        except OSError:
            pass

    def open_path(self, path):
        try:
            os.startfile(path)
        except OSError as err:
            messagebox.showwarning("Graph sync", f"Could not open\n{path}\n\n{err.strerror}", parent=self.root)

    # --- updates

    def drain(self):
        try:
            while True:
                kind, *values = self.events.get_nowait()
                if kind == "files":
                    self.on_files(*values)
                elif kind == "tray":
                    if values[0] == "quit":
                        self.quit()
                        return
                    if values[0] == "open":
                        self.show()
                    elif str(self.run_button["state"]) != "disabled":
                        self.run_now()
                elif kind == "probe":
                    self.probe = values[0]
                elif kind == "started":
                    self.worker.wake.set()
                    if values[0]:
                        self.starting_until = 0
                        messagebox.showerror("Run now", f"The scheduled task did not start:\n\n{values[0]}", parent=self.root)
        except queue.Empty:
            pass
        finally:
            if self.tray.is_alive() or not self.in_tray:
                self.root.after(200, self.drain)

    def on_files(self, snap, lines, reset):
        self.snap = snap
        today = datetime.now().date()
        if snap.runs is not self.shown_history or today != self.day:  # a new day changes how times are written
            self.shown_history, self.day = snap.runs, today
            self.show_runs()
            self.show_modules()
        elif snap.state is not self.shown_done or snap.imported is not self.shown_imported:
            self.show_modules()
        self.shown_done, self.shown_imported = snap.state, snap.imported
        if reset:
            self.log.append(None)
        if lines or reset:
            self.log.extend(lines)
            self.show_log()

    def tick(self):
        try:
            if len(self.config.environments) > 1:
                self.note_environment()
            self.show_header()
            self.show_status()
            if self.vars["compact"].get() and self.header.winfo_reqheight() != self.fitted:
                self.fit_compact()
        finally:
            self.root.after(1000, self.tick)

    # --- header

    def show_header(self):
        now, snap = utc_now(), self.snap
        snap.probe = self.probe
        key, colour, text = data.overall(snap, self.config.path, now)
        self.tray.update(COLOURS[TRAY_COLOURS[colour]], f"Graph sync: {text}")
        short = text if len(text) <= 160 else text[:160] + " ..."
        self.badge.configure(text=short, bg=COLOURS[colour])
        title = f"Graph sync - {text.split('  ')[0]}"
        if self.root.title() != title:
            self.root.title(title)
        if colour != self.colour:
            self.colour = colour
            self.set_icon(COLOURS[colour])

        latest = next((r for r in snap.runs if not r.dry_run), None)
        parts = ["No runs recorded yet"]
        if latest:
            what = RESULTS.get(latest.result, (latest.result,))[0].lower()
            if latest.result == "rebuilt":
                what += " " + data.plural(len(latest.modules), "module")
            took = f", {data.fmt_duration(latest.duration)}" if latest.duration and latest.duration.total_seconds() >= 1 else ""
            parts = [f"Last run {fmt_time(latest.when, now)}: {what}{took}"]
        task = self.probe.sync if self.probe else None
        if task and task.enabled:
            if task.next:
                left = task.next - now
                parts.append(f"Next {task.next.astimezone():%H:%M} "
                             + (f"(in {data.fmt_clock(left)})" if left.total_seconds() > 0 else "(due)"))
            if task.interval:
                parts.append(f"every {round(task.interval.total_seconds() / 60)} min")
        self.last_label.configure(text="     ".join(parts))

        stats = data.today_stats(snap.runs, now)
        today = f"Today: {data.plural(stats['runs'], 'run')}, {stats['rebuilt']} rebuilt, {data.plural(stats['modules'], 'module')}"
        today += "".join(f", {stats[k]} {k}" for k in ("skipped", "failed") if stats[k])
        self.info_label.configure(text="     ".join([f"Studio: {self.studio_text()}", f"Watcher: {self.watcher_text()}", today]))

        problem = data.schedule_problem(self.probe, self.config.path)
        why = ("A run is in progress" if snap.lock.running else problem or ("Checking the schedule" if not self.probe else ""))
        if not why and time.monotonic() < self.starting_until:
            why = "Starting"
        self.run_tip.text = why or "Starts the scheduled sync task now"
        self.run_button.configure(state="disabled" if why else "normal")

        # Approved after the last run gave up: run now instead of showing "not approved" until the next one.
        if not why and snap.token_at != self.retried and data.approved_since(snap.runs, snap.token_at):
            self.retried = snap.token_at
            self.run_now()

    def studio_text(self):
        if self.snap.port:
            return "open with add-on"
        if self.snap.port is None or self.probe is None:
            return "checking" if self.snap.port is None else "add-on not answering"
        return "open without add-on" if self.probe.windows else "closed"

    def watcher_text(self):
        if self.probe is None:
            return "unknown"
        return self.probe.watch.state.lower() if self.probe.watch else "not installed"

    def set_icon(self, colour):
        """A disc in the state's colour, so the taskbar shows it too."""
        icon = tk.PhotoImage(width=32, height=32)
        for y in range(32):
            half = int(max(0, 15 ** 2 - (y - 15.5) ** 2) ** 0.5)
            if half:
                icon.put(colour, to=(16 - half, y, 16 + half, y + 1))
        self.icon = icon  # Tk keeps no reference
        self.root.iconphoto(True, icon)

    def run_now(self):
        self.starting_until = time.monotonic() + 10
        self.run_button.configure(state="disabled")
        self.worker.start_sync()

    # --- runs

    def show_runs(self):
        needle = self.search.get().strip()
        wanted = {result for result, (_, _, name) in RESULTS.items() if self.vars[f"show {name}"].get()}
        runs = [r for r in self.snap.runs if (r.result in wanted or r.result not in RESULTS)
                and (not needle or data.matching(r, needle))]
        groups = data.group_repeats(runs) if self.vars["group"].get() else [[r] for r in runs]

        tree, now = self.runs_tree, utc_now()
        rows = tree.get_children()
        selected = tree.selection()
        # Stay on the newest run until another row was chosen. A group is known by its oldest run.
        keep = selected[0] if selected and selected[0] != rows[0] else None
        top = tree.yview()[0]
        tree.delete(*rows)
        self.groups = {g[-1].id: g for g in groups}
        for iid, group in self.groups.items():
            run = group[0]
            label, colour = RESULTS.get(run.result, (run.result, "grey"))[:2]
            when = fmt_time(run.when, now)
            if len(group) > 1:
                first, last = group[-1].when, run.when
                same_day = first and last and first.astimezone().date() == last.astimezone().date()
                when = f"{fmt_time(first, now)} to " + (f"{last.astimezone():%H:%M}" if same_day else fmt_time(last, now))
                label = f"{label}  \u00d7 {len(group)}"
            names = data.matching(run, needle) if needle else run.modules
            details = run.reason or run.error[:120] or ", ".join(m.name for m in names[:8]) + (", ..." if len(names) > 8 else "")
            tree.insert("", "end", iid=iid, tags=(colour,), values=(
                when, label, len(run.modules) or "", data.fmt_duration(run.duration) if len(group) == 1 else "", details))
        if keep in self.groups:
            tree.selection_set(keep)
            tree.yview_moveto(top)
        elif self.groups:
            tree.selection_set(next(iter(self.groups)))
        self.show_detail()

    def show_detail(self):
        selected = self.runs_tree.selection()
        group = self.groups.get(selected[0]) if selected else None
        needle = self.search.get().strip()
        shown = (group and [r.id for r in group], needle, self.day)
        if shown == self.detail_run:
            return
        self.detail_run = shown
        self.detail_tree.delete(*self.detail_tree.get_children())
        if not group:
            empty = "No run matches the filter" if self.snap.runs else "No runs recorded yet"
            self.detail_title.configure(text=empty)
            set_text(self.detail_text, [])
            return
        run = group[0]
        label = RESULTS.get(run.result, (run.result,))[0]
        titles = {"rebuilt": "Rebuilt", "failed": "Pending, not rebuilt", "skipped": "Pending, not rebuilt",
                  "dry-run": "Would be rebuilt"}
        count = f"{titles.get(run.result, 'Modules')}: {data.plural(len(run.modules), 'module')}" if run.modules else label
        self.detail_title.configure(text=f"{count}   {fmt_time(run.when)}")

        hits = {m.name for m in data.matching(run, needle)} if needle else set()
        for m in sorted(run.modules, key=lambda m: m.name not in hits):
            self.detail_tree.insert("", "end", tags=("match",) if m.name in hits else (),
                                    values=(m.name, m.application or "-", fmt_time(m.at)))
        chunks = [("Result  ", "bold"), (f"{label}{f' (code {run.exit})' if run.exit else ''}\n",
                                         RESULTS.get(run.result, ("", "grey"))[1])]
        if len(group) > 1:
            chunks += [("Repeated  ", "bold"), (f"{len(group)} times, {fmt_full(group[-1].when)} to {fmt_full(run.when)}\n", "")]
        chunks += [("Start  ", "bold"), (fmt_full(run.started, utc=True) + "\n" if run.started else "not in the old log\n", ""),
                   ("End  ", "bold"), (fmt_full(run.ended, utc=True) + "\n", ""),
                   ("Duration  ", "bold"), (data.fmt_duration(run.duration) + "\n", "")]
        for name, value in (("Reason", run.reason), ("Error", run.error), ("Published but not in scope", ", ".join(run.unscoped)),
                            ("Import", ", ".join(f"{n:,} {k}" for k, n in run.counts.items()))):
            if value:
                chunks += [(f"{name}  ", "bold"), (value + "\n", "red" if name == "Error" else "")]
        self.detail_text.yview_moveto(0)
        set_text(self.detail_text, chunks)

    def copy_detail(self):
        rows = [self.detail_tree.item(i, "values") for i in self.detail_tree.get_children()]
        text = self.detail_title.cget("text") + "\n" + self.detail_text.get("1.0", "end").strip()
        self.copy(text + "".join("\n" + "\t".join(row) for row in rows))

    def copy(self, text):
        self.root.clipboard_clear()
        self.root.clipboard_append(text)

    # --- modules

    def show_modules(self):
        done = (self.snap.state or {}).get("done")
        rows = data.module_rows(self.snap.runs, done if isinstance(done, dict) else {}, self.snap.imported)
        rebuilt = sum(r.times > 0 for r in rows)
        since = next((r.when for r in reversed(self.snap.runs) if r.when), None)
        self.modules_label.configure(text=f"{rebuilt} of {len(rows)} modules rebuilt"
                                          + (f" since {since.astimezone():%d %b %Y %H:%M}" if since else ""))
        needle = self.module_search.get().strip().lower()
        self.modules_data = [r for r in rows if needle in r.name.lower() and (r.times or not self.only_rebuilt.get())]
        self.fill_modules()

    def sort_modules(self, column):
        same, down = self.sort[0] == column, self.sort[1]
        self.sort = (column, not down if same else column in ("times", "last", "published"))
        self.fill_modules()

    def fill_modules(self):
        column, down = self.sort
        tree, now = self.modules_tree, utc_now()
        for name, heading, *_ in self.module_columns:
            arrow = ("  \u25be" if down else "  \u25b4") if name == column else ""
            tree.heading(name, text=heading + arrow)
        rows = sorted(self.modules_data, key=lambda r: r.name.lower())
        value = lambda r: getattr(r, column)
        known = [r for r in rows if value(r) not in (None, "")]
        known.sort(key=lambda r: value(r).lower() if isinstance(value(r), str) else value(r), reverse=down)
        selected, top = tree.selection(), tree.yview()[0]
        tree.delete(*tree.get_children())
        for r in known + [r for r in rows if value(r) in (None, "")]:  # empty values last, either way
            tree.insert("", "end", iid=r.name, values=(
                r.name, r.application or "-", r.times or "", fmt_time(r.last, now), fmt_time(r.published, now)))
        if selected and tree.exists(selected[0]):
            tree.selection_set(selected[0])
        tree.yview_moveto(top)

    def open_module(self, event):
        name = self.modules_tree.identify_row(event.y)
        if name:
            self.search.set(name)
            self.tabs.select(0)

    # --- log

    def log_line(self, line):
        """(text, tag) as shown."""
        if line is None:
            return "--- log was reset ---", "blue"
        m = data.LOG_LINE.match(line)
        when = data.parse_date(m.group(1)) if m else None
        body = m.group(2) if when else line
        tag = ("red" if body.startswith("FAILED") else "amber" if body.startswith("skip:")
               else "green" if body.startswith("rebuilt:") else "")
        if when and self.local_time.get():
            line = f"{when.astimezone():%Y-%m-%d %H:%M:%S}  {body}"
        return line if len(line) <= LINE_LENGTH else line[:LINE_LENGTH] + " ...", tag

    def show_log(self):
        needle = self.log_filter.get().strip().lower()
        self.log_shown = [l for l in self.log if not needle or (l and needle in l.lower())]
        chunks = [(text + "\n", tag) for text, tag in map(self.log_line, self.log_shown)]
        set_text(self.log_text, chunks)
        if self.follow.get():
            self.log_text.see("end")
            self.log_text.xview_moveto(0)

    def open_log_line(self, event):
        index = int(self.log_text.index(f"@{event.x},{event.y}").split(".")[0]) - 1
        if index >= len(self.log_shown) or not self.log_shown[index]:
            return "break"
        line = self.log_shown[index]
        window = tk.Toplevel(self.root)
        window.title("Log line")
        window.geometry(f"{self.px(700)}x{self.px(320)}")
        window.transient(self.root)
        ttk.Button(window, text="Copy", command=lambda: self.copy(line)).pack(side="bottom", anchor="e", padx=8, pady=8)
        holder = ttk.Frame(window)
        holder.pack(fill="both", expand=True)
        set_text(self.text(holder, height=5), [(line, "")])
        return "break"

    # --- status

    def show_status(self):
        rows = self.status_rows()
        if rows == self.status_shown:
            return
        if self.status_shown and self.status_text.tag_ranges("sel"):
            return  # do not take a selection away while it is being copied
        self.status_shown = rows
        chunks = []
        for name, value in rows:
            chunks += [(name + "\n", "head")] if value is None else [(f"{name}\t{value}\n", "row")]
        set_text(self.status_text, chunks)

    def status_rows(self):
        snap, probe, config = self.snap, self.probe, self.config
        show = lambda value: "-" if value in (None, "") else str(value)
        rows = [("Schedule", None)]
        task = probe.sync if probe else None
        if task:
            result = TASK_RESULTS.get(task.result, f"0x{task.result & 0xFFFFFFFF:X}" if task.result is not None else "-")
            interval = f"every {round(task.interval.total_seconds() / 60)} min" if task.interval else "-"
            rows += [("Task", f"{data.TASK}, {task.state}"), ("Enabled", "yes" if task.enabled else "no"), ("Interval", interval),
                     ("Last run", fmt_full(task.last)), ("Last result", result), ("Next run", fmt_full(task.next))]
            if problem := data.schedule_problem(probe, config.path):
                rows.append(("Problem", problem))
        else:
            rows.append(("Task", f"{data.TASK} is not installed" if probe else "unknown"))
        watch = probe.watch if probe else None
        rows.append(("Watcher task", f"{watch.state}, started {fmt_full(watch.last)}" if watch else self.watcher_text()))
        if snap.lock.present and not snap.lock.running:
            rows.append(("Stale lock", f"sync.lock of {fmt_full(snap.lock.since)} was left by a run that was stopped; "
                                       "the next run replaces it"))

        port = {True: "open", False: "closed", None: "unknown"}[snap.port]
        rows += [("Service Studio", None), ("Windows", show(probe.windows if probe else None)),
                 ("Add-on port", f"{config.port}, {port}"), ("Checked", fmt_full(probe.at) if probe else "-")]

        meta, imported = snap.meta or {}, snap.imported or {}
        rows += [("Graph", None), ("Scope", show(meta.get("scope") or config.values.get("scope"))),
                 ("Rebuilt at", fmt_full(data.parse_date(meta.get("rebuiltAt")))),
                 ("Modules", show(len(imported) or None)), ("In the last import", f"{sum(imported.values())} re-rendered")]
        for name, (size, modified) in snap.files.items():
            rows.append((name, f"{size / 1e6:,.1f} MB, {fmt_full(modified)}"))
        counted = [r.counts for r in snap.runs if r.result == "rebuilt" and r.counts][:2]
        for key, label in (("nodes", "Nodes"), ("edges", "Edges"), ("violation", "Violations"), ("actions", "Actions"),
                           ("flow nodes", "Flow nodes"), ("unknown", "Unknown"), ("parse error", "Parse errors")):
            if counted and key in counted[0]:
                change = counted[0][key] - counted[1].get(key, 0) if len(counted) > 1 else 0
                rows.append((label, f"{counted[0][key]:,}" + (f"   ({change:+,} since the previous rebuild)" if change else "")))

        state = snap.state or {}
        done = state.get("done")
        rows += [("Sync state", None), ("Baseline", fmt_full(data.parse_date(state.get("baseline")))),
                 ("Last check", fmt_full(data.parse_date(state.get("lastCheck")))),
                 ("Modules tracked", show(len(done) if isinstance(done, dict) else None))]
        rows += [("Config", None), ("File", config.path)]
        rows += [(key, show(config.values.get(key))) for key in data.CONFIG_KEYS if key != "studioPort"]
        rows.append(("studioPort", str(config.port)))
        return rows


# --- start -------------------------------------------------------------------------------------------------


def main():
    args = sys.argv[1:]
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sync.config.json")
    if "--config" in args[:-1]:
        path = args[args.index("--config") + 1]
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(1)
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("osgraph.sync.dashboard")
    except (OSError, AttributeError):
        pass
    root = tk.Tk()
    root.withdraw()
    try:
        config = data.load_config(path)
    except (OSError, ValueError) as err:
        messagebox.showerror("Graph sync", f"Could not read the config\n{os.path.abspath(path)}\n\n{err}")
        return

    key = os.path.normcase(os.path.realpath(config.path))
    name = "osgraph-dashboard-" + hashlib.sha256(key.encode()).hexdigest()[:16]
    mutex = kernel32.CreateMutexW(None, False, "Local\\" + name)  # held until the process ends
    if mutex and ctypes.get_last_error() == 183:  # ERROR_ALREADY_EXISTS
        tray.show_existing(name)
        return

    def on_error(text):
        try:
            log = config.file("dashboard.error.log")
            fresh = not os.path.exists(log) or os.path.getsize(log) > 200_000
            with open(log, "w" if fresh else "a", encoding="utf-8") as f:
                f.write(f"{datetime.now():%Y-%m-%d %H:%M:%S}\n{data.redact(text)}\n")
        except OSError:
            pass

    root.report_callback_exception = lambda *exc: on_error("".join(traceback.format_exception(*exc)))
    try:
        dashboard = Dashboard(root, config, on_error, name)
        if "--tray" not in args or not dashboard.in_tray:
            root.deiconify()
        root.mainloop()
    except Exception as err:
        on_error(traceback.format_exc())
        messagebox.showerror("Graph sync", f"The dashboard stopped: {err}\n\nDetails: {config.file('dashboard.error.log')}")


if __name__ == "__main__":
    main()
