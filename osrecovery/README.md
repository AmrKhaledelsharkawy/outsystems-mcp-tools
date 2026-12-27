# OS Recovery

A small Windows-only companion for the official OutSystems Service Studio 11 MCP: it reports the dialog that is
blocking Service Studio and dismisses one verified kind. A command-line tool, not an MCP server.

## Setup

Windows, Python 3.12, then `pip install -r requirements.txt`.

## Use

    python osrecovery.py inspect
    python osrecovery.py keep-open --module Demo_UI           # dry run
    python osrecovery.py keep-open --module Demo_UI --apply

`keep-open` handles "Do you want to save the changes to the '<module>' module before closing it?" by sending the
dialog's own close (X), which keeps the module open and unsaved. It never saves, discards or publishes, and sends
no mouse or keyboard input.

One JSON object is printed. Exit code 0 for `NO_BLOCKER` and `RECOVERABLE`, otherwise 1.

| `status` | Meaning | What to do |
|---|---|---|
| `NO_BLOCKER` | no dialog window | carry on |
| `RECOVERABLE` | the verified save prompt | `keep-open`, if the developer's intent is to keep the module |
| `UNKNOWN_DIALOG` | any other dialog, or it stayed after `keep-open` | ask the developer; do not retry |
| `AMBIGUOUS_TARGET` | several dialogs, another module, or it changed | ask the developer |
| `SESSION_UNAVAILABLE` | no visible Studio, minimized, locked out or an error (`reason`) | stop |

Fields, when a dialog was read: `windowId`, `dialogType`, `module` (as OCR read it), `allowedActions`,
`evidence` (the text read, local only), and `acted` for `keep-open`.

## Agent use

> When a Service Studio MCP call reports it is waiting on a dialog, run `osrecovery inspect`. Act only on
> `RECOVERABLE`, and confirm afterwards with `listOpenModules`.

## How it works

The dialog's body is a web view: UI Automation sees neither its text nor its buttons. The tool therefore captures
that one window (`PrintWindow`, full content), reads it by OCR in memory, and closes it with `WM_CLOSE`.

## Limits

- Verified on Service Studio 11.55.102, English, one display scale.
- Only the save prompt is recognised. Merge conflict, authorization, progress and error dialogs have not been
  captured yet, so they are `UNKNOWN_DIALOG`; in-window overlays are not seen at all.
- Module names are compared ignoring case, spaces and the OCR confusions I / l / 1.
- Dependency and publish recovery are not implemented.

## Test

    python -m unittest -v

Synthetic names over a fake UI; no Service Studio needed. CI does not run them.
