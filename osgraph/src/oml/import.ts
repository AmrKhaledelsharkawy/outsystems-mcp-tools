/**
 * `osgraph import-oml`: builds a scope's graph.json and flows.json from local .oml files through a
 * user-supplied model-reader executable. Read commands only (`version`, `inspect --header`, `query`),
 * argument arrays, no shell. Writes under its own graph directory: live captures are never touched.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { resolveScopeSnapshotPath, writeFileAtomic } from "../graph/index.js";
import type { LayerRules } from "../layers/rules.js";
import { rawManifestPath } from "../rebuild/raw.js";
import { reextractScope } from "../reextract.js";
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

const OML_TIMEOUT_MS = 300_000;
const OML_MAX_BYTES = 400 * 1024 * 1024;

export type OmlRunner = (args: string[]) => Promise<unknown>;

/** Runs the pinned executable and parses its JSON. A non-zero exit with JSON on stdout is returned. */
export function createOmlRunner(executable: string): OmlRunner {
  return (args) =>
    new Promise((done, reject) => {
      execFile(
        executable,
        args,
        { timeout: OML_TIMEOUT_MS, maxBuffer: OML_MAX_BYTES, windowsHide: true, shell: false },
        (error, stdout, stderr) => {
          try {
            done(JSON.parse(stdout));
          } catch {
            reject(
              new OsgraphToolError(
                "READER_FAILED",
                `reader ${args[0]} failed: ${error?.killed ? "timed out" : stderr.trim().slice(0, 400) || "no JSON output"}`,
                { args: args.slice(0, 2) }
              )
            );
          }
        }
      );
    });
}

export interface ImportOptions {
  scope: { name: string; modules: string[] };
  inputDir: string;
  /** Graph directory to write into (`<outDir>/<scope>/`); must not be the live one. */
  outDir: string;
  liveGraphDir?: string;
  rules: LayerRules;
  run: OmlRunner;
  dryRun?: boolean;
  /** Write a graph although scope modules have no usable file. */
  allowPartial?: boolean;
  parallel?: number;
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

async function ask(run: OmlRunner, file: string, query: string): Promise<ModuleModel> {
  const answer = (await run(["query", file, query, "--max-chars", "300000000", "--limit", "1000000"])) as {
    data?: { Root?: ModuleModel };
    error?: string;
    cut?: unknown[];
  };
  const model = answer.data?.Root;
  // a shortened answer would read as elements that do not exist
  if (model === undefined || (answer.cut?.length ?? 0) > 0) {
    throw new OsgraphToolError("READER_FAILED", `query: ${answer.error ?? "incomplete answer"}`, {});
  }
  return model;
}

/**
 * One query per module. One element the reader cannot render fails the whole answer, so then the sections
 * are read one at a time, then UI flow by UI flow, then node by node inside a failing flow: only the
 * bad element is skipped, and it is named. A section other than screens and blocks that fails still fails the module.
 */
async function readModel(run: OmlRunner, file: string): Promise<{ model: ModuleModel; skipped: SkippedRead[] }> {
  try {
    return { model: await ask(run, file, MODULE_QUERY), skipped: [] };
  } catch (err) {
    if (!(err instanceof OsgraphToolError)) throw err;
  }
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
        if (!(err instanceof OsgraphToolError)) throw err;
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
          if (!(err instanceof OsgraphToolError)) throw err;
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

  const omlVersion = String(((await run(["version"])) as { oml?: string }).oml ?? "unknown");
  const wanted = new Map(scope.modules.map((m) => [m.toLowerCase(), m]));
  const failed: ImportResult["failed"] = [];

  // identity comes from the header; a file name only narrows which headers are worth reading
  const found = new Map<
    string,
    Array<{ file: string; key: string | null; contentHash: string | null; moduleType: string }>
  >();
  const candidates = omlFiles(inputDir);
  await mapLimit(candidates, options.parallel ?? 4, async (file) => {
    try {
      // one file answers with an object, several with an array
      const header = [await run(["inspect", "--header", file])].flat() as Array<{
        info?: { Name?: string; Key?: string; ContentHash?: string; ESpaceType?: string };
        ui?: string;
      }>;
      const info = header[0]?.info;
      if (info?.Name === undefined) throw new Error("header has no module name");
      const module = wanted.get(info.Name.toLowerCase());
      if (module === undefined) return;
      found.set(module, [
        ...(found.get(module) ?? []),
        {
          file,
          key: info.Key ?? null,
          contentHash: info.ContentHash ?? null,
          moduleType: header[0]?.ui ?? info.ESpaceType ?? "Unknown"
        }
      ]);
    } catch (err) {
      failed.push({ file: basename(file), message: err instanceof Error ? err.message : String(err) });
    }
  });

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
  // layout. The record in import.json is written only when a whole run succeeds, so it cannot be the
  // test: a run that dies on one module would otherwise throw away every module it had finished.
  const sourcePath = (m: string): string => join(dirname(rawManifestPath(outDir, scope.name, m)), "source.json");
  const isCurrent = (m: string): boolean => {
    if (!existsSync(rawManifestPath(outDir, scope.name, m)) || !existsSync(sourcePath(m))) return false;
    try {
      const s = JSON.parse(readFileSync(sourcePath(m), "utf8")) as { sha256?: string; omlVersion?: string; adapterSchema?: number };
      return s.sha256 === hashes.get(m) && s.omlVersion === omlVersion && s.adapterSchema === ADAPTER_SCHEMA_VERSION;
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
    unchanged: current.size
  };
  if (options.dryRun === true) {
    return { ...base, written: false, modules: [], ...NO_COUNTS };
  }

  const now = options.now ?? (() => new Date());
  const modules: ImportedModule[] = [];
  let done = 0;
  await mapLimit(usable, options.parallel ?? 4, async (module) => {
    const { file, key, contentHash, moduleType } = found.get(module)![0];
    const sha256 = hashes.get(module)!;
    try {
      const cached = current.has(module);
      if (!cached) {
        writeCapture({
          graphDir: outDir,
          scope: scope.name,
          module,
          moduleType,
          moduleKey: key,
          moduleVersion: contentHash,
          capturedAt: now().toISOString(),
          ...(await readModel(run, file))
        });
        writeFileSync(
          sourcePath(module),
          `${JSON.stringify({ sha256, omlVersion, adapterSchema: ADAPTER_SCHEMA_VERSION })}\n`,
          "utf8"
        );
      }
      modules.push({ module, file, sha256, key, contentHash, cached });
    } catch (err) {
      failed.push({ file: basename(file), message: err instanceof Error ? err.message : String(err) });
      missing.push(module);
    }
    log(`import-oml: ${++done}/${usable.length} ${module}`);
  });

  const order = new Map(scope.modules.map((m, i) => [m, i]));
  modules.sort((a, b) => order.get(a.module)! - order.get(b.module)!);

  // missing input must not silently delete edges
  if (modules.length === 0 || (missing.length > 0 && options.allowPartial !== true)) {
    return { ...base, written: false, modules, ...NO_COUNTS };
  }
  const built = reextractScope({
    scope: { name: scope.name, modules: modules.map((m) => m.module) },
    graphDir: outDir,
    snapshotPath: resolveScopeSnapshotPath(outDir, scope.name),
    rules,
    now
  });
  writeFileAtomic(
    previousPath,
    `${JSON.stringify({ source: "oml", omlVersion, adapterSchema: ADAPTER_SCHEMA_VERSION, missing, modules }, null, 2)}\n`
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
