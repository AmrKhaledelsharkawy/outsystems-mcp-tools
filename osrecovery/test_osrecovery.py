"""Synthetic tests over a fake UI: no Service Studio, no OCR. Run: python -m unittest -v"""

import contextlib
import io
import itertools
import json
import re
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest import mock

import approve
import consent
import mcp
import osrecovery
import publish
import publish_hook
import reconcile
from osrecovery import (
    Window,
    WindowsUi,
    classify,
    inspect,
    keep_open,
    main,
    skip_dependencies,
)

PROMPT = ["Service Studio", "Do you want to save the changes to the 'Demo_UI' module before", "closing it?",
          "Save", "Don't Save", "Keep Open"]
MAIN = Window(1, 9, 0, "Service Studio", 1900, 1100, False)
DIALOG = Window(2, 9, 1, "Service Studio", 792, 194, False)
WARNING = Window(2, 9, 1, "Incompatible or missing dependencies found", 583, 194, False)


class Fake:
    def __init__(self, windows, texts=None, closes=True):
        self.shown, self.texts, self.closes, self.closed = list(windows), texts or {2: PROMPT}, closes, []

    def accessible(self):
        return True

    def drawn(self, hwnd):
        return contextlib.nullcontext()

    def hung(self, hwnd):
        return False

    def windows(self):
        return list(self.shown)

    def read(self, hwnd):
        value = self.texts[hwnd]
        return value.pop(0) if value and isinstance(value[0], list) else value

    def close(self, hwnd):
        self.closed.append(hwnd)
        if self.closes:
            self.shown = [w for w in self.shown if w.hwnd != hwnd]


class InspectTest(unittest.TestCase):
    def test_no_studio(self):
        self.assertEqual(inspect(Fake([]))["status"], "SESSION_UNAVAILABLE")

    def test_no_dialog_and_tooltip(self):
        tooltip = Window(3, 9, 1, "", 150, 30, False)
        self.assertEqual(inspect(Fake([MAIN, tooltip]))["status"], "NO_BLOCKER")

    def test_minimized(self):
        hidden = Window(1, 9, 0, "Service Studio", 160, 28, True)
        self.assertEqual(inspect(Fake([hidden]))["status"], "NO_BLOCKER")
        self.assertEqual(inspect(Fake([hidden, DIALOG]))["status"], "RECOVERABLE")

    def test_two_dialogs(self):
        other = Window(3, 9, 1, "Service Studio", 800, 600, False)
        self.assertEqual(inspect(Fake([MAIN, DIALOG, other]))["status"], "AMBIGUOUS_TARGET")

    def test_unknown_dialog_has_no_actions(self):
        state = inspect(Fake([MAIN, DIALOG], {2: ["Publish this module?", "Keep Open"]}))
        self.assertEqual((state["status"], state["allowedActions"]), ("UNKNOWN_DIALOG", []))

    def test_upload_prompt_of_a_never_saved_module(self):
        text = ["Do you want to upload the changes to the 'CloneOfDemo_UI' module", "before closing it?",
                "Upload", "Don't Upload", "Keep Open"]
        self.assertEqual(classify(text)["module"], "CloneOfDemo_UI")
        ui = Fake([MAIN, DIALOG], {2: text})
        result = keep_open(ui, "CloneOfDemo_UI", apply=True)
        self.assertEqual((result["status"], result["acted"], ui.closed), ("NO_BLOCKER", True, [2]))

    def test_needs_both_buttons(self):
        self.assertEqual(classify(PROMPT[:-1])["dialogType"], "unknown")


class KeepOpenTest(unittest.TestCase):
    def test_dry_run_does_nothing(self):
        ui = Fake([MAIN, DIALOG])
        self.assertFalse(keep_open(ui, "Demo_UI", apply=False)["acted"])
        self.assertEqual(ui.closed, [])

    def test_apply_closes_only_the_dialog(self):
        ui = Fake([MAIN, DIALOG])
        result = keep_open(ui, "demo_ui", apply=True)
        self.assertEqual((result["status"], result["acted"], ui.closed), ("NO_BLOCKER", True, [2]))

    def test_ocr_confusion_of_i_and_l_is_tolerated(self):
        self.assertTrue(keep_open(Fake([MAIN, DIALOG]), "Demo_Ul", apply=True)["acted"])

    def test_wrong_module_is_refused(self):
        ui = Fake([MAIN, DIALOG])
        self.assertEqual(keep_open(ui, "Demo_SL", apply=True)["status"], "AMBIGUOUS_TARGET")
        self.assertEqual(ui.closed, [])

    def test_dialog_changed_between_inspect_and_act(self):
        ui = Fake([MAIN, DIALOG], {2: [PROMPT, ["Something else"]]})
        self.assertFalse(keep_open(ui, "Demo_UI", apply=True)["acted"])
        self.assertEqual(ui.closed, [])

    def test_prompt_that_stays_is_reported(self):
        result = keep_open(Fake([MAIN, DIALOG], closes=False), "Demo_UI", apply=True, timeout=0.3)
        self.assertEqual((result["status"], result["allowedActions"]), ("UNKNOWN_DIALOG", []))

    def after_close(self, text):
        class Follow(Fake):
            def close(self, hwnd):
                super().close(hwnd)
                self.shown.append(Window(4, 9, 1, "Service Studio", 792, 194, False))

        return keep_open(Follow([MAIN, DIALOG], {2: PROMPT, 4: text}), "Demo_UI", apply=True)

    def test_follow_up_unknown_dialog(self):
        result = self.after_close(["Something else"])
        self.assertEqual((result["status"], result["acted"], result["next"]["status"]),
                         ("NOT_CLEAR", True, "UNKNOWN_DIALOG"))
        self.assertNotIn("evidence", result["next"])

    def test_follow_up_prompt_is_nested(self):
        result = self.after_close([line.replace("Demo_UI", "Demo_SL") for line in PROMPT])
        self.assertEqual((result["status"], result["module"]), ("NOT_CLEAR", "Demo_UI"))
        self.assertEqual((result["next"]["windowId"], result["next"]["module"], result["next"]["allowedActions"]),
                         (4, "Demo_SL", ["keep-open"]))


DEPENDENCIES = ["Incompatibleormissingdependenciesfound", "Your module has incompatible or missing dependencies.",
                "Do you want to manage them now?", "ManageDependencies", "Cancel"]


class DependencyWarningTest(unittest.TestCase):
    def test_cancel_closes_only_the_warning(self):
        ui = Fake([MAIN, WARNING], {2: DEPENDENCIES})
        self.assertFalse(skip_dependencies(ui, apply=False)["acted"])
        result = skip_dependencies(ui, apply=True)
        self.assertEqual((result["status"], result["acted"], ui.closed), ("NO_BLOCKER", True, [2]))

    def test_actions_do_not_cross_dialogs(self):
        warning, prompt = Fake([MAIN, WARNING], {2: DEPENDENCIES}), Fake([MAIN, DIALOG])
        self.assertFalse(keep_open(warning, "Demo_UI", apply=True)["acted"])
        self.assertFalse(skip_dependencies(prompt, apply=True)["acted"])
        self.assertEqual(warning.closed + prompt.closed, [])

    def test_near_miss_text_is_unknown(self):
        for dropped in ("incompatible", "ManageDependencies", "Cancel"):
            lines = [line.replace(dropped, "").replace(dropped.title(), "") for line in DEPENDENCIES]
            self.assertEqual(classify(lines)["dialogType"], "unknown", dropped)


class TitleTest(unittest.TestCase):
    def test_output_names_process_and_title(self):
        state = inspect(Fake([MAIN, DIALOG]))
        self.assertEqual((state["processId"], state["title"]), (9, "Service Studio"))

    def test_wrong_title_is_unknown(self):
        for window, text in ((DIALOG, DEPENDENCIES), (WARNING, PROMPT)):
            state = inspect(Fake([MAIN, window], {2: text}))
            self.assertEqual((state["status"], state["dialogType"], state["allowedActions"]),
                             ("UNKNOWN_DIALOG", "unknown", []))


class Broken(Fake):
    """Fails on the first window listing after the close was posted, or in close itself."""

    def __init__(self, fail_close=False):
        super().__init__([MAIN, DIALOG])
        self.fail_close = fail_close

    def windows(self):
        if self.closed:
            raise OSError("gone")
        return super().windows()

    def close(self, hwnd):
        if self.fail_close:
            raise OSError("PostMessage failed")
        super().close(hwnd)


class ErrorTest(unittest.TestCase):
    def test_error_after_the_close_reports_acted(self):
        result = keep_open(Broken(), "Demo_UI", apply=True)
        self.assertTrue(result["acted"])
        self.assertIn("Do not retry", result["reason"])

    def test_error_before_the_close_reports_not_acted(self):
        result = keep_open(Broken(fail_close=True), "Demo_UI", apply=True)
        self.assertEqual((result["status"], result["acted"]), ("SESSION_UNAVAILABLE", False))


class LineShapeTest(unittest.TestCase):
    """Line shapes as OCR returned them on real captures, with synthetic names."""

    def test_save_prompt_without_spaces(self):
        lines = ["ServiceStudio", "Do you want to save the changes to the'App_Demo_CW' module before", "closing it?",
                 "Save", "Don'tSave", "KeepOpen"]
        self.assertEqual(classify(lines)["module"], "App_Demo_CW")
        self.assertTrue(keep_open(Fake([MAIN, DIALOG], {2: lines}), "APP_Demo_CW", apply=True)["acted"])

    def test_upload_prompt_without_spaces(self):
        lines = ["ServiceStudio", "Do you want to upload the changes to the'CloneOfAPP_Demo_CW' module",
                 "beforeclosingit?", "Upload", "Don'tUpload", "KeepOpen"]
        self.assertEqual(classify(lines)["module"], "CloneOfAPP_Demo_CW")

    def test_dependency_warning(self):
        lines = ["Incompatibleormissingdependenciesfound", "Your module has incompatible or missing dependencies.",
                 "Do you want to manage them now?", "ManageDependencies", "Cancel"]
        self.assertEqual(classify(lines)["dialogType"], "incompatible_dependencies")


class WindowStateTest(unittest.TestCase):
    def test_locked_session(self):
        ui = Fake([MAIN, DIALOG])
        ui.accessible = lambda: False
        result = keep_open(ui, "Demo_UI", apply=True)
        self.assertEqual((result["status"], result["acted"], ui.closed), ("SESSION_UNAVAILABLE", False, []))

    def test_hung_dialog_is_not_captured(self):
        ui = Fake([MAIN, DIALOG])
        ui.hung = lambda hwnd: True
        ui.read = mock.Mock()
        self.assertEqual(inspect(ui)["status"], "SESSION_UNAVAILABLE")
        ui.read.assert_not_called()

    def test_minimized_main_with_a_dialog(self):
        hidden = Window(1, 9, 0, "Service Studio", 160, 28, True)
        self.assertEqual(inspect(Fake([hidden, DIALOG]))["status"], "RECOVERABLE")

    def test_dialog_vanishes_between_inspect_and_act(self):
        class Vanishing(Fake):
            def read(self, hwnd):
                self.shown = [MAIN]
                return PROMPT

        ui = Vanishing([MAIN, DIALOG])
        self.assertFalse(keep_open(ui, "Demo_UI", apply=True)["acted"])
        self.assertEqual(ui.closed, [])

    def test_two_studio_processes(self):
        second = Window(5, 10, 0, "Service Studio", 1900, 1100, False)
        theirs = Window(6, 10, 5, "Service Studio", 792, 194, False)
        self.assertEqual(inspect(Fake([MAIN, second, theirs], {6: PROMPT}))["processId"], 10)
        self.assertEqual(inspect(Fake([MAIN, DIALOG, second, theirs]))["status"], "AMBIGUOUS_TARGET")

    def test_repeated_run(self):
        ui = Fake([MAIN, DIALOG])
        keep_open(ui, "Demo_UI", apply=True)
        again = keep_open(ui, "Demo_UI", apply=True)
        self.assertEqual((again["status"], again["acted"], ui.closed), ("NO_BLOCKER", False, [2]))


class AdapterTest(unittest.TestCase):
    def test_close_posts_only_wm_close(self):
        ui = WindowsUi.__new__(WindowsUi)
        ui.user32 = mock.Mock()
        ui.close(5)
        self.assertEqual(ui.user32.mock_calls, [mock.call.PostMessageW(5, 0x0010, 0, 0)])

    def test_source_has_no_input_apis_or_capture_files(self):
        source = "".join(Path(m.__file__).read_text(encoding="utf-8") for m in (osrecovery, reconcile, publish, mcp, approve, consent))
        for name in ("SendInput", "mouse_event", "keybd_event", "SetForegroundWindow", "imwrite", r"\.save\("):
            self.assertIsNone(re.search(name, source), name)


@unittest.skipUnless(sys.platform == "win32", "Windows only")
class WindowsAdapterTest(unittest.TestCase):
    """Mocked user32, gdi32 and OCR: no window is touched."""

    def setUp(self):
        from ctypes import wintypes

        self.ui = WindowsUi.__new__(WindowsUi)
        self.ui.wt, self.ui.user32 = wintypes, mock.Mock()
        self.ui._image = lambda pid: osrecovery.PROCESS
        self.ui.user32.GetWindow.return_value = 0
        self.ui.user32.IsIconic.return_value = 0
        self.ui.user32.IsWindowVisible.return_value = 1

    def enumerate(self, result=1):
        self.ui.user32.EnumWindows.side_effect = lambda callback, _: callback(7, 0) and result
        return self.ui.windows()

    def test_windows(self):
        self.assertEqual([w.hwnd for w in self.enumerate()], [7])

    def test_failed_enumeration_raises(self):
        with self.assertRaises(OSError):
            self.enumerate(result=0)

    def test_error_in_callback_raises(self):
        self.ui._image = mock.Mock(side_effect=ValueError("boom"))
        with self.assertRaisesRegex(OSError, "boom"):
            self.enumerate()

    def test_locked_desktop_and_hung_window(self):
        self.ui.user32.OpenInputDesktop.return_value = None
        self.assertFalse(self.ui.accessible())
        self.ui.user32.OpenInputDesktop.return_value = 5
        self.assertTrue(self.ui.accessible())
        self.ui.user32.CloseDesktop.assert_called_once_with(5)
        self.ui.user32.IsHungAppWindow.return_value = 1
        self.assertTrue(self.ui.hung(7))

    def capture(self, printed):
        self.ui.user32.PrintWindow.return_value = printed
        with mock.patch.object(osrecovery.ctypes, "WinDLL"), mock.patch.dict(sys.modules, {"numpy": mock.MagicMock()}):
            self.ui._capture(7)

    def test_capture_renders_full_content(self):
        self.capture(printed=1)
        self.assertEqual(self.ui.user32.PrintWindow.call_args.args[2], 2)  # PW_RENDERFULLCONTENT

    def test_failed_capture_raises(self):
        with self.assertRaises(OSError):
            self.capture(printed=0)

    def test_hidden_dialog_is_drawn_off_screen_and_hidden_again(self):
        self.ui.user32.IsWindowVisible.return_value = 0
        with mock.patch("time.sleep"), self.ui.drawn(7):
            self.assertEqual(self.ui.user32.SetWindowPos.call_args.args[2:4], (-20000, -20000))
        self.assertEqual(self.ui.user32.SetWindowPos.call_args.args[-1], 0x0095)

    def test_read_drops_low_confidence(self):
        self.ui._capture = lambda hwnd: None
        self.ui._ocr = lambda image: ([(None, "kept", 0.80), (None, "dropped", 0.79)], None)
        with mock.patch.dict(sys.modules, {"rapidocr_onnxruntime": mock.Mock()}):
            self.assertEqual(self.ui.read(7), ["kept"])


@unittest.skipUnless(sys.platform == "win32", "Windows only")
class MainTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name
        patcher = mock.patch("tempfile.gettempdir", return_value=self.folder)
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_main(self, argv, ui=None, error=None):
        out = io.StringIO()
        with mock.patch.object(osrecovery, "WindowsUi", return_value=ui, side_effect=error), \
                contextlib.redirect_stdout(out):
            code = main(argv)
        return code, json.loads(out.getvalue())

    def test_evidence_is_redacted_unless_asked(self):
        code, result = self.run_main(["inspect"], Fake([MAIN, DIALOG]))
        self.assertEqual((code, "evidence" in result), (0, False))
        self.assertEqual(self.run_main(["inspect", "--evidence"], Fake([MAIN, DIALOG]))[1]["evidence"], PROMPT)
        unknown = Fake([MAIN, DIALOG], {2: ["secret text"]})
        self.assertNotIn("secret", json.dumps(self.run_main(["keep-open", "--module", "Demo_UI"], unknown)[1]))

    def test_exit_codes(self):
        self.assertEqual(self.run_main(["inspect"], Fake([MAIN]))[0], 0)
        self.assertEqual(self.run_main(["inspect"], Fake([]))[0], 1)
        self.assertEqual(self.run_main(["keep-open", "--module", "Demo_SL"], Fake([MAIN, DIALOG]))[0], 1)

    def test_publish_and_select_tab_print_json(self):
        for argv in (["publish", "--module", "Demo_UI", "--uploader", "dev.one"], ["select-tab", "--module", "Demo_UI"]):
            self.assertIn("status", self.run_main(argv, Studio())[1])

    def test_error_is_json(self):
        code, result = self.run_main(["keep-open", "--module", "Demo_UI"], error=OSError("boom"))
        self.assertEqual((code, result["status"], result["acted"]), (1, "SESSION_UNAVAILABLE", False))
        self.assertIn("boom", result["reason"])

    def test_held_lock(self):
        import msvcrt

        with open(Path(self.folder) / "osrecovery.lock", "a+b") as lock:
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            try:
                code, result = self.run_main(["inspect"], Fake([MAIN]))
            finally:
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
        self.assertEqual(code, 1)
        self.assertIn("lock", result["reason"])


def hook(response, name="Demo_UI", event="PostToolUse"):
    return publish_hook.handle({"tool_name": "mcp__servicestudio__omlPublish", "hook_event_name": event,
                                "tool_input": {"input": {"eSpaceName": name}}, "tool_response": response})


FAILED = [{"type": "text", "text": json.dumps({"published": False, "status": "error"})}]


class Studio(Fake):
    """A Studio window with two tabs, minimized or not; `key` records F5."""

    def __init__(self, minimized=False, dialog=False):
        main_window = Window(1, 9, 0, "Service Studio", 160, 28, True) if minimized else MAIN
        super().__init__([main_window, DIALOG] if dialog else [main_window])
        self.clicks, self.keys = [], []

    def main_window(self):
        return 1

    def main_text(self, hwnd):
        return 1100, [(900, 30, "* Demo_UI (test app) X"), (600, 30, "Other_CW (test app)")]

    def click(self, hwnd, x, y):
        self.clicks.append((x, y))

    def key(self, hwnd, code):
        self.keys.append(code)


class Mcp:
    def __init__(self, front="Demo_UI", errors=0):
        self.front, self.count = front, errors

    def front_module(self):
        return self.front

    def errors(self, module):
        return self.count


def versions(ui, environment="dev.example.test", publishes=True):
    """The module reader: a new published row appears once F5 was sent."""
    def run(command, **_):
        rows = [OLD]
        if publishes and ui.keys:
            rows = [row(8, date=(datetime.now(UTC) + timedelta(seconds=1)).isoformat()), OLD]
        text = json.dumps(listing(rows[0]["version"], *rows, environment=environment))
        return subprocess.CompletedProcess(command, 0, stdout=text, stderr="")
    return run


class PublishTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        for patcher in (mock.patch("tempfile.gettempdir", return_value=folder.name),
                        mock.patch.dict("os.environ", {publish.ENVIRONMENTS: "dev.example.test"})):
            patcher.start()
            self.addCleanup(patcher.stop)

    def run_publish(self, ui, apply=True, studio=None, **reader):
        with mock.patch("subprocess.run", versions(ui, **reader)):
            return publish.publish(ui, "Demo_UI", apply, studio or Mcp(), "reader", "dev.one", sleep=lambda _: None,
                                   now=itertools.count(time.time(), 5).__next__)

    def test_refused_without_a_recorded_failure(self):
        ui = Studio()
        self.assertEqual(self.run_publish(ui)["status"], "REFUSED")
        self.assertEqual(ui.keys, [])

    def test_publishes_once_per_failure_minimized_or_not(self):
        for minimized in (False, True):
            self.assertEqual(hook(FAILED), "returned")
            ui = Studio(minimized)
            self.assertEqual(self.run_publish(ui, apply=False)["status"], "READY")
            self.assertEqual(ui.keys, [])
            result = self.run_publish(ui)
            self.assertEqual((result["status"], result["publishedVersion"]), ("PUBLISHED", 8))
            self.assertEqual((ui.keys, ui.clicks), ([0x74], []))
            self.assertEqual(self.run_publish(Studio())["status"], "REFUSED")

    def test_blocked_counts_and_success_clears(self):
        self.assertEqual(hook({"published": False, "status": "blocked"}), "returned")
        self.assertEqual(hook({"published": True, "status": "success"}), "cleared")
        self.assertEqual(self.run_publish(Studio())["status"], "REFUSED")

    def test_tab_id_is_not_recorded(self):
        self.assertEqual(hook(FAILED, name="Window 1+0/abc"), "")

    def test_preflight_refusals_send_no_key(self):
        cases = (
            (Studio(), {"studio": Mcp(front="Other_CW")}), (Studio(), {"studio": Mcp(front=None)}),
            (Studio(), {"studio": Mcp(errors=1)}), (Studio(dialog=True), {}),
            (Studio(), {"environment": "prod.example.test"}),
        )
        for ui, extra in cases:
            hook(FAILED)
            self.assertNotIn(self.run_publish(ui, **extra)["status"], ("PUBLISHED", "NOT_CONFIRMED", "READY"))
            self.assertEqual(ui.keys, [])

    def test_no_answer_needs_the_version_check(self):
        self.assertEqual(hook(None, event="PostToolUseFailure"), "no_answer")
        ui = Studio()
        self.assertIn("no answer", self.run_publish(ui)["reason"])
        self.assertEqual(ui.keys, [])

    def test_no_new_version_is_not_confirmed(self):
        hook(FAILED)
        result = self.run_publish(Studio(), publishes=False)
        self.assertEqual((result["status"], result["acted"]), ("NOT_CONFIRMED", True))

    def test_select_tab(self):
        ui = Studio()
        self.assertEqual(publish.select_tab(ui, "Demo_UI", apply=False)["status"], "TAB_FOUND")
        with mock.patch("time.sleep"):
            self.assertEqual(publish.select_tab(ui, "Demo_UI", apply=True)["status"], "TAB_SELECTED")
        self.assertEqual(ui.clicks, [(900, 30)])
        with mock.patch("time.sleep"):
            self.assertEqual(publish.select_tab(Studio(minimized=True), "Demo_UI", apply=True)["status"], "TAB_SELECTED")


CONNECT = ["Allow Al agent to connect?", 'The Al agent "server bot" is trying to connect to Service Studio.',
          "Allow", "Deny"]
SERVER = {"ApproveAccount": "graph.reader", "ApproveEnvironment": "dev.example.test", "Reader": "reader"}


class Prompt(Fake):
    def __init__(self, lines=CONNECT, closes=True):
        super().__init__([MAIN, DIALOG])
        self.lines, self.closes, self.clicks = lines, closes, []

    def drawn(self, hwnd):
        return contextlib.nullcontext()

    def main_text(self, hwnd, scale=1):
        return 300, [(100, 20 * i, line) for i, line in enumerate(self.lines)]

    def click(self, hwnd, x, y):
        self.clicks.append((hwnd, x, y))
        if self.closes:
            self._windows = [MAIN]

    def windows(self):
        return self._windows if hasattr(self, "_windows") else [MAIN, DIALOG]


class ApproveTest(unittest.TestCase):
    def run_approve(self, ui, client="server bot", apply=True, user="graph.reader", config=SERVER):
        status = json.dumps({"user": user, "environment": "dev.example.test"})
        with mock.patch("subprocess.run", return_value=subprocess.CompletedProcess([], 0, stdout=status, stderr="")), \
                mock.patch("time.sleep"):
            return approve.approve(ui, client, apply, config, timeout=1)

    def test_allows_only_on_the_declared_read_only_account(self):
        ui = Prompt()
        self.assertEqual(self.run_approve(ui, apply=False)["status"], "READY")
        self.assertEqual(ui.clicks, [])
        self.assertEqual(self.run_approve(ui)["status"], "APPROVED")
        self.assertEqual(ui.clicks, [(DIALOG.hwnd, 100, 40)])

    def test_refusals_click_nothing(self):
        cases = ({"config": {}}, {"user": "dev.one"}, {"client": "other bot"}, {"client": "server"})
        for extra in cases:
            ui = Prompt()
            self.assertNotIn(self.run_approve(ui, **extra)["status"], ("READY", "APPROVED"))
            self.assertEqual(ui.clicks, [])
        ui = Prompt(["Save the changes?", "Allow", "Deny"])
        self.assertEqual(self.run_approve(ui)["status"], "AMBIGUOUS_TARGET")
        self.assertEqual(ui.clicks, [])

    def test_prompt_that_stays_is_not_confirmed(self):
        self.assertEqual(self.run_approve(Prompt(closes=False))["status"], "NOT_CONFIRMED")


class Asking(Prompt):
    """The prompt appears only once a token is requested."""

    def __init__(self):
        super().__init__()
        self._windows, self.requested = [MAIN], []

    def request_token(self, client):
        self.requested.append(client)
        self._windows = [MAIN, DIALOG]
        while not self.clicks:
            pass
        return "secret-token"


class ConnectTest(unittest.TestCase):
    def run_connect(self, ui, path, config=SERVER, apply=True):
        status = json.dumps({"user": "graph.reader", "environment": "dev.example.test"})
        with mock.patch("subprocess.run", return_value=subprocess.CompletedProcess([], 0, stdout=status, stderr="")):
            return approve.connect(ui, ui, "server bot", path, apply, config, wait=5)

    def test_saves_the_token_without_showing_it(self):
        with tempfile.TemporaryDirectory() as folder:
            path, ui = str(Path(folder) / "token.txt"), Asking()
            result = self.run_connect(ui, path)
            self.assertEqual((result["status"], Path(path).read_text()), ("APPROVED", "secret-token"))
            self.assertNotIn("secret-token", json.dumps(result))

    def test_mcp_server_off_is_said_plainly(self):
        class Off(Asking):
            def request_token(self, client):
                raise OSError("refused")

        with mock.patch("time.sleep"):
            result = self.run_connect(Off(), "unused")
        self.assertIn("MCP server", result["reason"])

    def test_token_allowed_without_a_click_is_kept(self):
        class Already(Asking):
            def request_token(self, client):
                return "secret-token"

        with tempfile.TemporaryDirectory() as folder, mock.patch("time.sleep"):
            path, ui = str(Path(folder) / "token.txt"), Already()
            result = self.run_connect(ui, path)
            self.assertEqual((result["status"], result["clicked"], ui.clicks), ("APPROVED", False, []))
            self.assertEqual(Path(path).read_text(), "secret-token")

    def test_nothing_is_requested_off_the_server_or_on_a_dry_run(self):
        for extra in ({"config": {}}, {"apply": False}):
            ui = Asking()
            self.assertFalse(self.run_connect(ui, "unused", **extra)["acted"])
            self.assertEqual((ui.requested, ui.clicks), ([], []))


class ConsentTest(unittest.TestCase):
    def test_expired_consent_refuses(self):
        for when in ("2000-01-01T00:00:00+00:00", "soon"):
            self.assertIn("expired", approve.declared({**SERVER, "Expires": when}))
        self.assertFalse(approve.expired(SERVER))

    def test_enable_needs_a_real_uac_prompt(self):
        with mock.patch.object(consent, "relaunch") as relaunch:
            for asks, admin in ((False, False), (True, True)):
                with mock.patch.object(consent, "uac_asks", return_value=asks), \
                        mock.patch.object(consent, "elevated", return_value=admin):
                    self.assertEqual(consent.enable(__file__)["status"], "REFUSED")
            relaunch.assert_not_called()

    def test_only_i_approve_saves(self):
        registry = mock.MagicMock()
        for answer, saved in (("Cancel", 0), ("", 0), ("I approve", 4)):
            registry.reset_mock()
            with mock.patch.dict(sys.modules, {"winreg": registry}), \
                    mock.patch.object(approve, "signed_in", return_value=("dev.one", "dev.example.test")), \
                    mock.patch.object(consent, "window", return_value=answer):
                consent.grant("reader")
            self.assertEqual(registry.SetValueEx.call_count, saved)


class McpTest(unittest.TestCase):
    def test_reads_only_and_never_shows_the_token(self):
        sent = []

        def opener(request, timeout):
            body = json.loads(request.data)
            sent.append(body)
            text = json.dumps({"modules": [{"name": "Demo_UI", "isSelected": True}]})
            reply = mock.MagicMock()
            reply.headers = {"Mcp-Session-Id": "s1"}
            reply.read.return_value = f"data: {json.dumps({'result': {'content': [{'text': text}]}})}".encode()
            reply.__enter__.return_value = reply
            return reply

        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "token.txt"
            path.write_text("abc")
            studio = mcp.Studio(str(path), opener=opener)
        self.assertEqual(studio.front_module(), "Demo_UI")
        self.assertEqual(sent[-1]["params"]["arguments"], {"sessionToken": "abc"})
        with self.assertRaises(ValueError):
            studio.call("omlPublish", {})
        with self.assertRaises(ValueError):
            mcp.Studio(str(Path("missing") / "token.txt"))


BEFORE, AT, AFTER = "2030-01-01T09:00:00Z", datetime(2030, 1, 1, 10, tzinfo=UTC), "2030-01-01T11:00:00Z"


def row(version, by="dev.one", date=AFTER):
    return {"version": version, "uploadedBy": by, "uploadedDate": date}


def listing(published, *rows, environment="dev.example.test"):
    return {"environment": environment, "publishedVersion": published, "versions": list(rows)}


OLD = row(7, date=BEFORE)


class Reader:
    def __init__(self, output, code=0):
        self.output, self.code, self.commands = output, code, []

    def __call__(self, command, **_):
        self.commands.append(command)
        text = self.output if isinstance(self.output, str) else json.dumps(self.output)
        return subprocess.CompletedProcess(command, self.code, stdout=text, stderr="")


class ReconcileTest(unittest.TestCase):
    def setUp(self):
        self.snapshot = reconcile.snapshot("reader", "Demo_UI", Reader(listing(7, OLD)), now=lambda: AT)

    def check(self, output, code=0):
        reader = Reader(output, code)
        result = reconcile.check("reader", self.snapshot, "dev.one", reader, now=lambda: AT + timedelta(minutes=5))
        self.assertEqual(reader.commands, [["reader", "studio", "versions", "Demo_UI", "--limit", "5", "--refresh"]])
        return result

    def test_snapshot(self):
        self.assertEqual((self.snapshot["status"], self.snapshot["publishedVersion"], self.snapshot["topVersion"]),
                         ("SNAPSHOT", 7, 7))

    def test_published(self):
        result = self.check(listing(8, row(8), OLD))
        self.assertEqual((result["status"], result["publishedVersion"], result["uploadedDate"], result["snapshotTime"]),
                         ("PUBLISHED", 8, AFTER, AT.isoformat()))

    def test_old_or_future_snapshot_is_unknown(self):
        for age in (timedelta(minutes=61), timedelta(minutes=-1)):
            result = reconcile.check("reader", self.snapshot, "dev.one", Reader(listing(8, row(8), OLD)),
                                     now=lambda age=age: AT + age)
            self.assertEqual(result["status"], "UNKNOWN")
            self.assertIn("too old", result["reason"])

    def test_never_published_module(self):
        before = reconcile.snapshot("reader", "Demo_UI", Reader(listing(None, OLD)), now=lambda: AT)
        self.assertEqual((before["status"], before["publishedVersion"]), ("SNAPSHOT", None))
        self.assertIn("not published", self.check(listing(None, row(8), OLD))["reason"])

    def test_everything_else_is_unknown(self):
        cases = {
            "no new row": listing(7, OLD),
            "not published": listing(7, row(8), OLD),
            "uploaded by": listing(8, row(8, by="dev.two"), OLD),
            "several": listing(9, row(9), row(8), OLD),
            "environment changed": listing(8, row(8), OLD, environment="other.example.test"),
            "not after": listing(8, row(8, date=BEFORE), OLD),
            "time zone": listing(8, row(8, date="2030-01-01T11:00:00"), OLD),
            "unexpected": {"environment": "dev.example.test"},
            "not JSON": "<html>",
        }
        for reason, output in cases.items():
            with self.subTest(reason):
                result = self.check(output)
                self.assertEqual(result["status"], "UNKNOWN")
                self.assertIn(reason, result["reason"])

    def test_reader_failure(self):
        result = self.check({"error": "no such module"}, code=2)
        self.assertEqual(result["status"], "UNKNOWN")
        self.assertIn("exit 2", result["reason"])

    def test_reader_timeout_or_missing(self):
        for error in (subprocess.TimeoutExpired("reader", 1), FileNotFoundError("reader")):
            result = reconcile.check("reader", self.snapshot, "dev.one", mock.Mock(side_effect=error))
            self.assertEqual(result["status"], "UNKNOWN")

    def test_cli_round_trip_and_no_overwrite(self):
        with tempfile.TemporaryDirectory() as folder:
            out = str(Path(folder) / "before.json")
            argv = ["publish-snapshot", "--module", "Demo_UI", "--out", out, "--reader", "reader"]
            with mock.patch("subprocess.run", Reader(listing(7, OLD))), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(main(argv), 0)
                self.assertEqual(main(argv), 1)
            check = ["publish-check", "--snapshot", out, "--uploader", "dev.one"]
            text = io.StringIO()
            with mock.patch.dict("os.environ", {reconcile.READER_ENV: "reader"}), \
                    mock.patch("subprocess.run", Reader(listing(7, OLD))), contextlib.redirect_stdout(text):
                self.assertEqual(main(check), 1)
            self.assertEqual(json.loads(text.getvalue())["status"], "UNKNOWN")

    def test_no_reader_or_bad_snapshot(self):
        for argv in (["publish-snapshot", "--module", "Demo_UI", "--out", "unused.json"],
                     ["publish-check", "--snapshot", "missing.json", "--uploader", "dev.one", "--reader", "reader"]):
            text = io.StringIO()
            with mock.patch.dict("os.environ", clear=True), contextlib.redirect_stdout(text):
                self.assertEqual(main(argv), 1)
            self.assertEqual(json.loads(text.getvalue())["status"], "UNKNOWN")


if __name__ == "__main__":
    unittest.main()
