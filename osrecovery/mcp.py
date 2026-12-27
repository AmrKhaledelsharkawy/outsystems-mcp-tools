"""The calls OSRecovery makes to the official servicestudio MCP: two reads, and the token request of `connect`.

Never prints a token.
"""

import json
import os
import urllib.request
from pathlib import Path

URL = "OSRECOVERY_MCP_URL"
TOKEN_FILE = "OSRECOVERY_TOKEN_FILE"
DEFAULT_URL = "http://127.0.0.1:41820/mcp"
READS = ("listOpenModules", "getValidationMessages")


def token_path(given: str | None) -> Path | None:
    """--token-file, else OSRECOVERY_TOKEN_FILE, else the nearest token.txt from the working folder up."""
    if given := given or os.environ.get(TOKEN_FILE):
        return Path(given)
    here = Path.cwd()
    return next((f / "token.txt" for f in (here, *here.parents) if (f / "token.txt").is_file()), None)


def parse(body: str) -> dict:
    """A JSON-RPC reply, plain or as server-sent events."""
    for line in body.splitlines():
        if line.startswith("data:"):
            return json.loads(line[5:])
    return json.loads(body)


def local_url(url: str | None) -> str:
    url = url or os.environ.get(URL) or DEFAULT_URL
    if not url.startswith("http://127.0.0.1:"):
        raise ValueError("The MCP address must be local.")
    return url


class Studio:
    def __init__(self, token_file: str | None, url: str | None = None, opener=urllib.request.urlopen):
        path = token_path(token_file)
        if not path or not path.is_file():
            raise ValueError("No approved session token file: pass --token-file.")
        self.token = path.read_text(encoding="utf-8").strip()
        self.url, self.opener, self.session = local_url(url), opener, None

    @classmethod
    def unapproved(cls, url: str | None = None, opener=urllib.request.urlopen) -> "Studio":
        """A connection that has no token yet: only `request_token` works on it."""
        studio = cls.__new__(cls)
        studio.token, studio.url, studio.opener, studio.session = "", local_url(url), opener, None
        return studio

    def _post(self, message: dict, timeout: float = 60) -> str:
        headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
        if self.session:
            headers["Mcp-Session-Id"] = self.session
        request = urllib.request.Request(self.url, json.dumps({"jsonrpc": "2.0", **message}).encode(), headers)
        with self.opener(request, timeout=timeout) as reply:
            self.session = reply.headers.get("Mcp-Session-Id") or self.session
            return reply.read().decode("utf-8")

    def _tool(self, tool: str, arguments: dict, timeout: float = 60) -> str:
        if self.session is None:
            self._post({"id": 1, "method": "initialize", "params": {
                "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "osrecovery", "version": "1"}}})
            self._post({"method": "notifications/initialized"})
        reply = parse(self._post({"id": 2, "method": "tools/call",
                                  "params": {"name": tool, "arguments": arguments}}, timeout))
        result = reply.get("result") or {}
        if "error" in reply or result.get("isError"):
            raise ValueError(f"'{tool}' was refused: is the token still approved?")
        return result["content"][0]["text"]

    def call(self, tool: str, arguments: dict) -> dict:
        if tool not in READS:
            raise ValueError(f"'{tool}' is not one of the read-only calls.")
        return json.loads(self._tool(tool, {**arguments, "sessionToken": self.token}))

    def request_token(self, client: str, timeout: float = 120) -> str:
        """Waits until Studio's prompt is answered."""
        text = self._tool("createSessionToken", {"clientName": client}, timeout).strip()
        try:
            found = json.loads(text)
        except ValueError:
            return text
        if isinstance(found, dict):
            found = found.get("sessionToken") or found.get("token")
        if not isinstance(found, str) or not found:
            raise ValueError("No token in the answer.")
        return found

    def front_module(self) -> str | None:
        """The one selected module, or None when none or several are."""
        selected = [m["name"] for m in self.call("listOpenModules", {})["modules"] if m.get("isSelected")]
        return selected[0] if len(selected) == 1 else None

    def errors(self, module: str) -> int:
        reply = self.call("getValidationMessages", {"input": {"eSpaceName": module, "filter": ["error"]}})
        return len(reply["validationMessages"])
