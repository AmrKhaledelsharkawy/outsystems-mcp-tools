# osopener

> [!IMPORTANT]
> **Retired · December 2026.** Use the official OutSystems Service Studio MCP for new installations. OS Opener was built to bridge the gap before native module opening and closing were available. Service Studio 11.55.99 introduced those capabilities, and 11.55.102 (MCP contract 5) adds further native module and dependency tools. The legacy code is retained; new feature development is no longer planned.
>
> See the [official MCP skill v2.0.1](https://github.com/OutSystems/outsystems11-mcp/releases/tag/v2.0.1) and [module discovery reference](https://github.com/OutSystems/outsystems11-mcp/blob/v2.0.1/servicestudio-mcp-oml/reference/module-discovery.md).

## Migration to the official MCP

| Legacy workflow | Recommended replacement |
|---|---|
| Find and list modules | Native `searchApps` and `listOpenModules` |
| Open a module | Native `openModule` |
| Close a module | Native `closeModule` |
| Add or refresh dependencies | Native `searchDependencyElements`, `addDependency`, `refreshReferences` where supported |
| Bring Studio to the foreground | Use the operating system manually if necessary |

Use the official tool schemas and the session's reported contract; these are not drop-in replacements for every OS Opener argument or UI behavior. Finish pending reads before closing a module and respect unsaved-change prompts. Verify your workflow before removing the legacy MCP entry from your client configuration.

OSGraph no longer depends on OS Opener: it builds from local `.oml` files. [Token Manager](../../outsystems-token-manager/) remains available independently.

## Legacy reference

The rest of this document describes the preserved Windows UI Automation server and its historical behavior. It is for existing installations, not the recommended setup for new users.

> **Windows only.** osopener drives Win32 UI Automation. It refuses to start on any
> other platform.

> **osopener is standalone.** It needs nothing from [osgraph](../../osgraph/), and osgraph no
> longer needs it (osgraph builds from `.oml` files, [ADR-0018](../../osgraph/docs/adr/0018-graphs-are-built-from-module-files.md)).
> osopener does require [outsystems-token-manager](../../outsystems-token-manager/) for its session
> token (see [Configuration](#configuration)).

---

## Tools

| Tool | Input | Does |
|---|---|---|
| `listOpenModules` | — | Lists every open module, plus a `tabs[]` row per module giving its **application** name, which Studio window holds its tab, and `modified: true` when the tab carries Studio's `* ` unsaved-changes marker |
| `openModule` | `name`, `focusPolicy?`, `source?`, `cancelSavePrompt?` | Opens a module by exact name; returns once `listApps` confirms it. Optional Cancel-only save-dialog recovery (off by default) |
| `closeModule` | `name` | Closes a module's tab |
| `focusStudio` | — | Brings Service Studio to the front. Opens nothing |
| `locateStudioText` | `queries[]`, `surface?` (`main` or `dialog`) | Captures a Studio window locally and returns OCR matches with confidence and pixel coordinates; fails on missing or ambiguous text |
| `copyStudioElement` | `sourceModule`, `targetModule`, `kind`, `name`, `sourceFlow?`, `targetFlow?` | Copies a whole UI flow or one web block through Studio and checks that it appeared in the target module |
| `setBlockDependency` | `targetModule`, `producerModule`, `blockName`, `present` | Ticks or unticks one public web block in Manage Dependencies, applies the change, and checks the target module |

`locateStudioText` keeps screenshots on this PC and deletes its temporary capture after OCR. It needs Python 3 and `rapidocr_onnxruntime` (`python -m pip install rapidocr_onnxruntime`). Set `OSOPENER_PYTHON` if `python` is not on PATH. This is a read-only building block for dependency and copy/paste automation; it does not click or edit elements.

The two edit tools use the same local OCR and require the Service Studio MCP token that osopener already uses. They find the Studio window containing each named module, briefly take focus for Ctrl+C, Ctrl+V or Ctrl+Q, restore the pointer and prior foreground, and verify the outcome with MCP reads. They leave changes **unpublished**. `copyStudioElement` accepts `kind: "flow"` with a flow `name`, or `kind: "block"` with both `sourceFlow` and `targetFlow`. `setBlockDependency` handles **web blocks only**; actions, structures and other dependency kinds are not supported. If text is hidden or ambiguous, the tools stop before editing. The UI path was tested on Service Studio 11.55.98.65437 with scratch modules.

`name` is an **exact, case-sensitive** match on the `name` field that `listApps`
returns — *not* the application name shown in brackets on the tab.

### Working alongside you (background mode)

`openModule` and `closeModule` do not move your cursor or take your keyboard, so you can
keep working (on another monitor, or in another app) while they run. Clicks are UI
Automation patterns or click messages posted to Studio's window, never real mouse input.
Neither tool brings Studio to the front; only `focusStudio` does.

The exception is typing. A module that is **not** in Studio's recent list must be typed into
the *Open from Environment* dialog. That dialog is an embedded Chromium page, which ignores
keystrokes unless it really has focus. For that one step:

| `focusPolicy` | Behaviour |
|---|---|
| `brief` (default) | The dialog takes the foreground for about a second (name + Enter), then your window gets it back. If Studio grabs the foreground again while the module loads, osopener returns it once more at the end, but only from a Studio window, never from another app you switched to |
| `never` | Fails with `FOREGROUND_REQUIRED` and closes the dialog. Open that module once by hand; it then sits in the recent list, which opens fully in the background |

`source` picks the path for a module that is not open yet. `recent` (default) clicks its
recent-list entry when there is one, else uses *Open from Environment*. `environment` never
looks at the recent list and always types the name into *Open from Environment* (so it needs
`focusPolicy: brief`). Use it when you need the module's real server version: `listApps`
reports that only for an environment open; a recent-list open reports version `"0"`.

Avoid typing *into Service Studio* while a `brief` open runs: during that second your
keystrokes and osopener's go to the same dialog.

### Typical timings

| Situation | Cost |
|---|---|
| Already open | ~25 ms — doesn't touch the UI at all |
| In Studio's recent list | ~7 s |
| Cold, from the environment | ~15–20 s |

---

## Safety rules it will not break

`closeModule` is deliberately conservative — it is the one operation that can lose
work, so the guard lives in the code and cannot be configured away:

- it **never** closes Service Studio itself;
- it **never** closes a module with unsaved changes: Studio labels such a tab
  `* <Module> (<Application>)`, and a tab carrying that leading `* ` is refused with
  `UNSAVED_CHANGES_DIALOG` before anything is clicked (the module is left open);
- it **never** answers a save prompt — it cancels it through UI Automation (its Cancel
  button, else the window's own close), leaves the module open, and fails with
  `UNSAVED_CHANGES_DIALOG`.

---

## Install

Requires **Node.js 20+**, Windows, and a running Service Studio 11 with its MCP server
enabled.

```bash
git clone https://github.com/AmrKhaledelsharkawy/outsystems-mcp-tools.git
cd outsystems-mcp-tools/osopener
npm install
npm run build
```

That produces `dist/cli.js`, the server entry point.

---

## Run

osopener is a **stdio** MCP server — your MCP client launches it; you don't start it
yourself. Register it in `.mcp.json` (project scope) or in your user-scope MCP config:

```json
{
  "mcpServers": {
    "osopener": {
      "type": "stdio",
      "command": "node",
      "args": ["C:/path/to/outsystems-mcp-tools/osopener/dist/cli.js"],
      "env": {
        "OSGRAPH_SERVICESTUDIO_URL": "http://127.0.0.1:41820/mcp"
      }
    }
  }
}
```

Use the port Service Studio actually shows for its MCP server — `41820` is only the
common default.

To check it starts and see how it resolved its configuration:

```bash
OSGRAPH_SERVICESTUDIO_URL=http://127.0.0.1:41820/mcp node dist/cli.js
```

It prints its token resolution to stderr, then waits for MCP traffic on stdin.
`Ctrl+C` to stop.

---

## Configuration

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `OSGRAPH_SERVICESTUDIO_URL` | **yes** | — | The `servicestudio` MCP endpoint. No default: osopener will not guess a port |
| `OSGRAPH_SERVICESTUDIO_TOKEN_FILE` | no | — | Explicit path to the session-token file |
| `OSOPENER_TOKEN_SEARCH_DIR` | no | cwd | Where the upward search for `token.txt` starts |
| `OSOPENER_TOKEN_SEARCH` | no | `on` | `off`/`0`/`false`/`no`/`none` disables the upward search |
| `OSOPENER_TOKEN_FILE_NAME` | no | `token.txt` | Token file name to look for |
| `OSOPENER_STUDIO_EXE` | no | auto-detect | Path to `ServiceStudio.exe` |
| `OSOPENER_DATA_DIR` | no | package root | Where it writes its own data |
| `OSOPENER_POWERSHELL` | no | `powershell.exe` | PowerShell used to drive UI Automation |

### How the session token is found

osopener **only ever reads** the token — it never calls `createSessionToken`, because
approving a session is a human act.

1. `OSGRAPH_SERVICESTUDIO_TOKEN_FILE`, if set.
2. Otherwise it searches **upward from its working directory** for `token.txt`, so it
   picks up the token of whichever project you have open rather than a hardcoded one.
3. Neither found → it still starts, and `focusStudio` still works; the
   `listApps`-backed tools fail until a token exists.

Its first stderr line names the file it read. A `TOKEN_EXPIRED` means *that
workspace's* token needs re-approving.

Because osopener cannot create a token, **[outsystems-token-manager](../../outsystems-token-manager/INSTALL.md)
is a hard requirement** for every `listApps`-backed tool (`listOpenModules`,
`openModule`, `closeModule`). Without it nothing writes `token.txt` and only
`focusStudio` works.

---

## Errors

| Code | Meaning |
|---|---|
| `CONFIG_MISSING` | `OSGRAPH_SERVICESTUDIO_URL` is unset |
| `PLATFORM_UNSUPPORTED` | Not running on Windows |
| `STUDIO_NOT_FOUND` | No Service Studio process found |
| `MODULE_NOT_FOUND` | No module by that exact name is available to open |
| `MODULES_NOT_OPEN` | The named module is not among the open ones |
| `OPEN_TIMEOUT` | The open was driven but `listApps` never confirmed it |
| `UNSAVED_CHANGES_DIALOG` | Close refused: the module has unsaved changes |
| `UIA_ELEMENT_NOT_FOUND` | The expected Studio UI element wasn't there (version drift) |
| `SERVICESTUDIO_UNREACHABLE` | The endpoint didn't answer — check Studio and the port |
| `TOKEN_EXPIRED` | The session token was rejected; re-approve it |
| `HELPER_FAILED` | The PowerShell UI-Automation helper failed |

---

## Operating notes

Facts verified against Service Studio **11.55.94**, which are easy to get wrong:

- **Any open module is readable by name.** You never need to focus or switch tabs to
  *read* a module — only to open it. A background tab reads exactly as well as the
  front one.
- **Never close a module while reads are still pending.** The `servicestudio` server
  admits about 4 concurrent reads; `openModule` during reads is harmless, and closing
  a module nobody is reading is harmless. The one combination that fails is
  `closeModule` landing on a module whose reads are still *queued* — those fail with
  `Could not find file '…-in.oml'`. A read that already exported survives its tab
  closing; one still waiting does not. Let reads finish first.
- **Service Studio degrades past roughly 30 open modules** — it spreads them across
  several top-level windows and its "open from environment" module list grows from
  about 5 s to over 45 s. Close what you no longer need instead of accumulating tabs.

---

## Development

```bash
npm run build   # tsc
npm test        # build + vitest
npm run lint    # eslint
```

The published repository ships `src/` only; the test suite, UI-Automation dumps and
Studio screenshots are kept out because they carry real module and application names
from the environment this was developed against.

Because osopener drives a live GUI, its behaviour is version-sensitive. Treat any
change to selectors or timings as needing a check against a real Service Studio.

---

## License

MIT — see the [LICENSE](../../LICENSE) at the repository root.

## Studio UI lock (2026-11-26)

Every Claude session runs its own osopener process, but they all drive the one Service Studio UI. All tools except
`listOpenModules` now run under a machine-wide lock file (`src/lock.ts`):

- File: `%LOCALAPPDATA%\osopener\studio-ui.lock` (override `OSOPENER_LOCK_FILE`), JSON `{pid, nonce, tool, target, cwd, since}`.
- A second caller waits (poll 500 ms) up to `OSOPENER_LOCK_WAIT_MS` (default 5 min), then gets `STUDIO_BUSY` with the holder.
- Stale locks are taken over: holder pid dead, or older than `OSOPENER_LOCK_STALE_MS` (default 15 min).
- Released in `finally`, only by its owner (nonce match).
- Running osopener processes keep the old code until restarted (kill the `node …osopener/dist/cli.js` processes; clients reconnect).
