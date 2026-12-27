# OS Recovery

A small Windows-only companion for the official OutSystems Service Studio 11 MCP: it reads and closes known
dialogs, and publishes through the Studio window when the MCP publish has failed. A command-line tool, not an MCP
server.

## Setup

Windows, Python 3.12, then `pip install -r requirements.txt`. Guidance for agents: [AGENT.md](AGENT.md).

## Use

    python osrecovery.py inspect
    python osrecovery.py keep-open --module Demo_UI           # dry run
    python osrecovery.py keep-open --module Demo_UI --apply
    python osrecovery.py skip-dependencies [--apply]          # dependency warning shown on open
    python osrecovery.py select-tab --module Demo_UI --apply  # Studio shows a tab's dialog only when it is in front
    python osrecovery.py publish --module Demo_UI --uploader dev.one --apply   # only after a failed omlPublish
    python osrecovery.py publish-snapshot --module Demo_UI --out $env:TEMP\before.json
    python osrecovery.py publish-check --snapshot $env:TEMP\before.json --uploader dev.one

A snapshot names a real module and environment: keep it outside the repository (PowerShell paths above).

Every command that acts is a dry run without `--apply`.

**Nothing needs Studio in front; it works minimized.** A dialog that a minimized Studio hides is drawn off-screen to
be read, then hidden again; for `select-tab` the window is drawn off-screen and minimized again.

| Dialog | Command | Effect |
|---|---|---|
| "Do you want to save/upload the changes to the '<module>' module before closing it?" | `keep-open` | the module stays open and unsaved |
| "Incompatible or missing dependencies found" | `skip-dependencies` | cancels the warning; the module opens. Refresh the references with the official MCP |

Each closes the dialog with its own X. A dialog is recognised only when both its text and its window title match.

### Approve an agent on an unattended server

`approve --client "<name>" --apply` clicks **Allow** on Studio's "connect" prompt. An approved agent can read and
modify what Studio has open. It needs either the consent below, or a server set up by an administrator, whose Studio
account should be **read-only on the platform**.
An administrator declares it once; nothing on the command line can:

    reg add HKLM\SOFTWARE\OSRecovery /v ApproveAccount /d <read-only user>
    reg add HKLM\SOFTWARE\OSRecovery /v ApproveEnvironment /d <host>
    reg add HKLM\SOFTWARE\OSRecovery /v Reader /d <path of the module reader>

It refuses unless Studio is signed in as that account and environment, and the single dialog quotes that client
name (self-reported, so not proof of who asks). It cannot check the account's rights.

`connect --client "<name>" --token-file <path> --apply` does both steps under the same rules: it requests the token,
allows that request and saves the token to the file without printing it. Elsewhere it refuses before requesting.

### Consent on your own machine

    python osrecovery.py enable --reader <path>    # once; Windows admin prompt, then the consent window
    python osrecovery.py disable                   # remove it

`enable` (also raised by the first `connect --apply`) lets agents connect for the signed-in account and environment
for 30 days. The window says what that means: agents can connect without asking, read and change open modules, and
publish if Studio's MCP publish permission is on. It runs elevated, so non-elevated programs cannot click it, and it
refuses where UAC would not stop for a person. Each automatic approval shows a notice and is logged in
`%LOCALAPPDATA%\osrecovery\approvals.log`. Limit: the elevated window runs files that programs running as you can edit.

### Publish through Studio

`publish` posts F5 to Studio's main window and reads nothing from the screen. It acts only when **all** of these hold:

1. A failed `omlPublish` of this module was recorded by the hook below, less than 15 minutes ago. A `blocked` answer
   counts, including a missing publish permission: the recorded failure is the permission. One publish per failure.
2. `OSRECOVERY_ENVIRONMENTS` lists the environment the module reader reports. Set development hosts only.
3. One Studio window, no dialog, and the official MCP names this module as the selected tab, with no errors.
4. When `omlPublish` gave no answer: `--snapshot` shows that no version was uploaded.

It needs the module reader, your `--uploader` name in the version list, and a session token a person approved
(`--token-file`, `OSRECOVERY_TOKEN_FILE`, or the nearest `token.txt`; never printed). `PUBLISHED` means one new
published version by you appeared; `NOT_CONFIRMED` means check the version list and do not publish again.

The hook, for Claude Code (`settings.json`); call `omlPublish` with the module **name** as `eSpaceName`:

```json
"PostToolUse": [{"matcher": "mcp__servicestudio__omlPublish",
  "hooks": [{"type": "command", "command": "python <path>/osrecovery/publish_hook.py"}]}],
"PostToolUseFailure": [{"matcher": "mcp__servicestudio__omlPublish",
  "hooks": [{"type": "command", "command": "python <path>/osrecovery/publish_hook.py"}]}]
```

## Output

Every run prints one JSON object. Exit code 0 for `NO_BLOCKER`, `RECOVERABLE`, `SNAPSHOT` and `PUBLISHED`,
otherwise 1 (a wrong command line is argparse's own message and exit code 2).

### Dialog commands

| `status` | Meaning | What to do |
|---|---|---|
| `NO_BLOCKER` | no dialog window | carry on |
| `RECOVERABLE` | a known dialog | the command in `allowedActions` |
| `UNKNOWN_DIALOG` | a dialog with no allowed action, or it stayed after `keep-open` | ask the developer; do not retry |
| `NOT_CLEAR` | `keep-open` dismissed the prompt, but something else is up (`next`) | read `next`, run `inspect` |
| `AMBIGUOUS_TARGET` | several dialogs, another module, or it changed | ask the developer |
| `SESSION_UNAVAILABLE` | no visible Studio, a minimized window, not responding, locked, lock held or an error | stop |

| Field | When |
|---|---|
| `status` | always |
| `reason` | always: what happened and, for errors, the exception |
| `windowId`, `processId`, `title`, `dialogType`, `module`, `allowedActions` | one dialog was read and nothing was dismissed (`module` as OCR read it, or null) |
| `windowIds` | several dialogs |
| `evidence` | a dialog was read and `--evidence` was given: the OCR text. It can name modules; omitted by default |
| `acted` | `keep-open`: whether the close was sent. After a close that worked, only `status`, `acted`, `module`, `reason` and, for `NOT_CLEAR`, `next` |
| `next` | `NOT_CLEAR`: what `inspect` saw after the close, without `evidence` |

### Publish commands

For a publish that gave no answer. `publish-snapshot` runs **before** the publish, `publish-check` after. Both need the
module reader (`--reader <path>` or `OSRECOVERY_READER`) and run only its `studio versions <Module> --limit 5
--refresh`. They never publish. **Unverified against a real publish timeout.**

`publish-snapshot` writes `status`, `module`, `environment`, `publishedVersion`, `topVersion` and `time` to `--out`
(a new file; an existing one is not overwritten) and prints the same.

`publish-check` prints `PUBLISHED` (with `module`, `environment`, `publishedVersion`, `uploadedDate`,
`snapshotTime`) only if the snapshot is at most 60 minutes old, the environment is the same, exactly one version is newer than the snapshot, it is the published one, and it was uploaded by `--uploader`
after the snapshot. Everything else is `UNKNOWN` with a `reason`, including a timestamp with no time zone. The
reader's real date format is unverified: without a zone, or with a server clock behind yours, the answer stays
`UNKNOWN`.
`UNKNOWN` is not "not published": never republish on it. `PUBLISHED` does not prove the content is yours (the same
user in another session looks identical).

## When something fails

| What you see | Do |
|---|---|
| `acted: true` and "Do not retry" | the close was sent; look at Studio, confirm with the official MCP |
| `UNKNOWN_DIALOG` | answer the dialog yourself; `--evidence` shows the text read |
| `SESSION_UNAVAILABLE`, lock held | another run is active; wait for it to end |
| `SESSION_UNAVAILABLE`, `ModuleNotFoundError` | `pip install -r requirements.txt` |
| `SESSION_UNAVAILABLE`, minimized | restore Service Studio |
| `SESSION_UNAVAILABLE`, not responding or locked | wait, or unlock, then `inspect` |
| `UNKNOWN` from a publish command | check the version history in Service Center or Service Studio |

## How it works

The dialog's body is a web view: UI Automation sees neither its text nor its buttons. The tool therefore captures
that one window (`PrintWindow`, full content), reads it by OCR in memory, and closes it with `WM_CLOSE`. Captures are
never written to disk.

## Limits

- Verified live on Service Studio 11.55.102, English, one display scale: publish after a real MCP failure, the save
  prompt and tab selection, all with Studio minimized; the dependency warning with Studio shown. The upload prompt
  with an earlier build. The hook has been fed by hand, not yet run by Claude Code.
- `connect` verified live: consent, token request, Allow click, saved token accepted. If Studio's MCP server listens on
  another port than 41820, set `OSRECOVERY_MCP_URL`.
- Manage Dependencies, merge conflict, authorization, progress and error dialogs have not been captured, so they are
  `UNKNOWN_DIALOG`; in-window overlays are not seen at all.
- Dialogs are found by shape: a large popup or menu may read as a dialog, and a blocking window with no owner (for
  example progress) may read as `NO_BLOCKER`. Unverified.
- Locked sessions are detected by failing to open the input desktop. Unverified on a locked machine.
- A window already marked as not responding is not captured, but capture and OCR have no time limit of their own:
  if Studio hangs during a capture, stop the process.
- Module names are compared ignoring case, spaces and the OCR confusions I / l / 1.
- Adding or fixing references is not done by this tool: see [AGENT.md](AGENT.md).
- A tab whose name is cut off is not found, and `publish` refuses.

## Test

    python -m unittest -v
    ruff check

Synthetic names over a fake UI and a fake module reader; no Service Studio or OCR packages needed. CI runs both on
Windows.
