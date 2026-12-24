# Keeping a graph fresh

Refreshes a scope every 30 minutes with only the modules published since the last run (Windows).

- `sync.mjs` asks the model reader for the publishes since the last run, pulls the changed
  applications, replaces those files in the models folder and runs `osgraph import-oml`.
  Nothing changed means nothing is rebuilt. It never edits or publishes a module.
- `watch-studio.ps1` warns, above other windows, when Service Studio runs without the reader's
  add-on, because the sync is paused then.
- `install.ps1` creates a desktop shortcut that starts Service Studio with the add-on, and the two
  scheduled tasks.

## Requirements

A model reader executable (not bundled) with `studio start`, `studio changes` and `studio pull`
commands besides what `import-oml` uses, and `npm ci && npm run build` done in `osgraph/`.

## Set up

1. Copy `sync.config.example.json` to `sync.config.json` in a folder of your own. Paths in it are
   relative to that folder; state and logs are written there.
2. Put the current module files of the scope in the `models` folder.
3. `.\install.ps1 -Config C:\path\to\sync.config.json`
4. Close Service Studio, open it with the **Service Studio (graph sync)** shortcut and sign in.

The first run refreshes every module published after the date of its file in `models`. A file's date can
be newer than its contents (an old export copied or downloaded later): then start once with
`node sync.mjs --config <file> --since <date the export was made>`.

`node sync.mjs --config <file> --dry-run` lists what a run would refresh and records no progress.
`.\watch-studio.ps1 -Test` shows the warning. `.\install.ps1 -Uninstall` removes everything it created.

## Settings

| Key | Meaning |
|---|---|
| `reader` | Path of the reader executable |
| `models` | Folder holding one current file per module |
| `graphDir`, `scopesDir`, `scope` | As for the other `osgraph` commands |
| `skip` | Regex of module names never refreshed |
| `reportUnscoped` | Regex of module names to log when published but not in the scope |
| `tokenDirs`, `readerTokenCache` | Optional, off by default. Pulling needs a Service Studio session token, and Studio asks you to approve a new one after each restart. With both set, a `token.txt` you have already approved under those folders is handed to the reader instead. It carries the same rights as the session that created it |
