// Refreshes a scope's graph with only the modules published since the last successful run.
// Read-only on Service Studio. Run: node sync.mjs --config <sync.config.json> [--dry-run] [--since <date>]
// --since restarts from that date: everything published after it is refreshed again.
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const here = dirname(fileURLToPath(import.meta.url));
const argAfter = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const configPath = resolve(argAfter("--config") ?? join(here, "sync.config.json"));
const config = JSON.parse(readFileSync(configPath, "utf8"));
const HOME = dirname(configPath);
const path = (value) => resolve(HOME, value);

const READER = path(config.reader);
const MODELS = path(config.models);
const GRAPH_DIR = path(config.graphDir);
const SCOPES = path(config.scopesDir);
const SCOPE = config.scope;
const SKIP = config.skip ? new RegExp(config.skip) : null;
const UNSCOPED = config.reportUnscoped ? new RegExp(config.reportUnscoped) : null;
const STUDIO_PORT = config.studioPort ?? 48720;
const MCP_PORT = config.mcpPort ?? 41820;
const CLI = join(here, "..", "dist", "cli.js");
const PULL = join(HOME, "pull");
const STATE = join(HOME, "state.json");
const LOCK = join(HOME, "sync.lock");
const LOG = join(HOME, "sync.log");
const DRY = process.argv.includes("--dry-run");
const SINCE = argAfter("--since");

const log = (line) => {
  const text = `${new Date().toISOString()} ${line}`;
  console.log(text);
  if (existsSync(LOG) && statSync(LOG).size > 1_000_000) writeFileSync(LOG, "");
  appendFileSync(LOG, text + "\n");
};
const run = (file, args, extra = {}) =>
  execFileSync(file, args, { encoding: "utf8", maxBuffer: 1 << 28, windowsHide: true, timeout: 25 * 60_000, ...extra });

const studioReady = () =>
  new Promise((done) => {
    const socket = connect(STUDIO_PORT, "127.0.0.1");
    socket.setTimeout(3000);
    socket.on("connect", () => (socket.destroy(), done(true)));
    socket.on("error", () => done(false));
    socket.on("timeout", () => (socket.destroy(), done(false)));
  });

const filesNamed = (dir, match, depth = 0) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) {
      return depth < 6 && !/^(node_modules|\.git)$/.test(e.name) ? filesNamed(join(dir, e.name), match, depth + 1) : [];
    }
    return match(e.name) ? [join(dir, e.name)] : [];
  });
const omlByModule = (dir) => new Map(filesNamed(dir, (n) => n.endsWith(".oml")).map((f) => [basename(f, ".oml"), f]));

/**
 * Pulling needs a Service Studio session token, and Studio raises an Approve dialog when the reader has
 * none. Opt-in: with `tokenDirs` and `readerTokenCache` configured, a token already approved for one of
 * those folders (any `token.txt` under them, newest first) is handed to the reader. Never logged.
 */
async function useApprovedToken() {
  const dirs = (config.tokenDirs ?? []).map(path).filter((d) => existsSync(d));
  if (!dirs.length || !config.readerTokenCache) return true; // not configured: the reader asks by itself
  const cache = path(config.readerTokenCache.replace(/%([^%]+)%/g, (_, name) => process.env[name] ?? ""));
  const client = new Client({ name: "osgraph-sync", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${MCP_PORT}/mcp`)));
  try {
    const found = dirs
      .flatMap((d) => filesNamed(d, (n) => n === "token.txt"))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    for (const file of [...(existsSync(cache) ? [cache] : []), ...found]) {
      const token = readFileSync(file, "utf8").trim();
      // Studio throws on a token it does not accept: move on to the next candidate.
      const res = await client.callTool({ name: "listOpenModules", arguments: { sessionToken: token } }).catch(() => null);
      if (!res || res.isError || /session token/i.test(res.content?.[0]?.text?.slice(0, 200) ?? "")) continue;
      mkdirSync(dirname(cache), { recursive: true });
      writeFileSync(cache, token);
      return true;
    }
    return false;
  } finally {
    await client.close();
  }
}

/**
 * Where to start when there is no state, or with `--since`. The first run must not assume the model files
 * are current: each module counts as current only up to the date of its own file. A file's date can be
 * newer than its contents (an old export copied today), which is what `--since` is for.
 */
function initialState() {
  if (process.argv.includes("--since")) {
    if (Number.isNaN(Date.parse(SINCE))) throw new Error("--since needs a date, such as 2026-01-31");
    const from = new Date(SINCE).toISOString();
    return { baseline: from, lastCheck: from, done: {} };
  }
  const done = Object.fromEntries([...omlByModule(MODELS)].map(([name, file]) => [name, statSync(file).mtime.toISOString()]));
  const oldest = Object.values(done).sort()[0];
  if (!oldest) throw new Error(`no .oml files in ${MODELS}: export the scope's modules there, or pass --since <date>`);
  return { baseline: oldest, lastCheck: oldest, done };
}

async function sync() {
  if (!(await studioReady())) return log("skip: Service Studio is not running with the reader's add-on");
  const fresh = process.argv.includes("--since") || !existsSync(STATE);
  const state = fresh ? initialState() : JSON.parse(readFileSync(STATE, "utf8"));
  if (fresh) {
    log(`starting from ${state.lastCheck}`);
    // Saved before anything is pulled: a failed run must not take the newer files' dates as its start.
    if (!DRY) writeFileSync(STATE, JSON.stringify(state, null, 2));
  }
  const started = new Date().toISOString();
  const since = new Date(Date.parse(state.lastCheck) - 86_400_000).toISOString().slice(0, 10);
  const feed = JSON.parse(run(READER, ["studio", "changes", "--since", since]));
  if (feed.returned !== feed.total) throw new Error(`change list cut: ${feed.returned} of ${feed.total}`);

  const scope = JSON.parse(readFileSync(join(SCOPES, `${SCOPE}.json`), "utf8"));
  const inScope = new Set((Array.isArray(scope) ? scope : scope.modules).map((m) => m.name ?? m));
  const latest = new Map();
  for (const c of feed.changes) {
    if (!latest.has(c.module) || Date.parse(c.at) > Date.parse(latest.get(c.module).at)) latest.set(c.module, c);
  }
  const changed = [...latest.values()].filter(
    (c) => inScope.has(c.module) && !SKIP?.test(c.module) && Date.parse(c.at) > Date.parse(state.done[c.module] ?? state.baseline)
  );
  const unscoped = [...latest.values()].filter(
    (c) => !inScope.has(c.module) && UNSCOPED?.test(c.module) && Date.parse(c.at) > Date.parse(state.lastCheck)
  );
  if (unscoped.length) log(`note: not in scope: ${unscoped.map((c) => c.module).join(", ")}`);
  if (DRY) return log(`dry run: ${changed.length} changed: ${changed.map((c) => c.module).join(", ") || "-"}`);

  if (changed.length) {
    // No accepted token: skip rather than raise a dialog while someone is working; retried next run.
    if (!(await useApprovedToken())) return log(`skip: ${changed.length} changed, but no token.txt is accepted by Studio`);
    rmSync(PULL, { recursive: true, force: true });
    mkdirSync(PULL, { recursive: true });
    const apps = [...new Set(changed.map((c) => c.application))].join(",");
    run(READER, ["studio", "pull", "--app", apps, "--version", "published", "--out", PULL]);
    const pulled = omlByModule(PULL);
    const current = omlByModule(MODELS);
    for (const c of changed) {
      const from = pulled.get(c.module);
      if (!from) throw new Error(`the pull returned no file for ${c.module}`);
      const to = current.get(c.module) ?? join(MODELS, `${c.module}.oml`);
      copyFileSync(from, to);
    }
    rmSync(PULL, { recursive: true, force: true });

    // OSGRAPH_GRAPH_DIR must be unset, or the importer refuses to write into the served graph.
    const env = { ...process.env, OSGRAPH_SCOPES_DIR: SCOPES };
    delete env.OSGRAPH_GRAPH_DIR;
    const out = run(
      process.execPath,
      [CLI, "import-oml", "--scope", SCOPE, "--input", MODELS, "--reader", READER, "--out", GRAPH_DIR],
      { cwd: HOME, env, stdio: ["ignore", "pipe", "pipe"] }
    );
    log(out.split("\n").map((l) => l.trim()).filter((l) => /added|graph\.json|flows\.json/.test(l)).join(" | "));
    for (const c of changed) state.done[c.module] = c.at;
  }
  state.lastCheck = started;
  writeFileSync(STATE, JSON.stringify(state, null, 2));
  log(changed.length ? `rebuilt: ${changed.map((c) => c.module).join(", ")}` : "no changes");
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
if (existsSync(LOCK) && alive(Number(readFileSync(LOCK, "utf8")))) {
  log("skip: a run is already in progress");
} else {
  writeFileSync(LOCK, String(process.pid));
  try {
    await sync();
  } catch (err) {
    // The reason is at the end of the error output, or on stdout when stderr is empty.
    const tail = (text) => String(text ?? "").trim().slice(-1500).replace(/\s*\r?\n\s*/g, " | ");
    const why = tail(err.stderr) || tail(err.stdout);
    log(`FAILED (${err.status ?? err.code ?? "error"}): ${why || err.message.slice(0, 600)}`);
    process.exitCode = 1;
  } finally {
    rmSync(LOCK, { force: true });
  }
}
