// Refreshes a scope's graph with only the modules published since the last successful run.
// Read-only on Service Studio and the environment. Run: node sync.mjs --config <sync.config.json> [--dry-run] [--since <date>]
// --since restarts from that date: everything published after it is refreshed again.
// The environment is the one in environment.txt (the dashboard's picker), else `environment` in the config.
// The config's environment owns models, graphDir and state.json; any other gets its own, suffixed by its name.
import { execFile, execFileSync, spawnSync } from "node:child_process";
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
const PICKED = join(HOME, "environment.txt");
const DEFAULT_ENV = String(config.environment ?? "").toLowerCase();
const HOST = (existsSync(PICKED) && readFileSync(PICKED, "utf8").trim().toLowerCase()) || DEFAULT_ENV;
const OTHER = HOST !== DEFAULT_ENV;
if (OTHER && !/^[a-z0-9.-]+$/.test(HOST)) throw new Error("environment.txt must hold one host name");
const SUFFIX = OTHER ? `-${HOST.split(".")[0]}` : "";
const MODELS = path(config.models) + SUFFIX;
const GRAPH_DIR = path(config.graphDir) + SUFFIX;
const SCOPES = path(config.scopesDir);
const SCOPE = config.scope;
const SKIP = config.skip ? new RegExp(config.skip) : null;
const UNSCOPED = config.reportUnscoped ? new RegExp(config.reportUnscoped) : null;
const STUDIO_PORT = config.studioPort ?? 48720;
const ADDON_KEY = String(config.addonKeyFile ?? "").replace(/%([^%]+)%/g, (_, name) => process.env[name] ?? "");
const CLI = join(here, "..", "dist", "cli.js");
const PULL = join(HOME, "pull");
const STATE = join(HOME, `state${SUFFIX}.json`);
const LOCK = join(HOME, "sync.lock");
const LOG = join(HOME, "sync.log");
const RUNS = join(HOME, "runs.jsonl"); // one record per run, read by the dashboard
const DRY = process.argv.includes("--dry-run");
const SINCE = argAfter("--since");
const record = { v: 1, started: new Date().toISOString(), dryRun: DRY, result: "failed" };

const log = (line) => {
  const text = `${new Date().toISOString()} ${line}`;
  console.log(text);
  if (existsSync(LOG) && statSync(LOG).size > 1_000_000) writeFileSync(LOG, "");
  appendFileSync(LOG, text + "\n");
};
const skip = (reason) => {
  Object.assign(record, { result: "skipped", reason });
  log(`skip: ${reason}`);
};
const saveRecord = () => {
  try {
    record.ended = new Date().toISOString();
    record.durationMs = Date.parse(record.ended) - Date.parse(record.started);
    if (existsSync(RUNS) && statSync(RUNS).size > 2_000_000) {
      writeFileSync(RUNS, readFileSync(RUNS, "utf8").trimEnd().split("\n").slice(-1000).join("\n") + "\n");
    }
    appendFileSync(RUNS, JSON.stringify(record) + "\n");
  } catch {
    // The history is a convenience: a problem with it must never fail a sync.
  }
};
const run = (file, args, extra = {}) =>
  execFileSync(file, args, { encoding: "utf8", maxBuffer: 1 << 28, windowsHide: true, timeout: 25 * 60_000, ...extra });

/** As `run`, but a time-out ends the whole process tree: the importer's readers and their workers too. */
const runTree = (file, args, { timeout, ...options }) =>
  new Promise((done, reject) => {
    let expired = false;
    const child = execFile(file, args, { encoding: "utf8", maxBuffer: 1 << 28, windowsHide: true, ...options }, (error, stdout, stderr) => {
      clearTimeout(timer);
      if (!error) return done(stdout);
      reject(Object.assign(error, { stdout, stderr, status: expired ? "ETIMEDOUT" : error.code }));
    });
    const timer = setTimeout(() => {
      expired = true;
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    }, timeout);
  });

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
 * The add-on inside Service Studio, called with the key it writes for this Windows user. It lists and
 * downloads for any environment Studio is signed in to, so no Studio session token is involved.
 * The key is never logged.
 */
async function withAddon(work) {
  const headers = { Authorization: `Bearer ${readFileSync(ADDON_KEY, "utf8").trim()}` };
  const client = new Client({ name: "osgraph-sync", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${STUDIO_PORT}/mcp`), { requestInit: { headers } }));
  const call = async (name, args) => {
    const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
    const text = res.content?.[0]?.text ?? "";
    let answer;
    try {
      answer = JSON.parse(text);
    } catch {
      throw new Error(`${name}: ${text.slice(0, 500)}`);
    }
    if (res.isError || !answer.Result) throw new Error(`${name}: ${text.slice(0, 500)}`);
    const host = String(answer.Environment?.Host ?? "").toLowerCase();
    if (args.host && host !== args.host) throw new Error(`${name} answered for ${host || "no environment"}, not ${args.host}`);
    return { ...answer.Result, host };
  };
  try {
    return await work(call);
  } finally {
    await client.close();
  }
}

/** Downloads the published .oml of `modules` from `host` into `dir`. */
async function download(call, host, modules, dir) {
  rmSync(dir, { recursive: true, force: true });
  let answer = await call("downloadModules", { host, modules: modules.join(","), version: "published", outputDir: dir });
  while (answer.Status === "Downloading") {
    await new Promise((done) => setTimeout(done, 10_000));
    answer = await call("downloadModules", { host, job: answer.Job ?? answer.JobId });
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
  if (!(await studioReady())) return skip("Service Studio is not running with the reader's add-on");
  if (!HOST) throw new Error("set `environment` in the config: the host the graph is built from");
  if (!ADDON_KEY) throw new Error("set `addonKeyFile` in the config: the key file the reader's add-on writes");
  await withAddon((call) => refresh(call));
}

async function refresh(call) {
  record.environment = HOST;
  const scope = JSON.parse(readFileSync(join(SCOPES, `${SCOPE}.json`), "utf8"));
  const inScope = new Set((Array.isArray(scope) ? scope : scope.modules).map((m) => m.name ?? m));
  // An environment picked for the first time has no files yet: every module of the scope it has is pulled.
  const full = OTHER && !existsSync(STATE);
  mkdirSync(MODELS, { recursive: true });
  const fresh = !full && (process.argv.includes("--since") || !existsSync(STATE));
  const started = new Date().toISOString();
  const state = full
    ? { baseline: started, lastCheck: started, done: {} }
    : fresh
      ? initialState()
      : JSON.parse(readFileSync(STATE, "utf8"));
  if (fresh) {
    log(`starting from ${state.lastCheck}`);
    // Saved before anything is pulled: a failed run must not take the newer files' dates as its start.
    if (!DRY) writeFileSync(STATE, JSON.stringify(state, null, 2));
  }
  const since = new Date(Date.parse(state.lastCheck) - 86_400_000).toISOString().slice(0, 10);
  const listed = await call("listChanges", { host: HOST, since });
  const { Items, Total, Returned } = listed.Changes;
  if (Returned !== Total) throw new Error(`change list cut: ${Returned} of ${Total}`);
  state.environment = HOST;
  const feed = Items.map((c) => ({ module: c.Name, application: c.ApplicationName, at: c.UploadDate }));

  const latest = new Map();
  for (const c of feed) {
    if (!latest.has(c.module) || Date.parse(c.at) > Date.parse(latest.get(c.module).at)) latest.set(c.module, c);
  }
  let changed = [...latest.values()].filter(
    (c) => inScope.has(c.module) && !SKIP?.test(c.module) && Date.parse(c.at) > Date.parse(state.done[c.module] ?? state.baseline)
  );
  const unscoped = [...latest.values()].filter(
    (c) => !inScope.has(c.module) && UNSCOPED?.test(c.module) && Date.parse(c.at) > Date.parse(state.lastCheck)
  );
  if (full) {
    const there = await call("listModules", { host: HOST });
    const rows = there.Items ?? [];
    changed = rows
      .map((m) => m.Name)
      .filter((name) => inScope.has(name) && !SKIP?.test(name))
      .map((name) => ({ module: name, application: "", at: latest.get(name)?.at ?? started }));
    if (!changed.length) throw new Error(`no module of the scope is in ${HOST}`);
    log(`first run for ${HOST}: pulling all ${changed.length} modules of the scope it has`);
  }
  record.modules = changed.map((c) => ({ name: c.module, application: c.application, at: c.at }));
  if (unscoped.length) record.unscoped = unscoped.map((c) => c.module);
  if (unscoped.length) log(`note: not in scope: ${unscoped.map((c) => c.module).join(", ")}`);
  const names = changed.map((c) => c.module).join(", ");
  if (DRY) {
    record.result = "dry-run";
    return log(`dry run: ${changed.length} changed: ${names || "-"}`);
  }

  if (changed.length) {
    log(`pulling ${changed.length} from ${HOST}: ${names}`);
    await download(call, HOST, changed.map((c) => c.module), PULL);
    const pulled = omlByModule(PULL);
    const current = omlByModule(MODELS);
    for (const c of changed) {
      const from = pulled.get(c.module);
      // A first run takes what the environment can give (extensions have no .oml); a refresh needs every file.
      if (!from && full) continue;
      if (!from) throw new Error(`the pull returned no file for ${c.module}`);
      const to = current.get(c.module) ?? join(MODELS, `${c.module}.oml`);
      copyFileSync(from, to);
    }
    rmSync(PULL, { recursive: true, force: true });

    // OSGRAPH_GRAPH_DIR must be unset, or the importer refuses to write into the served graph.
    const env = { ...process.env, OSGRAPH_SCOPES_DIR: SCOPES };
    delete env.OSGRAPH_GRAPH_DIR;
    log("importing");
    const out = await runTree(
      process.execPath,
      [CLI, "import-oml", "--scope", SCOPE, "--input", MODELS, "--reader", READER, "--out", GRAPH_DIR],
      // A short-of-memory machine can take far longer than usual, and a run cut short is redone in full.
      { cwd: HOME, env, timeout: 60 * 60_000 }
    );
    record.summary = out.split("\n").map((l) => l.trim()).filter((l) => /added|graph\.json|flows\.json|Service Studio/.test(l)).join(" | ");
    log(record.summary);
    for (const c of changed) state.done[c.module] = c.at;
  }
  state.lastCheck = started;
  writeFileSync(STATE, JSON.stringify(state, null, 2));
  record.result = changed.length ? "rebuilt" : "no-changes";
  log(changed.length ? `rebuilt: ${names}` : "no changes");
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
  skip("a run is already in progress");
} else {
  writeFileSync(LOCK, String(process.pid));
  try {
    await sync();
  } catch (err) {
    // The reason is at the end of the error output, or on stdout when stderr is empty.
    const tail = (text) => String(text ?? "").trim().slice(-1500).replace(/\s*\r?\n\s*/g, " | ");
    const why = tail(err.stderr) || tail(err.stdout);
    Object.assign(record, { result: "failed", error: why || err.message.slice(0, 600), exit: err.status ?? err.code ?? "error" });
    log(`FAILED (${record.exit}): ${record.error}`);
    process.exitCode = 1;
  } finally {
    rmSync(LOCK, { force: true });
  }
}
saveRecord();
