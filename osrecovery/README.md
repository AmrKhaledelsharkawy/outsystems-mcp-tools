# OS Recovery

A small Windows-only companion for the official OutSystems Service Studio 11 MCP: it reads and closes known
dialogs, and publishes through the Studio window when the MCP publish has failed. A command-line tool, not an MCP
server.

## Before you start

| You need | Why |
|---|---|
| Windows, with UAC on (the default) | the consent is taken behind the admin prompt |
| Python 3.12 | runs the tool |
| Service Studio 11, signed in, with **Edit > MCP Server** started | the official MCP |
| The module reader | says who is signed in and lists published versions; needed for `enable`, `connect`, `approve` and `publish`. It is a separate program, not part of this repository |
| An administrator password (or an admin account) | once, to give consent |

The dialog commands (`inspect`, `keep-open`, `skip-dependencies`, `select-tab`) need neither the reader nor consent.

## Install

```powershell
git clone https://github.com/AmrKhaledelsharkawy/outsystems-mcp-tools
```

```powershell
cd outsystems-mcp-tools\osrecovery
```

```powershell
pip install -r requirements.txt
```

```powershell
python osrecovery.py inspect
```

`NO_BLOCKER` means it sees Studio and nothing is blocking it. Every command below is run from this folder.

Then tell the tool where the module reader is (open a new window afterwards):

```powershell
setx OSRECOVERY_READER "C:\path\to\reader.exe"
```

## Consent: let agents connect

Without consent, a person clicks **Allow** in Studio for every new agent session. Consent lets this tool click it.

**What you are agreeing to.** For 30 days, agents on this computer can:

1. connect to Service Studio without asking you again;
2. read and change the modules you have open;
3. publish under your name, when Studio's MCP publish permission is on. The "only after a failed publish" rule of
   this tool does not limit that permission.

Do not consent on a shared computer, or for an environment whose owner has not agreed to agent access.

**Give it.** From a normal window, **not** "Run as administrator", with Studio signed in:

```powershell
python osrecovery.py enable
```

1. Windows asks for administrator approval. It names **Python**, because the tool is not a packaged, signed app.
2. A window shows the account, the environment and the three points above. **Cancel** is preselected.
3. Click **I approve**. The command prints `ENABLED` with the expiry date.

`connect --apply` raises the same window by itself the first time, and again after it expires.

**What is saved.** `HKLM\SOFTWARE\OSRecovery`: the account, the environment, the module reader path and the expiry.
It applies only while Studio is signed in as that account and environment. Every automatic approval shows a notice
and is logged in `%LOCALAPPDATA%\osrecovery\approvals.log`.

**Remove it** (asks for administrator approval again):

```powershell
python osrecovery.py disable
```

**What protects it, and what does not.** The consent window runs as administrator, so ordinary programs cannot click
it, and the tool refuses when UAC would not stop for a person. But the files it runs are yours to edit, so any program
running as you could change them before your next `enable`. Sessions already approved stay valid after `disable`:
close Service Studio to end them.

### Unattended server

Nobody is there to answer a window, so an administrator declares the account once, with no expiry. Use a Studio
account that is **read-only on the platform**: the tool checks which account is signed in, not what it may do.

```powershell
reg add HKLM\SOFTWARE\OSRecovery /v ApproveAccount /d <read-only user>
reg add HKLM\SOFTWARE\OSRecovery /v ApproveEnvironment /d <host>
reg add HKLM\SOFTWARE\OSRecovery /v Reader /d <path of the module reader>
```

The server still needs a logged-on, unlocked Windows session running Studio.

## Connect an agent

```powershell
New-Item -ItemType Directory -Force C:\osgraph
```

```powershell
python osrecovery.py connect --client "my agent" --token-file C:\osgraph\token.txt --apply
```

It requests a session token, clicks **Allow** on that request and writes the token to the file without printing it
(`APPROVED`). Keep that file private and out of git. Without consent it refuses before requesting anything.

`approve --client "<name>" --apply` only clicks **Allow**, for a request another program already made. The prompt must
quote that name; the name is self-reported, so it does not prove who is asking.

If Studio's MCP server is not on port 41820 (the MCP Server dialog shows the port), set the address first:

```powershell
$env:OSRECOVERY_MCP_URL = "http://127.0.0.1:41821/mcp"
```

## Dialogs

```powershell
python osrecovery.py inspect
python osrecovery.py keep-open --module Demo_UI --apply
python osrecovery.py skip-dependencies --apply
python osrecovery.py select-tab --module Demo_UI --apply
```

Every command that acts is a dry run without `--apply`. Studio shows a tab's dialog only when that tab is in front,
hence `select-tab`.

**Studio does not need to be in front; minimized works.** A dialog that a minimized Studio hides is drawn off-screen
to be read, then hidden again; for `select-tab` the window is drawn off-screen and minimized again.

| Dialog | Command | Effect |
|---|---|---|
| "Do you want to save/upload the changes to the '<module>' module before closing it?" | `keep-open` | the module stays open and unsaved |
| "Incompatible or missing dependencies found" | `skip-dependencies` | cancels the warning; the module opens. Refresh the references with the official MCP |

Each closes the dialog with its own X. A dialog is recognised only when both its text and its window title match.

## Publish through Studio

A fallback for when the official `omlPublish` fails. Set it up once: add the hook below to Claude Code, and list the
environments where it may publish:

```powershell
setx OSRECOVERY_ENVIRONMENTS "dev.example.com"
```

```powershell
python osrecovery.py publish --module Demo_UI --uploader dev.one --apply
```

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

Every run prints one JSON object. Exit code 0 for `NO_BLOCKER`, `RECOVERABLE`, `TAB_FOUND`, `TAB_SELECTED`,
`READY`, `APPROVED`, `ENABLED`, `DISABLED`, `SNAPSHOT` and `PUBLISHED`, otherwise 1 (a wrong command line is argparse's own message and exit code 2).

### Dialog commands

| `status` | Meaning | What to do |
|---|---|---|
| `NO_BLOCKER` | no dialog window | carry on |
| `RECOVERABLE` | a known dialog | the command in `allowedActions` |
| `UNKNOWN_DIALOG` | a dialog with no allowed action, or it stayed after `keep-open` | ask the developer; do not retry |
| `NOT_CLEAR` | `keep-open` dismissed the prompt, but something else is up (`next`) | read `next`, run `inspect` |
| `AMBIGUOUS_TARGET` | several dialogs, another module, or it changed | ask the developer |
| `SESSION_UNAVAILABLE` | no Studio, not responding, locked, lock held, MCP server off or an error | stop |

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
| `SESSION_UNAVAILABLE`, MCP server did not answer | start it (Edit > MCP Server); check the port |
| `REFUSED`, nobody has allowed this here | run `enable` |
| `REFUSED`, not signed in as the declared account | sign Studio in with that account, or `enable` again |
| `REFUSED`, consent has expired | run `enable` |
| `enable` refuses to run as administrator | use a normal window |
| `enable` shows nothing | the Windows prompt may be waiting on the taskbar |
| `AMBIGUOUS_TARGET` from `connect` | another dialog is up; run `inspect` |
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
