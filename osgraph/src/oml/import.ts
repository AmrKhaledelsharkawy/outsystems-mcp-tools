/**
 * `osgraph import-oml`: builds a scope's graph.json and flows.json from local .oml files through a
 * user-supplied model-reader executable. Read commands only (`version`, `inspect --header`, `query`),
 * argument arrays, no shell. Writes under its own graph directory: live captures are never touched.
 */
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { freemem } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { resolveScopeSnapshotPath, writeFileAtomic } from "../graph/index.js";
import type { LayerRules } from "../layers/rules.js";
import { BuildCache, buildDigest, buildModule, type ModuleBuild } from "../buildCache.js";
import { rawManifestPath, readRawModule } from "../rebuild/raw.js";
import { IncompleteCapturesError, reextractScope, type ReextractResult } from "../reextract.js";
import { OsgraphToolError } from "../errors.js";
import {
  ADAPTER_SCHEMA_VERSION,
  FLOW_SECTIONS,
  MODULE_QUERY,
  PLAIN_SECTIONS,
  flowNamesQuery,
  flowNodeQuery,
  oneFlowQuery,
  writeCapture,
  type ModuleModel,
  type SkippedRead
} from "./capture.js";
import { chooseSample, knownDifferent, rememberDifferent, type SampleCandidate } from "./rendererCheck.js";

const OML_TIMEOUT_MS = 300_000;
const OML_MAX_BYTES = 400 * 1024 * 1024;

export type OmlRunner = (args: string[]) => Promise<unknown>;

/** The reader's own limit, or ours. It says the machine was too slow, not that an element is bad. */
export class ReaderTimeoutError extends OsgraphToolError {
  constructor(message: string) {
    super("READER_FAILED", message, {});
  }
}
const TIMED_OUT = /did not answer in \d+ ?s|timed out/i;
const readerError = (message: string): OsgraphToolError =>
  TIMED_OUT.test(message) ? new ReaderTimeoutError(message) : new OsgraphToolError("READER_FAILED", message, {});

/** The reader starts a worker of its own, which outlives it unless the whole tree is ended. */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
  else process.kill(pid, "SIGKILL");
}

/** Runs the pinned executable and parses its JSON. A non-zero exit with JSON on stdout is returned. */
export function createOmlRunner(executable: string): OmlRunner {
  return (args) =>
    new Promise((done, reject) => {
      let expired = false;
      const child = execFile(
        executable,
        args,
        { maxBuffer: OML_MAX_BYTES, windowsHide: true, shell: false },
        (_error, stdout, stderr) => {
          clearTimeout(timer);
          try {
            done(JSON.parse(stdout));
          } catch {
            const why = expired ? "timed out" : stderr.trim().slice(0, 400) || "no JSON output";
            reject(readerError(`reader ${args[0]} failed: ${why}`));
          }
        }
      );
      const timer = setTimeout(() => {
        expired = true;
        killTree(child.pid);
      }, OML_TIMEOUT_MS);
    });
}

/**
 * Identifies the reader build by content: the executable and the DLLs beside it. Its version text alone
 * does not change for a rebuilt or patched reader.
 */
export function fingerprintReader(executable: string): string {
  const dir = dirname(executable);
  const files = readdirSync(dir).filter((f) => f === basename(executable) || f.toLowerCase().endsWith(".dll"));
  const hash = createHash("sha256");
  for (const file of files.sort()) {
    hash.update(`${file}\n${createHash("sha256").update(readFileSync(join(dir, file))).digest("hex")}\n`);
  }
  return hash.digest("hex");
}

/** What a saved capture was taken from and with. The last two are absent in captures older than this record. */
interface CaptureSource {
  sha256: string;
  omlVersion: string;
  adapterSchema: number;
  readerFingerprint?: string;
  /** The Service Studio build whose renderer wrote the code, or that a sample showed renders it alike. */
  studioVersion?: string;
  /** Set when the capture was kept after such a check: the build that really rendered it. */
  renderedBy?: string;
}

export interface ImportOptions {
  scope: { name: string; modules: string[] };
  inputDir: string;
  /** Graph directory to write into (`<outDir>/<scope>/`); must not be the live one. */
  outDir: string;
  liveGraphDir?: string;
  rules: LayerRules;
  run: OmlRunner;
  /** `fingerprintReader(...)` of the executable behind `run`. */
  readerFingerprint?: string;
  dryRun?: boolean;
  /** Write a graph although scope modules have no usable file. */
  allowPartial?: boolean;
  parallel?: number;
  /** `false` extracts every module again; see `ReextractOptions.buildCache`. */
  buildCache?: boolean;
  now?: () => Date;
  onProgress?: (line: string) => void;
}

export interface ImportedModule {
  module: string;
  file: string;
  sha256: string;
  key: string | null;
  contentHash: string | null;
  cached: boolean;
}

export interface RendererCheck {
  /** The build that rendered the saved captures; `"unknown"` for captures that do not record one. */
  from: string;
  to: string;
  captures: number;
  /** Modules read again and compared; 0 when an earlier run already found a difference. */
  sampled: number;
  /** True: the other captures are kept and recorded as checked. False: all of them were read again. */
  identical: boolean;
  /** Sampled modules whose content differs. */
  differing: string[];
}

export interface ImportResult {
  scope: string;
  outDir: string;
  written: boolean;
  omlVersion: string;
  modules: ImportedModule[];
  missing: string[];
  /** Two or more files claim the same module: neither is picked. */
  duplicates: Array<{ module: string; files: string[] }>;
  failed: Array<{ file: string; message: string }>;
  added: string[];
  changed: string[];
  unchanged: number;
  /** One per other Service Studio build that saved captures came from. */
  rendererChecks: RendererCheck[];
  nodeCount: number;
  edgeCount: number;
  violationCount: number;
  flowActionCount: number;
  flowNodeCount: number;
  unknownNodeCount: number;
  parseErrorCount: number;
}

const NO_COUNTS = {
  nodeCount: 0,
  edgeCount: 0,
  violationCount: 0,
  flowActionCount: 0,
  flowNodeCount: 0,
  unknownNodeCount: 0,
  parseErrorCount: 0
};

function omlFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".oml"))
    .map((e) => resolve(e.parentPath, e.name))
    .sort();
}

async function mapLimit<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await work(items[i]);
      }
    })
  );
  return results;
}

interface Header {
  path?: string;
  info?: { Name?: string; Key?: string; ContentHash?: string; ESpaceType?: string };
  ui?: string;
}

/** Files per header call, and the total length of their paths: Windows refuses a command line over 32,767 characters. */
const HEADER_BATCH_FILES = 100;
const HEADER_BATCH_CHARS = 24_000;

export function headerBatches(files: string[]): string[][] {
  const batches: string[][] = [];
  let chars = Infinity;
  for (const file of files) {
    // 3: the quotes and the space around each argument
    if (chars + file.length + 3 > HEADER_BATCH_CHARS || batches[batches.length - 1].length >= HEADER_BATCH_FILES) {
      batches.push([]);
      chars = 0;
    }
    batches[batches.length - 1].push(file);
    chars += file.length + 3;
  }
  return batches;
}

/**
 * Reads many headers per reader process: starting the process costs far more than reading a header. An
 * answer is matched to its file by the path it carries, never by position. A file without exactly one usable
 * answer is read again on its own, so one broken file neither hides nor fails the others.
 */
async function readHeaders(run: OmlRunner, files: string[], parallel: number): Promise<Map<string, Header | Error>> {
  const headers = new Map<string, Header | Error>();
  const same = (path: string): string => (process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path));
  await mapLimit(headerBatches(files), parallel, async (batch) => {
    if (batch.length < 2) return;
    let rows: Header[];
    try {
      rows = [await run(["inspect", "--header", ...batch])].flat() as Header[];
    } catch {
      return;
    }
    const byPath = new Map<string, Header[]>();
    for (const row of rows) {
      if (typeof row?.path === "string") byPath.set(same(row.path), [...(byPath.get(same(row.path)) ?? []), row]);
    }
    for (const file of batch) {
      const answers = byPath.get(same(file)) ?? [];
      if (answers.length === 1 && answers[0].info?.Name !== undefined) headers.set(file, answers[0]);
    }
  });
  await mapLimit(files.filter((file) => !headers.has(file)), parallel, async (file) => {
    try {
      // one file answers with an object, several with an array
      const header = ([await run(["inspect", "--header", file])].flat() as Header[])[0];
      if (header?.info?.Name === undefined) throw new Error("header has no module name");
      headers.set(file, header);
    } catch (err) {
      headers.set(file, err instanceof Error ? err : new Error(String(err)));
    }
  });
  return headers;
}

async function ask(run: OmlRunner, file: string, query: string): Promise<ModuleModel> {
  const answer = (await run(["query", file, query, "--max-chars", "300000000", "--limit", "1000000"])) as {
    data?: { Root?: ModuleModel };
    error?: string;
    cut?: unknown[];
  };
  const model = answer.data?.Root;
  // a shortened answer would read as elements that do not exist
  if (model === undefined || (answer.cut?.length ?? 0) > 0) {
    throw readerError(`query: ${answer.error ?? "incomplete answer"}`);
  }
  return model;
}

/**
 * One query per module. One element the reader cannot render fails the whole answer, so then the sections
 * are read one at a time, then UI flow by UI flow, then node by node inside a failing flow: only the
 * bad element is skipped, and it is named. A section other than screens and blocks that fails still fails the module.
 * A time-out never starts this: every smaller query loads the module again, so it would only add load.
 */
async function readModel(
  run: OmlRunner,
  file: string,
  onFallback: () => void
): Promise<{ model: ModuleModel; skipped: SkippedRead[] }> {
  const rethrowUnlessRenderError = (err: unknown): void => {
    if (!(err instanceof OsgraphToolError) || err instanceof ReaderTimeoutError) throw err;
  };
  try {
    return { model: await ask(run, file, MODULE_QUERY), skipped: [] };
  } catch (err) {
    rethrowUnlessRenderError(err);
  }
  onFallback();
  const model: ModuleModel = {};
  const skipped: SkippedRead[] = [];
  for (const [section, query] of PLAIN_SECTIONS) {
    Object.assign(model, { [section]: (await ask(run, file, `Root { ${query} }`))[section] });
  }
  for (const { section, screen, block } of FLOW_SECTIONS) {
    const flows = (await ask(run, file, flowNamesQuery(section, screen, block)))[section] ?? [];
    for (const flow of flows) {
      try {
        flow.Nodes = (await ask(run, file, oneFlowQuery(section, screen, block, flow.Name)))[section]?.[0]?.Nodes ?? [];
        continue;
      } catch (err) {
        rethrowUnlessRenderError(err);
      }
      const nodes = [];
      for (const node of flow.Nodes ?? []) {
        const kind = node.__typename === screen ? "Screen" : node.__typename === block ? "Block" : undefined;
        if (kind === undefined || node.Name === undefined) continue;
        try {
          const type = kind === "Screen" ? screen : block;
          const one = (await ask(run, file, flowNodeQuery(section, type, flow.Name, node.Name)))[section];
          nodes.push(...(one?.[0]?.Nodes ?? []).filter((n) => n.__typename === type));
        } catch (err) {
          rethrowUnlessRenderError(err);
          skipped.push({ kind, name: node.Name, reason: "TOOL_ERROR" });
        }
      }
      flow.Nodes = nodes;
    }
    model[section] = flows;
  }
  return { model, skipped };
}

export async function importOml(options: ImportOptions): Promise<ImportResult> {
  const { scope, outDir, rules, run } = options;
  const log = options.onProgress ?? ((): void => undefined);
  const inputDir = resolve(options.inputDir);
  if (options.liveGraphDir !== undefined && resolve(options.liveGraphDir) === resolve(outDir)) {
    throw new OsgraphToolError("CONFIG_INVALID", "--out must not be the live graph directory", {});
  }
  if (!existsSync(inputDir)) throw new OsgraphToolError("OML_INPUT_MISSING", `no such folder: ${inputDir}`, {});

  const version = (await run(["version"])) as { oml?: string; serviceStudio?: string };
  const omlVersion = String(version.oml ?? "unknown");
  const { readerFingerprint } = options;
  const studioVersion = typeof version.serviceStudio === "string" ? version.serviceStudio : undefined;
  const wanted = new Map(scope.modules.map((m) => [m.toLowerCase(), m]));
  const failed: ImportResult["failed"] = [];

  // identity comes from the header; a file name only narrows which headers are worth reading
  const found = new Map<
    string,
    Array<{ file: string; key: string | null; contentHash: string | null; moduleType: string }>
  >();
  const candidates = omlFiles(inputDir);
  const headers = await readHeaders(run, candidates, options.parallel ?? 4);
  for (const file of candidates) {
    const header = headers.get(file)!;
    if (header instanceof Error) {
      failed.push({ file: basename(file), message: header.message });
      continue;
    }
    const info = header.info!;
    const module = wanted.get(info.Name!.toLowerCase());
    if (module === undefined) continue;
    found.set(module, [
      ...(found.get(module) ?? []),
      {
        file,
        key: info.Key ?? null,
        contentHash: info.ContentHash ?? null,
        moduleType: header.ui ?? info.ESpaceType ?? "Unknown"
      }
    ]);
  }

  const duplicates = [...found]
    .filter(([, files]) => files.length > 1)
    .map(([module, files]) => ({ module, files: files.map((f) => f.file).sort() }));
  const missing = scope.modules.filter((m) => (found.get(m)?.length ?? 0) !== 1);
  const usable = scope.modules.filter((m) => found.get(m)?.length === 1);

  const previousPath = join(outDir, scope.name, "import.json");
  const record = existsSync(previousPath)
    ? (JSON.parse(readFileSync(previousPath, "utf8")) as {
        modules: ImportedModule[];
        omlVersion?: string;
        adapterSchema?: number;
      })
    : undefined;
  const previous = record?.modules ?? [];
  const before = new Map(previous.map((m) => [m.module, m.sha256]));
  const hashes = new Map(
    usable.map((m) => [m, createHash("sha256").update(readFileSync(found.get(m)![0].file)).digest("hex")])
  );
  // A module is current when its own saved capture was taken from this exact file by this reader and
  // layout. The code itself is rendered by Service Studio's own tool, so another Studio build is another
  // renderer: such a capture, or one too old to name its builds, is not stale but has to be checked below.
  // The record in import.json is written only when a whole run succeeds, so it cannot be the test: a run that
  // dies on one module would otherwise throw away every module it had finished.
  const sourcePath = (m: string): string => join(dirname(rawManifestPath(outDir, scope.name, m)), "source.json");
  const otherRenderer = new Map<string, string>();
  const renderedBy = new Map<string, string>();
  const isCurrent = (m: string): boolean => {
    if (!existsSync(rawManifestPath(outDir, scope.name, m)) || !existsSync(sourcePath(m))) return false;
    try {
      const s = JSON.parse(readFileSync(sourcePath(m), "utf8")) as Partial<CaptureSource>;
      if (s.sha256 !== hashes.get(m) || s.omlVersion !== omlVersion || s.adapterSchema !== ADAPTER_SCHEMA_VERSION) return false;
      if (readerFingerprint !== undefined && s.readerFingerprint !== undefined && s.readerFingerprint !== readerFingerprint) return false;
      const unnamed = s.studioVersion === undefined || (readerFingerprint !== undefined && s.readerFingerprint === undefined);
      if (studioVersion !== undefined && (unnamed || s.studioVersion !== studioVersion)) {
        otherRenderer.set(m, unnamed ? "unknown" : s.studioVersion!);
        renderedBy.set(m, s.renderedBy ?? s.studioVersion ?? "unknown");
      }
      return true;
    } catch {
      return false;
    }
  };
  const current = new Set(usable.filter(isCurrent));
  const stale = usable.filter((m) => !current.has(m));
  const added = stale.filter((m) => !before.has(m));
  const changed = stale.filter((m) => before.has(m));
  const base = {
    scope: scope.name,
    outDir,
    omlVersion,
    missing,
    duplicates,
    failed,
    added,
    changed,
    unchanged: current.size,
    rendererChecks: [] as RendererCheck[]
  };
  if (options.dryRun === true) {
    return { ...base, written: false, modules: [], ...NO_COUNTS };
  }

  const now = options.now ?? (() => new Date());
  const modules: ImportedModule[] = [];
  let done = 0;
  let failures = 0;
  const timedOut: string[] = [];
  // one line per module read, so a slow run shows where the time went
  const timingsPath = join(outDir, scope.name, "import-timings.jsonl");
  const timing = (line: object): void => {
    mkdirSync(dirname(timingsPath), { recursive: true });
    if (existsSync(timingsPath) && statSync(timingsPath).size > 1_000_000) writeFileSync(timingsPath, "");
    appendFileSync(timingsPath, `${JSON.stringify(line)}\n`, "utf8");
  };
  const writeSource = (module: string, renderedBy?: string): void =>
    writeFileAtomic(
      sourcePath(module),
      `${JSON.stringify({
        sha256: hashes.get(module)!,
        omlVersion,
        adapterSchema: ADAPTER_SCHEMA_VERSION,
        readerFingerprint,
        studioVersion,
        renderedBy
      } satisfies CaptureSource)}\n`
    );
  const scopeDir = join(outDir, scope.name);
  const cache = options.buildCache === false ? undefined : new BuildCache(outDir, scope.name);
  const saved = (m: string): ModuleBuild => {
    const raw = readRawModule(outDir, scope.name, m);
    return cache?.build(raw) ?? buildModule(raw);
  };
  /** Sampled modules: the digest of the saved capture, and whether the new read gave the same. */
  const sample = new Map<string, { from: string; digest: string; same?: boolean }>();

  const capture = async (module: string, lastTry: boolean): Promise<void> => {
    const { file, key, contentHash, moduleType } = found.get(module)![0];
    const sha256 = hashes.get(module)!;
    try {
      const cached = current.has(module);
      if (!cached) {
        const started = Date.now();
        const facts = { module, fileBytes: statSync(file).size, freeMemMB: Math.round(freemem() / 1048576), alone: lastTry };
        let fallback = false;
        const note = (outcome: string): void =>
          timing({ at: new Date(started).toISOString(), ...facts, ms: Date.now() - started, fallback, outcome });
        let read: Awaited<ReturnType<typeof readModel>>;
        try {
          read = await readModel(run, file, () => (fallback = true));
        } catch (err) {
          note(err instanceof ReaderTimeoutError ? "timeout" : "error");
          throw err;
        }
        note("ok");
        const content = {
          scope: scope.name,
          module,
          moduleType,
          moduleKey: key,
          moduleVersion: contentHash,
          capturedAt: now().toISOString(),
          ...read
        };
        const check = sample.get(module);
        if (check !== undefined) {
          // Compared, and a difference remembered, before the saved capture is replaced: a run that stops in
          // between must not leave the next one to sample only modules that happen to agree.
          const aside = join(scopeDir, "renderer-check");
          writeCapture({ graphDir: aside, ...content });
          check.same = buildDigest(buildModule(readRawModule(aside, scope.name, module))) === check.digest;
          if (!check.same) rememberDifferent(scopeDir, studioVersion!, check.from);
        }
        writeCapture({ graphDir: outDir, ...content });
        writeSource(module);
      }
      modules.push({ module, file, sha256, key, contentHash, cached });
    } catch (err) {
      if (err instanceof ReaderTimeoutError && !lastTry) {
        timedOut.push(module);
        log(`import-oml: ${module} timed out, to be read again on its own`);
        return;
      }
      failures++;
      failed.push({ file: basename(file), message: err instanceof Error ? err.message : String(err) });
      missing.push(module);
    }
    log(`import-oml: ${++done}/${usable.length} ${module}${failures > 0 ? ` (${failures} failed)` : ""}`);
  };
  // Largest file first, so a long read does not start last and run on alone. The order only affects timing:
  // results are put back in scope order below.
  const size = new Map(usable.map((m) => [m, statSync(found.get(m)![0].file).size]));
  const bySize = [...usable].sort((a, b) => size.get(b)! - size.get(a)!);
  const captureAll = async (names: string[]): Promise<void> => {
    await mapLimit(names, options.parallel ?? 4, (module) => capture(module, false));
    // one at a time: the usual cause is too many large modules loaded at once
    for (const module of timedOut.splice(0)) await capture(module, true);
  };

  const groups = new Map<string, string[]>();
  for (const [m, from] of otherRenderer) groups.set(from, [...(groups.get(from) ?? []), m]);
  const different = studioVersion === undefined ? new Set<string>() : knownDifferent(scopeDir, studioVersion);
  const waiting = new Set<string>();
  for (const [from, members] of groups) {
    const candidates: SampleCandidate[] = [];
    for (const m of members) {
      try {
        if (!different.has(from)) candidates.push({ module: m, bytes: size.get(m)!, features: saved(m).features });
      } catch {
        current.delete(m); // cannot be read back: taken again like any other
      }
    }
    const chosen = chooseSample(candidates);
    for (const m of chosen) sample.set(m, { from, digest: buildDigest(saved(m)) });
    for (const m of different.has(from) ? members : chosen) current.delete(m);
    for (const { module } of candidates) if (!sample.has(module)) waiting.add(module);
    log(
      `import-oml: ${members.length} capture(s) were rendered by Service Studio ${from}, this is ${studioVersion}: ` +
        (different.has(from) ? "known to differ, reading all again" : `reading ${chosen.length} again to compare`)
    );
  }
  await captureAll(bySize.filter((m) => !waiting.has(m)));
  if (groups.size > 0) rmSync(join(scopeDir, "renderer-check"), { recursive: true, force: true });
  for (const [from, members] of groups) {
    const sampled = [...sample].filter(([, c]) => c.from === from);
    const identical = !different.has(from) && sampled.every(([, c]) => c.same === true);
    const differing = sampled.filter(([, c]) => c.same === false).map(([m]) => m);
    base.rendererChecks.push({ from, to: studioVersion!, captures: members.length, sampled: sampled.length, identical, differing });
    if (!identical && !different.has(from)) {
      log(`import-oml: Service Studio ${from} and ${studioVersion} do not agree${differing.length > 0 ? ` (${differing.join(", ")})` : ""}: reading the other modules again`);
    }
    for (const m of members.filter((m) => waiting.has(m))) {
      if (identical) writeSource(m, renderedBy.get(m));
      else current.delete(m);
    }
  }
  if (waiting.size > 0) await captureAll(bySize.filter((m) => waiting.has(m)));

  const order = new Map(scope.modules.map((m, i) => [m, i]));
  let built: ReextractResult | undefined;
  for (let repaired = false; built === undefined; repaired = true) {
    modules.sort((a, b) => order.get(a.module)! - order.get(b.module)!);
    // missing input must not silently delete edges
    if (modules.length === 0 || (missing.length > 0 && options.allowPartial !== true)) {
      return { ...base, written: false, modules, ...NO_COUNTS };
    }
    try {
      built = reextractScope({
        scope,
        graphDir: outDir,
        snapshotPath: resolveScopeSnapshotPath(outDir, scope.name),
        rules,
        now,
        absent: missing,
        ...(options.buildCache === undefined ? {} : { buildCache: options.buildCache }),
        requireComplete: true
      });
    } catch (err) {
      if (!(err instanceof IncompleteCapturesError) || repaired) throw err;
      // A saved capture passed the quick check (right file, reader and layout) but cannot be read back:
      // take it again from the module file instead of building a graph without the module.
      const again = err.missing.map((m) => m.module);
      for (const module of again) {
        log(`import-oml: the saved capture of ${module} is unusable, reading the module again`);
        current.delete(module);
        modules.splice(modules.findIndex((m) => m.module === module), 1);
        done--;
      }
      changed.push(...again.filter((m) => !stale.includes(m)));
      base.unchanged -= again.filter((m) => !stale.includes(m)).length;
      await mapLimit(again, options.parallel ?? 4, (module) => capture(module, true));
    }
  }
  writeFileAtomic(
    previousPath,
    `${JSON.stringify({ source: "oml", omlVersion, readerFingerprint, studioVersion, adapterSchema: ADAPTER_SCHEMA_VERSION, missing, modules }, null, 2)}\n`
  );
  return {
    ...base,
    written: true,
    modules,
    nodeCount: built.nodeCount,
    edgeCount: built.edgeCount,
    violationCount: built.violationCount,
    flowActionCount: built.flowActionCount,
    flowNodeCount: built.flowNodeCount,
    unknownNodeCount: built.unknownNodeCount,
    parseErrorCount: built.parseErrorCount
  };
}

export function requireExecutable(path: string | undefined): string {
  if (path === undefined || path === "true" || !isAbsolute(path) || !existsSync(path)) {
    throw new OsgraphToolError("READER_MISSING", "--reader must be the absolute path of an existing executable", {});
  }
  return path;
}
