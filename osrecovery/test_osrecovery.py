"""Synthetic tests over a fake UI: no Service Studio, no OCR. Run: python -m unittest -v"""

import unittest

from osrecovery import Window, classify, inspect, keep_open

PROMPT = ["Service Studio", "Do you want to save the changes to the 'Demo_UI' module before", "closing it?",
          "Save", "Don't Save", "Keep Open"]
MAIN = Window(1, 9, 0, "Service Studio", 1900, 1100, False)
DIALOG = Window(2, 9, 1, "Service Studio", 792, 194, False)


class Fake:
    def __init__(self, windows, texts=None, closes=True):
        self.shown, self.texts, self.closes, self.closed = list(windows), texts or {2: PROMPT}, closes, []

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
        self.assertEqual(inspect(Fake([hidden]))["status"], "SESSION_UNAVAILABLE")

    def test_two_dialogs(self):
        other = Window(3, 9, 1, "Service Studio", 800, 600, False)
        self.assertEqual(inspect(Fake([MAIN, DIALOG, other]))["status"], "AMBIGUOUS_TARGET")

    def test_unknown_dialog_has_no_actions(self):
        state = inspect(Fake([MAIN, DIALOG], {2: ["Publish this module?", "Keep Open"]}))
        self.assertEqual((state["status"], state["allowedActions"]), ("UNKNOWN_DIALOG", []))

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
        self.assertEqual(result["status"], "UNKNOWN_DIALOG")


if __name__ == "__main__":
    unittest.main()
