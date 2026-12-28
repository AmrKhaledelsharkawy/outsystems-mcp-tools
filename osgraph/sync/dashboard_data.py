"""Everything the graph sync dashboard knows, without any Tk: config, file tails, history, state, probes.

Read-only. It never touches a Service Studio session token: the config's token keys are dropped while
loading, and the only contact with Studio is a TCP connect to its local port that is closed at once.
"""
from __future__ import annotations

import ctypes
import contextlib
import json
import os
import re
import socket
import subprocess
import sys
import time
from ctypes import wintypes
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

TASK = "osgraph-sync"
WATCH_TASK = "osgraph-studio-watch"
CREATE_NO_WINDOW = 0x08000000
# The only config keys the dashboard keeps. The token keys are deliberately not among them.
CONFIG_KEYS = ("models", "graphDir", "scope", "skip", "reportUnscoped", "studioPort", "environment", "environments")


# --- small parsers -----------------------------------------------------------------------------

_DATE = re.compile(r"^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:?\d\d)?$")


def parse_date(text):
    """ISO date with `Z` or an offset and any number of fraction digits; None when it is not one."""
    m = _DATE.match(text) if isinstance(text, str) else None
    if not m:
        return None
    base, fraction, zone = m.groups()
    try:
        value = datetime.strptime(base, "%Y-%m-%dT%H:%M:%S")
        value = value.replace(microsecond=int((fraction or "0")[:6].ljust(6, "0")))
        if zone in (None, "Z"):
            return value.replace(tzinfo=timezone.utc)
        minutes = int(zone[1:3]) * 60 + int(zone[-2:])
        return value.replace(tzinfo=timezone(timedelta(minutes=-minutes if zone[0] == "-" else minutes)))
    except ValueError:
        return None


def parse_interval(text):
    """`PT30M`, `PT1H30M`, `P1D` -> timedelta; None when empty or unknown."""
    m = re.fullmatch(r"P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?", text or "")
    if not m or not any(m.groups()):
        return None
    d, h, mi, s = (int(g or 0) for g in m.groups())
    return timedelta(days=d, hours=h, minutes=mi, seconds=s)


_COUNTS = re.compile(
    r"(\d+)\s+(added|changed|unchanged|missing|duplicated|failed|flow nodes|nodes|edges|violation|actions|unknown|parse error)"
)


def parse_counts(summary):
    return {name: int(n) for n, name in _COUNTS.findall(summary or "")}


_TOKEN = re.compile(r"""(sessionToken\\*["']?\s*[:=]\s*\\*["']?)[^"'\\\s,}]+""", re.I)


def redact(text):
    return _TOKEN.sub(r"\1<hidden>", text)


def same_path(a, b):
    norm = lambda p: os.path.normcase(os.path.realpath(p))
    return norm(a) == norm(b)


def task_config(arguments):
    """The `--config` path in a scheduled task's arguments."""
    m = re.search(r'--config\s+(?:"([^"]+)"|(\S+))', arguments or "")
    return (m.group(1) or m.group(2)) if m else None


def fmt_duration(delta):
    if delta is None:
        return "-"
    s = max(0, int(delta.total_seconds()))
    if s >= 3600:
        return f"{s // 3600}h {s % 3600 // 60:02d}m"
    return f"{s // 60}m {s % 60:02d}s" if s >= 60 else f"{s}s"


def fmt_clock(delta):
    s = max(0, int(delta.total_seconds()))
    return f"{s // 3600}:{s % 3600 // 60:02d}:{s % 60:02d}" if s >= 3600 else f"{s // 60:02d}:{s % 60:02d}"


def plural(n, word):
    return f"{n} {word}" if n == 1 else f"{n} {word}s"


# --- config --------------------------------------------------------------------------------------


@dataclass
class Config:
    path: str
    home: str
    values: dict
    token_dirs: tuple = field(default=(), repr=False)  # searched for file dates only, never shown

    @property
    def port(self):
        return self.values.get("studioPort") or 48720

    @property
    def default_environment(self):
        return str(self.values.get("environment") or "").lower()

    @property
    def environments(self):
        """The hosts to choose from, the config's default first."""
        hosts = [self.default_environment, *(str(h).lower() for h in self.values.get("environments") or ())]
        return list(dict.fromkeys(h for h in hosts if h))

    @property
    def picked(self):
        """The host the next run syncs: environment.txt, else the default. The same rule as sync.mjs."""
        try:
            with open(self.file("environment.txt"), encoding="utf-8-sig") as f:
                return f.read().strip().lower() or self.default_environment
        except OSError:
            return self.default_environment

    def pick(self, host):
        if host == self.default_environment:
            with contextlib.suppress(FileNotFoundError):
                os.remove(self.file("environment.txt"))
            return
        with open(self.file("environment.txt"), "w", encoding="utf-8") as f:
            f.write(host + "\n")

    @property
    def suffix(self):
        return "" if self.picked == self.default_environment else "-" + self.picked.split(".")[0]

    @property
    def graph(self):
        folder = os.path.normpath(os.path.join(self.home, self.values.get("graphDir") or "."))
        return os.path.join(folder + self.suffix, self.values.get("scope") or "")

    @property
    def state_file(self):
        return self.file(f"state{self.suffix}.json")

    def file(self, name):
        return os.path.join(self.home, name)


def load_config(path):
    path = os.path.abspath(path)
    with open(path, encoding="utf-8-sig") as f:
        raw = json.load(f)
    if not isinstance(raw, dict):
        raise ValueError("the config is not a JSON object")
    return Config(path, os.path.dirname(path), {k: raw[k] for k in CONFIG_KEYS if k in raw},
                  tuple(raw.get("tokenDirs") or ()))


# --- reading files another process is writing -------------------------------------------------------


_k32 = ctypes.WinDLL("kernel32", use_last_error=True)
_k32.CreateFileW.restype = wintypes.HANDLE
_k32.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                             wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
_k32.OpenProcess.restype = wintypes.HANDLE
_k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
_k32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
_k32.GetProcessTimes.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(wintypes.FILETIME)] * 4
_k32.CloseHandle.argtypes = [wintypes.HANDLE]


def open_shared(path):
    """Open for reading without ever getting in the writer's way.

    Python's own open() does not share DELETE, so a sync that removes `sync.lock` or renames a file in the
    same instant would fail with a sharing violation. This allows read, write and delete by others.
    """
    import msvcrt

    sys.audit("open", path, "rb", 0)  # CreateFileW raises no audit event itself; keep reads auditable
    handle = _k32.CreateFileW(path, 0x80000000, 0x7, None, 3, 0x80, None)
    if handle is None or handle == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    return os.fdopen(msvcrt.open_osfhandle(handle, os.O_RDONLY), "rb")


class Tail:
    """Complete lines appended to a file since the last read. A smaller or replaced file starts over."""

    def __init__(self, path):
        self.path, self.offset, self.head, self.stamp = path, 0, b"", None

    def read(self):
        """(was_reset, new_lines); nothing new when the file is unchanged, missing or locked."""
        try:
            st = os.stat(self.path)
            stamp = (st.st_size, st.st_mtime_ns)
            if stamp == self.stamp:
                return False, []
            with open_shared(self.path) as f:
                head = f.read(len(self.head))
                reset = self.offset > 0 and (st.st_size < self.offset or head != self.head)
                offset = 0 if reset else self.offset
                f.seek(offset)
                data = f.read()
                f.seek(0)
                end = offset + data.rfind(b"\n") + 1
                self.head = f.read(min(end, 128))
        except OSError:
            return False, []
        self.stamp, self.offset = stamp, end
        lines = data[: end - offset].decode("utf-8", "replace").split("\n")[:-1]
        return reset, [line.rstrip("\r") for line in lines]


class JsonFile:
    """A JSON file re-read when it changes; keeps the last good value when caught half-written."""

    def __init__(self, path, convert=lambda v: v):
        self.path, self.convert, self.stamp, self.value = path, convert, None, None

    def read(self):
        try:
            st = os.stat(self.path)
            stamp = (st.st_size, st.st_mtime_ns)
            if stamp != self.stamp:
                with open_shared(self.path) as f:
                    self.value = self.convert(json.loads(f.read().decode("utf-8-sig")))
                self.stamp = stamp
        except (OSError, ValueError, TypeError, AttributeError, KeyError):
            pass
        return self.value


# --- history ------------------------------------------------------------------------------------------


@dataclass
class Module:
    name: str
    application: str = ""
    at: datetime | None = None


@dataclass
class Run:
    id: str
    source: str  # "jsonl" or "log"
    result: str
    started: datetime | None = None
    ended: datetime | None = None
    duration: timedelta | None = None
    dry_run: bool = False
    reason: str = ""
    error: str = ""
    exit: str = ""
    modules: list = field(default_factory=list)
    unscoped: list = field(default_factory=list)
    summary: str = ""

    @property
    def when(self):
        return self.ended or self.started

    @property
    def counts(self):
        return parse_counts(self.summary)


def _text(value):
    return redact(value) if isinstance(value, str) else ""


def run_from_record(line, run_id):
    """A Run from one runs.jsonl line, with whatever fields it has; None when it is not a record."""
    try:
        r = json.loads(line)
    except ValueError:
        return None
    if not isinstance(r, dict):
        return None
    lists = lambda key: r[key] if isinstance(r.get(key), list) else []
    ms = r.get("durationMs")
    return Run(
        id=run_id, source="jsonl", result=str(r.get("result") or "unknown"),
        started=parse_date(r.get("started")), ended=parse_date(r.get("ended")),
        duration=timedelta(milliseconds=ms) if isinstance(ms, (int, float)) else None,
        dry_run=bool(r.get("dryRun")) or r.get("result") == "dry-run",
        reason=_text(r.get("reason")), error=_text(r.get("error")), exit=str(r.get("exit", "")),
        modules=[Module(str(m["name"]), str(m.get("application") or ""), parse_date(m.get("at")))
                 for m in lists("modules") if isinstance(m, dict) and m.get("name")],
        unscoped=[str(n) for n in lists("unscoped")], summary=_text(r.get("summary")),
    )


LOG_LINE = re.compile(r"^(\d{4}-\d\d-\d\dT[\d:.]+Z) (.*)$")
_FAILED = re.compile(r"FAILED(?: \(([^)]*)\))?: (.*)")


def _names(text):
    return [n for n in (part.strip() for part in text.split(",")) if n and n != "-"]


class LogParser:
    """Turns sync.log lines into runs. Detail lines wait for the line that ends their run."""

    def __init__(self):
        self.runs, self._pending, self._n = [], {}, 0

    def feed(self, line):
        m = LOG_LINE.match(line)
        ended = parse_date(m.group(1)) if m else None
        if not ended:
            return
        text = m.group(2)
        if text.startswith("rebuilt: "):
            self._close(ended, "rebuilt", modules=_names(text[9:]))
        elif text == "no changes":
            self._close(ended, "no-changes")
        elif text.startswith("skip: "):
            self._close(ended, "skipped", reason=redact(text[6:]))
        elif text.startswith("dry run: "):
            self._close(ended, "dry-run", modules=_names(text.partition("changed: ")[2]), dry_run=True)
        elif failed := _FAILED.match(text):
            self._close(ended, "failed", exit=failed.group(1) or "", error=redact(failed.group(2)))
        elif text.startswith("note: not in scope: "):
            self._pending["unscoped"] = _names(text[20:])
        elif text.startswith("pulling "):
            self._pending["modules"] = _names(text.partition(": ")[2])
        elif re.match(r"\d+ added,", text):
            self._pending["summary"] = text

    def _close(self, ended, result, **values):
        if values.get("reason") != "a run is already in progress":  # that line lands in the middle of another run
            values = {**self._pending, **values}
            self._pending = {}
        self._n += 1
        values["modules"] = [Module(n) for n in values.get("modules", [])]
        self.runs.append(Run(id=f"l{self._n}", source="log", result=result, ended=ended, **values))


def merge_history(log_runs, record_runs):
    """Newest first. The log only fills in what is older than the first record."""
    first = min((r.started or r.ended for r in record_runs if r.when), default=None)
    older = [r for r in log_runs if first is None or r.ended < first]
    return (older + record_runs)[::-1]


def group_repeats(runs):
    """Neighbouring skipped / no-changes runs with the same reason become one group."""
    groups = []
    for r in runs:
        last = groups[-1][0] if groups else None
        if last and r.result in ("skipped", "no-changes") and (r.result, r.reason) == (last.result, last.reason):
            groups[-1].append(r)
        else:
            groups.append([r])
    return groups


def matching(run, needle):
    needle = needle.strip().lower()
    return [m for m in run.modules if needle in m.name.lower()]


@dataclass
class ModuleRow:
    name: str
    application: str = ""
    times: int = 0
    last: datetime | None = None
    published: datetime | None = None
    rerendered: bool = False


def module_rows(runs, done, imported):
    """Per-module totals. `done`: name -> published date; `imported`: name -> re-rendered by the last import."""
    rows = {name: ModuleRow(name, rerendered=fresh) for name, fresh in (imported or {}).items()}
    for run in runs:  # newest first, so the first value found is the latest
        for m in run.modules:
            if run.result != "rebuilt" and m.name not in rows:
                continue
            row = rows.setdefault(m.name, ModuleRow(m.name))
            row.application = row.application or m.application
            if run.result == "rebuilt":
                row.times += 1
                row.last = row.last or run.when
    for name, published in (done or {}).items():
        if name in rows:
            rows[name].published = parse_date(published)
    return list(rows.values())


def today_stats(runs, now):
    day = now.astimezone().date()
    today = [r for r in runs if not r.dry_run and r.when and r.when.astimezone().date() == day]
    rebuilt = [r for r in today if r.result == "rebuilt"]
    return {
        "runs": len(today), "rebuilt": len(rebuilt),
        "modules": len({m.name for r in rebuilt for m in r.modules}),
        "failed": sum(r.result == "failed" for r in today),
        "skipped": sum(r.result == "skipped" for r in today),
    }


# --- probes ---------------------------------------------------------------------------------------------


@dataclass
class Lock:
    present: bool = False
    running: bool = False
    since: datetime | None = None


def process_started(pid):
    """Start time of a live process as a Unix time, or None when it is not running.

    Not os.kill(pid, 0): on Windows that terminates the process.
    """
    handle = _k32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return None
    try:
        code = wintypes.DWORD()
        if not _k32.GetExitCodeProcess(handle, ctypes.byref(code)) or code.value != 259:  # STILL_ACTIVE
            return None
        times = [wintypes.FILETIME() for _ in range(4)]
        if not _k32.GetProcessTimes(handle, *map(ctypes.byref, times)):
            return 0.0
        return ((times[0].dwHighDateTime << 32) + times[0].dwLowDateTime) / 1e7 - 11644473600
    finally:
        _k32.CloseHandle(handle)


def read_lock(path):
    try:
        mtime = os.stat(path).st_mtime
        with open_shared(path) as f:
            text = f.read(32).decode("ascii", "replace").strip()
    except OSError:
        return Lock()
    started = process_started(int(text)) if text.isdigit() and int(text) < 2**32 else None
    # A process younger than the lock only reuses the number of the one that crashed.
    running = started is not None and started <= mtime + 2
    return Lock(True, running, datetime.fromtimestamp(mtime, timezone.utc))


def port_open(port, timeout=1.0):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout):
            return True
    except OSError:
        return False


@dataclass
class Task:
    state: str = ""
    enabled: bool = True
    last: datetime | None = None
    next: datetime | None = None
    result: int | None = None
    interval: timedelta | None = None
    arguments: str = ""


@dataclass
class Probe:
    """None for a task means it is not installed. No Probe at all means unknown."""
    sync: Task | None = None
    watch: Task | None = None
    windows: int = 0
    processes: int = 0
    at: datetime | None = None


_PROBE_SCRIPT = r"""
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
function Utc($d) { if ($d -and $d.Year -gt 2000) { $d.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss') + 'Z' } else { '' } }
function Task($name) {
    try { $t = Get-ScheduledTask -TaskName $name }
    catch { if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { return $null }; throw }
    $i = $t | Get-ScheduledTaskInfo; $g = @($t.Triggers)[0]
    @{ state = "$($t.State)"; last = "$(Utc $i.LastRunTime)"; next = "$(Utc $i.NextRunTime)"; result = [long]$i.LastTaskResult
       interval = "$($g.Repetition.Interval)"; enabled = [bool]$g.Enabled; arguments = "$(@($t.Actions)[0].Arguments)" }
}
$s = @(Get-Process ServiceStudio -ErrorAction SilentlyContinue)
@{ sync = Task 'SYNC'; watch = Task 'WATCH'
   studio = @{ processes = $s.Count; windows = @($s | Where-Object { $_.MainWindowHandle -ne 0 }).Count } } | ConvertTo-Json -Depth 4 -Compress
""".replace("SYNC", TASK).replace("WATCH", WATCH_TASK)


def parse_probe(text, at=None):
    raw = json.loads(text)

    def task(t):
        # Windows PowerShell can write an empty value as {}: anything of the wrong type is "not known".
        if not isinstance(t, dict) or not isinstance(t.get("state"), str):
            return None
        s = lambda key: t[key] if isinstance(t.get(key), str) else ""
        return Task(s("state"), t.get("enabled") is not False and s("state") != "Disabled", parse_date(s("last")),
                    parse_date(s("next")), t["result"] if isinstance(t.get("result"), int) else None,
                    parse_interval(s("interval")), s("arguments"))

    studio = raw.get("studio") or {}
    count = lambda key: studio[key] if isinstance(studio.get(key), int) else 0
    return Probe(task(raw.get("sync")), task(raw.get("watch")), count("windows"), count("processes"), at)


def probe_tasks():
    """Both scheduled tasks and the Studio windows (about 1.5 s), or None when it could not be read."""
    try:
        done = subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", _PROBE_SCRIPT],
            capture_output=True, stdin=subprocess.DEVNULL, timeout=15, creationflags=CREATE_NO_WINDOW,
        )
        return parse_probe(done.stdout.decode("utf-8-sig", "replace"), datetime.now(timezone.utc))
    except (OSError, ValueError, AttributeError, subprocess.SubprocessError):
        return None


def start_sync_task():
    """Start the existing scheduled task. Returns an error text, or "" when it was started."""
    try:
        done = subprocess.run(["schtasks", "/Run", "/TN", TASK], capture_output=True, text=True, errors="replace",
                              stdin=subprocess.DEVNULL, timeout=30, creationflags=CREATE_NO_WINDOW)
        return "" if done.returncode == 0 else (done.stderr or done.stdout).strip() or f"exit code {done.returncode}"
    except (OSError, subprocess.SubprocessError) as err:
        return str(err)


# --- a session approved after a run gave up -------------------------------------------------------------------

_NO_TOKEN = re.compile(r"(\d+) changed, but no")


def waiting_run(runs):
    """The last real run when it gave up for want of an approved session, else None."""
    latest = next((r for r in runs if not r.dry_run), None)
    return latest if latest and latest.result == "skipped" and _NO_TOKEN.match(latest.reason) else None


def newest_token_time(config):
    """When a token.txt under the config's `tokenDirs` was last saved. Only dates are read, never a token."""
    newest = 0.0
    for folder in config.token_dirs:
        root = os.path.normpath(os.path.join(config.home, folder))
        for where, dirs, files in os.walk(root):
            deep = where[len(root):].count(os.sep) >= 6
            dirs[:] = [] if deep else [n for n in dirs if n not in ("node_modules", ".git")]
            if "token.txt" in files:
                try:
                    newest = max(newest, os.stat(os.path.join(where, "token.txt")).st_mtime)
                except OSError:
                    pass
    return datetime.fromtimestamp(newest, timezone.utc) if newest else None


def approved_since(runs, token_at):
    """True when a run is waiting and a session was saved after it started, so another run can succeed."""
    run = waiting_run(runs)
    since = run and (run.started or run.ended)
    return bool(since and token_at and token_at > since)


# --- overall state -----------------------------------------------------------------------------------------


@dataclass
class Snapshot:
    """What is known at one moment. None means not known (yet)."""
    runs: list = field(default_factory=list)
    lock: Lock = field(default_factory=Lock)
    port: bool | None = None
    probe: Probe | None = None
    progress: str = ""  # latest log line of the run in progress
    state: dict | None = None
    meta: dict | None = None
    imported: dict | None = None  # module -> re-rendered by the last import
    files: dict = field(default_factory=dict)  # graph.json / flows.json -> (size, modified)
    token_at: datetime | None = None  # newest saved session, looked up only while a run is waiting for one


def schedule_problem(probe, config_path):
    """Why the schedule cannot run this config, or ""."""
    if probe is None:
        return ""
    if probe.sync is None:
        return "Schedule not installed"
    if not probe.sync.enabled:
        return "Schedule disabled"
    path = task_config(probe.sync.arguments)
    if not path or not same_path(path, config_path):
        return "Schedule belongs to another config"
    return ""


def overall(snap, config_path, now):
    """(key, colour, text) of the first rule that matches."""
    probe, latest = snap.probe, next((r for r in snap.runs if not r.dry_run), None)
    if snap.lock.running:
        detail = f"  {snap.progress}" if snap.progress else ""
        return "running", "blue", f"Running, {fmt_clock(now - snap.lock.since)}{detail}"
    if problem := schedule_problem(probe, config_path):
        return "schedule", "red", problem
    if probe and probe.windows and snap.port is False:
        return "paused", "amber", "Paused: Service Studio opened without the add-on"
    if latest and latest.result == "failed":
        return "failed", "red", "Last run failed"
    if latest and latest.result == "skipped" and latest.reason.startswith("Service Studio is connected to"):
        return "environment", "amber", "Paused: Service Studio is on another environment"
    if latest and latest.result == "skipped" and (m := _NO_TOKEN.match(latest.reason)):
        return "waiting", "amber", f"Waiting: {plural(int(m.group(1)), 'module')} changed, Studio session not approved"
    # An open port means the add-on answers, so the sync works even if no window was counted.
    if probe and not probe.windows and not snap.port:
        return "idle", "grey", "Idle: Service Studio is closed"
    task = probe.sync if probe else None
    if snap.port and task:
        late = task.next and now > task.next + timedelta(minutes=5)
        old = task.interval and latest and latest.when and now - latest.when > 2 * task.interval
        if late or old:
            return "overdue", "amber", "Overdue: the scheduled run did not happen"
    if snap.port is None or probe is None:
        return "unknown", "grey", "Checking the schedule and Service Studio..."
    checked = parse_date((snap.state or {}).get("lastCheck"))
    return "ok", "green", f"Up to date (last check {checked.astimezone():%H:%M})" if checked else "Up to date"


class Files:
    """Polls every file in the sync folder and keeps the derived history."""

    def __init__(self, config):
        self.config = config
        self.log, self.runs_file = Tail(config.file("sync.log")), Tail(config.file("runs.jsonl"))
        self.parser, self.records, self._n = LogParser(), [], 0
        self.history, self.last_line = [], (None, "")
        self.token_at, self.token_checked = None, 0.0
        self.follow()

    def follow(self):
        """Read the state and graph of the environment that is picked."""
        graph = self.config.graph
        self.followed = self.config.picked
        self.state = JsonFile(self.config.state_file, dict)
        self.meta = JsonFile(os.path.join(graph, "meta.json"), dict)
        self.imported = JsonFile(
            os.path.join(graph, "import.json"),
            lambda v: {m["module"]: m.get("cached") is False for m in v["modules"]},
        )

    def poll(self):
        """(snapshot without port and probe, new log lines, whether the log was reset)."""
        if self.config.picked != self.followed:
            self.follow()
        log_reset, lines = self.log.read()
        if log_reset:
            self.parser = LogParser()
        lines = [redact(line) for line in lines]
        for line in lines:
            self.parser.feed(line)
        runs_reset, new = self.runs_file.read()
        if runs_reset:
            self.records = []
        for line in new:
            self._n += 1
            run = run_from_record(line, f"j{self._n}")
            if run:
                self.records.append(run)
        if lines or new or log_reset or runs_reset:
            self.history = merge_history(self.parser.runs, self.records)
        if lines and (m := LOG_LINE.match(lines[-1])):
            self.last_line = (parse_date(m.group(1)), m.group(2))

        lock = read_lock(self.config.file("sync.lock"))
        at, text = self.last_line
        progress = text if lock.running and at and at >= lock.since - timedelta(seconds=1) else ""
        files = {}
        for name in ("graph.json", "flows.json"):  # huge: never opened, only their size and date
            try:
                st = os.stat(os.path.join(self.config.graph, name))
                files[name] = (st.st_size, datetime.fromtimestamp(st.st_mtime, timezone.utc))
            except OSError:
                pass
        if waiting_run(self.history) and time.monotonic() - self.token_checked >= 10:
            self.token_at, self.token_checked = newest_token_time(self.config), time.monotonic()
        snap = Snapshot(self.history, lock, None, None, progress, self.state.read(), self.meta.read(),
                        self.imported.read(), files, self.token_at)
        return snap, lines, log_reset
