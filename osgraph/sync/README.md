# Keeping a graph fresh

Refreshes a scope every 30 minutes with only the modules published since the last run (Windows).

- `sync.mjs` asks the reader's add-on for the publishes since the last run, downloads the changed
  modules, replaces those files in the models folder and runs `osgraph import-oml`.
  Nothing changed means nothing is rebuilt. It never edits or publishes a module.
- `watch-studio.ps1` warns, above other windows, when Service Studio runs without the reader's
  add-on, because the sync is paused then.
- `dashboard.pyw` is a window that shows what the sync did and when it runs next (see below).
- `install.ps1` creates a desktop shortcut that starts Service Studio with the add-on, one that opens
  the dashboard, and the two scheduled tasks.

## Requirements

A model reader executable (not bundled) with `studio start` and its add-on for Service Studio,
commands besides what `import-oml` uses, and `npm ci && npm run build` done in `osgraph/`.

## Set up

1. Copy `sync.config.example.json` to `sync.config.json` in a folder of your own. Paths in it are
   relative to that folder; state and logs are written there.
2. Put the current module files of the scope in the `models` folder.
3. `.\install.ps1 -Config C:\path\to\sync.config.json`
4. Close Service Studio, open it with the **Service Studio (graph sync)** shortcut and sign in.

If the reader keeps warm background workers, turn them off for the folder that holds the config (for this
reader: `<reader> config set performance.warm false --dir <folder>`). They hold memory between runs and
outlive a reader that was stopped, and `query` gains nothing from them.

The first run refreshes every module published after the date of its file in `models`. A file's date can
be newer than its contents (an old export copied or downloaded later): then start once with
`node sync.mjs --config <file> --since <date the export was made>`.

`node sync.mjs --config <file> --dry-run` lists what a run would refresh and records no progress.
`.\watch-studio.ps1 -Test` shows the warning. `.\install.ps1 -Uninstall` removes everything it created.

## Dashboard

The **Graph sync dashboard** shortcut opens a window with the current state (up to date, running,
paused, failed), the next run, and four tabs: every run with the modules it rebuilt, totals per module,
the log, and the schedule and graph details. Tick *Compact* and *Always on top* to keep only the header
in sight. *Sync from* picks the environment the next runs refresh, when the config lists more than one.
Apart from saving that pick it is read-only; *Run now* starts the scheduled sync task early. It never reads a
session token.

- Needs Python 3.10 or newer with Tk (part of the python.org installer), nothing else. Without it the
  sync works and only the shortcut is missing.
- `.\install.ps1 -Config <file> -DashboardOnly` creates only this shortcut and leaves the scheduled
  tasks alone. Add `-DashboardAtLogon` to open the dashboard at every logon.
- History comes from `runs.jsonl`, next to the config: `sync.mjs` appends one JSON record per run
  (start, end, result, modules, reason or error). Runs older than its first record come from `sync.log`.
- Tests: `python -m unittest discover osgraph/sync/tests` from the repository root.

## Environments and access

A run lists and downloads through the reader's add-on inside Service Studio, naming the environment, so it
works while Studio is signed in to several. It authenticates with the key file the add-on writes for your
Windows user (`addonKeyFile`). The key is not logged, and no Studio session token is used. The graph served
to agents stays the default environment's.

## Settings

| Key | Meaning |
|---|---|
| `reader` | Path of the reader executable |
| `models` | Folder holding one current file per module |
| `graphDir`, `scopesDir`, `scope` | As for the other `osgraph` commands |
| `addonKeyFile` | The key file the reader's add-on writes for your Windows user. Variables such as `%LOCALAPPDATA%` are expanded |
| `environment` | Host of the default environment, such as `dev.example.com`. It owns `models`, `graphDir` and `state.json` |
| `environments` | Hosts to choose from in the dashboard. The pick is kept in `environment.txt`; a host other than the default gets its own `models-<name>`, `graphDir-<name>` and `state-<name>.json`, and its first run pulls every module of the scope it has |
| `skip` | Regex of module names never refreshed |
| `reportUnscoped` | Regex of module names to log when published but not in the scope |

## Tray icon

Closing the dashboard leaves a disc in the notification area: green up to date, blue running, red not
updating (failed, paused, waiting for approval or overdue), grey Service Studio closed. Click it to open
the window; right-click for Run now and Quit. Windows hides new icons behind the `^` arrow: drag it onto
the taskbar to keep it in view. `-DashboardAtLogon` starts the icon when you sign in.
