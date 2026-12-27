"""Claude Code hook for `omlPublish`: record a failed MCP publish, the only thing that unlocks `publish`.

Register for PostToolUse and PostToolUseFailure, matcher `mcp__servicestudio__omlPublish` (see README.md).
Only the module name, the time, the kind and the status are stored.
"""

import json
import re
import sys
import tempfile
import time
from pathlib import Path


def fold(name: str) -> str:
    """Module names as OCR can be trusted to read them: case, spaces and I / l / 1 are ambiguous."""
    return re.sub(r"\s", "", name).lower().replace("i", "l").replace("1", "l")


def record_path(module: str) -> Path:
    return Path(tempfile.gettempdir()) / "osrecovery" / f"failed-publish-{re.sub(r'[^a-z0-9_]', '', fold(module))}.json"


def handle(event: dict) -> str:
    """Returns the recorded kind, 'cleared' after a success, or '' when the event is not a publish result."""
    if not str(event.get("tool_name", "")).endswith("omlPublish"):
        return ""
    given = event.get("tool_input") or {}
    module = (given.get("input") or {}).get("eSpaceName")
    if not module or "/" in module:  # a tab id does not name the module: call omlPublish with the module name
        return ""
    if event.get("hook_event_name") == "PostToolUseFailure":
        kind, status = "no_answer", ""
    else:
        # The response arrives as a string, content blocks or an object; the quotes may be escaped.
        text = json.dumps(event.get("tool_response")).replace("\\", "")
        published = re.search(r'"published"\s*:\s*(true|false)', text)
        if not published:
            return ""
        if published[1] == "true":
            record_path(module).unlink(missing_ok=True)
            return "cleared"
        found = re.search(r'"status"\s*:\s*"(\w+)"', text)
        kind, status = "returned", found[1] if found else ""
    path = record_path(module)
    path.parent.mkdir(exist_ok=True)
    path.write_text(json.dumps({"module": module, "time": time.time(), "kind": kind, "status": status}),
                    encoding="utf-8")
    return kind


if __name__ == "__main__":
    handle(json.load(sys.stdin))
