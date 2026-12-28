"""Run from the repo root: python -m unittest discover osgraph/sync/tests"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import dashboard_data as d  # noqa: E402

UTC = timezone.utc
NOW = datetime(2026, 1, 31, 12, 0, tzinfo=UTC)
SUMMARY = ("1 added, 2 changed, 30 unchanged, 4 missing, 5 duplicated, 6 failed | graph.json  700 nodes, 800 edges, "
           "9 violation(s) | flows.json  100 actions, 1100 flow nodes, 12 unknown, 13 parse error(s)")
CONFIG = os.path.abspath("sync.config.json")


def stamp(minute, second=0):
    return f"2026-01-31T10:{minute:02d}:{second:02d}.123Z"


def record(minute, result="rebuilt", **extra):
    return json.dumps({"v": 1, "started": stamp(minute), "ended": stamp(minute, 30), "durationMs": 30000,
                       "dryRun": False, "result": result, **extra})


def parse(*lines):
    parser = d.LogParser()
    for i, line in enumerate(lines):
        parser.feed(f"{stamp(i)} {line}")
    return parser.runs


class Parsers(unittest.TestCase):
    def test_dates(self):
        self.assertEqual(d.parse_date("2026-01-31T10:08:08.837Z"), datetime(2026, 1, 31, 10, 8, 8, 837000, UTC))
        self.assertEqual(d.parse_date("2026-01-31T22:34:29.3630000+02:00"), datetime(2026, 1, 31, 20, 34, 29, 363000, UTC))
        self.assertEqual(d.parse_date("2026-01-31T10:00:00-05:30"), datetime(2026, 1, 31, 15, 30, tzinfo=UTC))
        for bad in (None, "", "soon", 5, {}, "2026-13-31T10:00:00Z"):
            self.assertIsNone(d.parse_date(bad))

    def test_intervals(self):
        self.assertEqual(d.parse_interval("PT30M"), timedelta(minutes=30))
        self.assertEqual(d.parse_interval("PT1H"), timedelta(hours=1))
        self.assertEqual(d.parse_interval("PT1H30M"), timedelta(minutes=90))
        self.assertEqual(d.parse_interval("P1D"), timedelta(days=1))
        for bad in ("", None, "P", "PT", "30"):
            self.assertIsNone(d.parse_interval(bad))

    def test_counts(self):
        self.assertEqual(d.parse_counts(SUMMARY), {
            "added": 1, "changed": 2, "unchanged": 30, "missing": 4, "duplicated": 5, "failed": 6, "nodes": 700,
            "edges": 800, "violation": 9, "actions": 100, "flow nodes": 1100, "unknown": 12, "parse error": 13})

    def test_config_paths(self):
        arguments = '--headless "C:\\node.exe" "C:\\a b\\sync.mjs" --config "C:\\Some Dir\\sync.config.json"'
        self.assertEqual(d.task_config(arguments), "C:\\Some Dir\\sync.config.json")
        self.assertTrue(d.same_path("C:\\Some Dir\\x.json", "c:/some dir/X.json"))
        self.assertFalse(d.same_path("C:\\Some Dir\\x.json", "C:\\Other\\x.json"))
        self.assertIsNone(d.task_config("no config here"))

    def test_redact(self):
        for text in ('{"sessionToken":"abc123"}', '{\\"sessionToken\\":\\"abc123\\"}', "sessionToken = abc123"):
            self.assertNotIn("abc123", d.redact(text))
            self.assertIn("<hidden>", d.redact(text))
        self.assertEqual(d.redact("Call createSessionToken first"), "Call createSessionToken first")

    def test_config_drops_token_keys(self):
        with tempfile.TemporaryDirectory() as home:
            path = os.path.join(home, "c.json")
            with open(path, "w", encoding="utf-8") as f:
                json.dump({"scope": "s", "graphDir": "g", "tokenDirs": ["secret-dir"], "readerTokenCache": "secret"}, f)
            config = d.load_config(path)
            self.assertNotIn("secret", repr(config))
            self.assertEqual((config.port, config.graph), (48720, os.path.join(home, "g", "s")))


class Log(unittest.TestCase):
    def test_line_shapes(self):
        runs = parse(
            "starting from 2026-01-01T00:00:00.000Z", "note: not in scope: App_X_CW, App_Y_CW",
            "pulling 2: App_A_BL, App_One", "importing", SUMMARY, "rebuilt: App_A_BL, App_One",
            "no changes", "skip: 3 changed, but no token.txt is accepted by Studio",
            "FAILED: old, form", "pulling 1: App_A_BL", "FAILED (2): new: form",
            "dry run: 0 changed: -", "dry run: 2 changed: App_A_BL, App_B_CS", "something unknown")
        self.assertEqual([r.result for r in runs],
                         ["rebuilt", "no-changes", "skipped", "failed", "failed", "dry-run", "dry-run"])
        rebuilt, nothing, skipped, old, new, dry0, dry2 = runs
        self.assertEqual([m.name for m in rebuilt.modules], ["App_A_BL", "App_One"])
        self.assertEqual(rebuilt.unscoped, ["App_X_CW", "App_Y_CW"])
        self.assertEqual(rebuilt.counts["flow nodes"], 1100)
        self.assertEqual((nothing.counts, nothing.modules), ({}, []))
        self.assertEqual(skipped.reason, "3 changed, but no token.txt is accepted by Studio")
        self.assertEqual((old.exit, old.error), ("", "old, form"))
        self.assertEqual((new.exit, new.error, [m.name for m in new.modules]), ("2", "new: form", ["App_A_BL"]))
        self.assertEqual((dry0.modules, len(dry2.modules), dry2.dry_run), ([], 2, True))

    def test_overlapping_skip_keeps_the_running_details(self):
        skipped, rebuilt = parse(SUMMARY, "skip: a run is already in progress", "rebuilt: App_A_BL")
        self.assertEqual((skipped.summary, rebuilt.summary), ("", SUMMARY))

    def test_odd_lines(self):
        parser = d.LogParser()
        for line in ("", "no date", "2026-01-31T99:99:99Z no changes", f"{stamp(1)} FAILED (1): {'x' * 5000}"):
            parser.feed(line)
        self.assertEqual([len(r.error) for r in parser.runs], [5000])


class Environments(unittest.TestCase):
    def test_pick_moves_state_and_graph(self):
        with tempfile.TemporaryDirectory() as home:
            config = d.Config(os.path.join(home, "c.json"), home,
                              {"environment": "Dev.example.com", "environments": ["dev.example.com", "qa.example.com"],
                               "graphDir": "graph", "scope": "s"})
            self.assertEqual(config.environments, ["dev.example.com", "qa.example.com"])
            self.assertEqual((config.picked, config.graph, config.state_file),
                             ("dev.example.com", os.path.join(home, "graph", "s"), os.path.join(home, "state.json")))
            config.pick("qa.example.com")
            self.assertEqual((config.picked, config.graph, config.state_file),
                             ("qa.example.com", os.path.join(home, "graph-qa", "s"), os.path.join(home, "state-qa.json")))
            config.pick("dev.example.com")
            self.assertFalse(os.path.exists(os.path.join(home, "environment.txt")))


class Files(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = folder.name

    def write(self, name, text, mode="w"):
        path = os.path.join(self.home, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, mode, encoding="utf-8", newline="") as f:
            f.write(text)
        return path

    def files(self):
        self.write("c.json", json.dumps({"graphDir": "g", "scope": "s"}))
        return d.Files(d.load_config(os.path.join(self.home, "c.json")))

    def test_tail(self):
        path = os.path.join(self.home, "f")
        tail = d.Tail(path)
        self.assertEqual(tail.read(), (False, []))  # missing
        self.write("f", "one\ntwo\nhal")
        self.assertEqual(tail.read(), (False, ["one", "two"]))
        self.write("f", "f\nthree\n", "a")
        self.assertEqual(tail.read(), (False, ["half", "three"]))
        self.assertEqual(tail.read(), (False, []))
        self.write("f", "")
        self.assertEqual(tail.read(), (True, []))
        self.write("f", "new\n")
        self.assertEqual(tail.read(), (False, ["new"]))
        self.write("f", "replaced by something longer\n")
        self.assertEqual(tail.read(), (True, ["replaced by something longer"]))

    def test_reading_does_not_block_a_delete(self):
        path = self.write("sync.lock", "1")
        with d.open_shared(path):
            os.remove(path)

    def test_records(self):
        files = self.files()
        self.assertEqual(files.poll()[0].runs, [])  # nothing there at all
        self.write("runs.jsonl", record(1, modules=[{"name": "App_A_BL", "application": "App_One",
                                                     "at": "2026-01-31T12:05:01.4970000+02:00"}, {"bad": 1}, 7])
                   + "\n{broken\n[1]\n" + '{"v":9,"result":"strange"}\n' + record(2, "no-changes")[:20])
        runs = files.poll()[0].runs
        self.assertEqual([r.result for r in runs], ["strange", "rebuilt"])
        self.assertIsNone(runs[0].when)
        self.assertEqual([(m.name, m.application, m.at.hour) for m in runs[1].modules], [("App_A_BL", "App_One", 12)])
        self.assertEqual(runs[1].duration, timedelta(seconds=30))
        self.write("runs.jsonl", record(2, "no-changes")[20:] + "\n", "a")
        self.assertEqual(files.poll()[0].runs[0].result, "no-changes")
        self.write("runs.jsonl", record(5, "failed", error="e", exit=2) + "\n")  # trimmed
        runs = files.poll()[0].runs
        self.assertEqual([(r.result, r.exit) for r in runs], [("failed", "2")])

    def test_backfill(self):
        files = self.files()
        self.write("sync.log", f"{stamp(1)} no changes\n{stamp(5, 29)} no changes\n")
        self.assertEqual(len(files.poll()[0].runs), 2)
        self.write("runs.jsonl", record(5, "no-changes") + "\n")
        self.assertEqual([r.source for r in files.poll()[0].runs], ["jsonl", "log"])
        self.write("sync.log", "")
        snap, _, reset = files.poll()
        self.assertTrue(reset)
        self.assertEqual([r.source for r in snap.runs], ["jsonl"])

    def test_json_files(self):
        files = self.files()
        self.write("g/s/import.json", json.dumps({"modules": [{"module": "App_A_BL", "cached": False},
                                                              {"module": "App_B_CS", "cached": True}]}))
        self.write("state.json", '{"lastCheck": "x"}')
        self.assertEqual(files.poll()[0].imported, {"App_A_BL": True, "App_B_CS": False})
        self.write("state.json", '{"lastCh')
        self.assertEqual(files.poll()[0].state, {"lastCheck": "x"})

    def test_lock(self):
        path = os.path.join(self.home, "sync.lock")
        self.assertFalse(d.read_lock(path).present)
        self.write("sync.lock", str(os.getpid()))
        self.assertTrue(d.read_lock(path).running)
        os.utime(path, (1_000_000_000, 1_000_000_000))  # older than this process: the number was reused
        self.assertEqual((d.read_lock(path).present, d.read_lock(path).running), (True, False))
        for text in ("", "abc", "99999999999999"):
            self.write("sync.lock", text)
            self.assertFalse(d.read_lock(path).running)
        ended = subprocess.Popen([sys.executable, "-c", ""])
        ended.wait()
        self.write("sync.lock", str(ended.pid))
        self.assertFalse(d.read_lock(path).running)

    def test_progress(self):
        files = self.files()
        self.write("sync.lock", str(os.getpid()))
        now = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S.999Z")
        self.write("sync.log", f"{stamp(1)} no changes\n")
        self.assertEqual(files.poll()[0].progress, "")  # a line of an earlier run
        self.write("sync.log", f"{now} importing\n", "a")
        self.assertEqual(files.poll()[0].progress, "importing")


class History(unittest.TestCase):
    def runs(self, *specs):
        return [d.run_from_record(record(i, result, **extra), str(i)) for i, (result, extra) in enumerate(specs)][::-1]

    def test_grouping(self):
        runs = self.runs(("skipped", {"reason": "a"}), ("skipped", {"reason": "a"}), ("skipped", {"reason": "b"}),
                         ("no-changes", {}), ("no-changes", {}), ("failed", {}), ("failed", {}))
        self.assertEqual([len(g) for g in d.group_repeats(runs)], [1, 1, 2, 1, 2])

    def test_modules_and_search(self):
        mods = lambda *names: {"modules": [{"name": n, "application": "App_One"} for n in names]}
        runs = self.runs(("rebuilt", mods("App_A_BL")), ("rebuilt", mods("App_A_BL", "App_B_CS")),
                         ("failed", mods("App_C_SL", "App_A_BL")))
        rows = {r.name: r for r in d.module_rows(runs, {"App_A_BL": "2026-01-31T10:00:00Z", "Gone": "x"},
                                                 {"App_A_BL": True, "App_D_CS": False})}
        self.assertEqual({n: r.times for n, r in rows.items()}, {"App_A_BL": 2, "App_B_CS": 1, "App_D_CS": 0})
        self.assertEqual(rows["App_A_BL"].last, runs[1].ended)
        self.assertEqual((rows["App_A_BL"].application, rows["App_A_BL"].rerendered), ("App_One", True))
        self.assertEqual([m.name for m in d.matching(runs[1], " app_b ")], ["App_B_CS"])
        self.assertEqual(d.today_stats(runs, runs[0].when),
                         {"runs": 3, "rebuilt": 2, "modules": 2, "failed": 1, "skipped": 0})


class State(unittest.TestCase):
    def snap(self, *results, **values):
        runs = [d.run_from_record(record(50, r, reason=reason), "x") for r, reason in results]
        for run in runs:
            run.ended = NOW - timedelta(minutes=10)
        task = d.Task("Ready", True, NOW, NOW + timedelta(minutes=20), 0, timedelta(minutes=30), f'--config "{CONFIG}"')
        base = dict(runs=runs, port=True, probe=d.Probe(task, None, 1, 1, NOW), state={"lastCheck": stamp(50)})
        return d.Snapshot(**{**base, **values})

    def key(self, snap):
        return d.overall(snap, CONFIG, NOW)[0]

    def test_approval_after_a_skipped_run(self):
        waiting = self.snap(("skipped", "3 changed, but no token.txt is accepted by Studio")).runs
        started = waiting[0].started or waiting[0].ended
        self.assertTrue(d.approved_since(waiting, started + timedelta(seconds=12)))
        self.assertFalse(d.approved_since(waiting, started - timedelta(minutes=5)))
        self.assertFalse(d.approved_since(waiting, None))
        self.assertFalse(d.approved_since(self.snap(("no-changes", "")).runs, NOW))
        with tempfile.TemporaryDirectory() as home:
            config = d.Config(os.path.join(home, "sync.config.json"), home, {}, ("ws",))
            self.assertIsNone(d.newest_token_time(config))
            os.makedirs(os.path.join(home, "ws", "a"))
            open(os.path.join(home, "ws", "a", "token.txt"), "w").close()
            self.assertIsNotNone(d.newest_token_time(config))

    def test_rules(self):
        failed, waiting = ("failed", ""), ("skipped", "3 changed, but no token.txt is accepted by Studio")
        lock = d.Lock(True, True, NOW - timedelta(seconds=75))
        closed = lambda s: setattr(s.probe, "windows", 0) or setattr(s, "port", False) or s
        self.assertEqual(d.overall(self.snap(failed, lock=lock, progress="importing"), CONFIG, NOW)[2],
                         "Running, 01:15  importing")
        for change in ({"enabled": False}, {"arguments": '--config "C:\\other.json"'}):
            snap = self.snap(failed)
            vars(snap.probe.sync).update(change)
            self.assertEqual(self.key(snap), "schedule")
        self.assertEqual(self.key(self.snap(probe=d.Probe(None, None, 1))), "schedule")
        self.assertEqual(self.key(self.snap(failed, port=False)), "paused")
        self.assertEqual(self.key(closed(self.snap(failed))), "failed")
        self.assertEqual(d.overall(closed(self.snap(waiting)), CONFIG, NOW)[2],
                         "Waiting: 3 modules changed, Studio session not approved")
        self.assertEqual(self.key(closed(self.snap(("skipped", "other")))), "idle")
        late = self.snap(("no-changes", ""))
        late.probe.sync.next = NOW - timedelta(minutes=6)
        self.assertEqual(self.key(late), "overdue")
        old = self.snap(("no-changes", ""))
        old.runs[0].ended = NOW - timedelta(minutes=61)
        self.assertEqual(self.key(old), "overdue")
        self.assertEqual(self.key(self.snap(("no-changes", ""))), "ok")
        self.assertEqual(self.key(self.snap(("dry-run", ""), failed)), "failed")  # dry runs do not count
        self.assertEqual(self.key(self.snap()), "ok")

    def test_unknown(self):
        self.assertEqual(self.key(d.Snapshot()), "unknown")
        self.assertEqual(self.key(self.snap(probe=None)), "unknown")

    def test_probe_output(self):
        probe = d.parse_probe(json.dumps({
            "sync": {"state": "Ready", "last": "2026-01-31T10:08:08Z", "next": {}, "result": 0, "interval": "PT30M",
                     "enabled": True, "arguments": "x"}, "watch": None, "studio": {"processes": 2, "windows": {}}}))
        self.assertEqual((probe.sync.next, probe.sync.interval, probe.watch), (None, timedelta(minutes=30), None))
        self.assertEqual((probe.processes, probe.windows), (2, 0))


if __name__ == "__main__":
    unittest.main()
