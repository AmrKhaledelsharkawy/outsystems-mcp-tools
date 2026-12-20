/**
 * `osgraph import-oml`: builds a scope's graph.json from local .oml files through a user-supplied
 * `oml` executable. Read commands only (`version`, `inspect`, `describe`), argument arrays, no shell.
 * Writes to its own directory: the live snapshot and raw/ captures are never touched.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { buildSnapshot, writeFileAtomic, writeSnapshot } from "../graph/index.js";
import { assignLayer } from "../layers/assign.js";
import type { LayerRules } from "../layers/rules.js";
import { listViolations } from "../layers/violations.js";
import { OsgraphToolError } from "../servicestudio/types.js";
import {
  describable,
  mapModule,
  type MappedModule,
  type OmlDescription,
  type OmlInventory,
  type OmlReference
} from "./map.js";

/** Bump when `map.ts` changes what it produces: it invalidates the per-module cache. */
export const ADAPTER_SCHEMA_VERSION = 4;
const DESCRIBE_CHUNK = 20;
const OML_TIMEOUT_MS = 120_000;
const OML_MAX_BYTES = 128 * 1024 * 1024;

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
  outDir: string;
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
  nodes: number;
  edges: number;
  skipped: number;
  gaps: string[];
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
}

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

async function extractFile(run: OmlRunner, file: string, module: string): Promise<MappedModule> {
  const inventory = (await run(["inspect", file, "--own"])) as OmlInventory;
  const references = ((await run(["inspect", file, "--only", "references"])) as { references?: OmlReference[] })
    .references;
  const paths = describable(inventory)
    .map((e) => e.path)
    .filter((p) => p !== "");
  const descriptions = new Map<string, OmlDescription>();
  for (let i = 0; i < paths.length; i += DESCRIBE_CHUNK) {
    const chunk = paths.slice(i, i + DESCRIBE_CHUNK);
    const out = await run(["describe", file, ...chunk, "--depth", "0"]);
    const list = (Array.isArray(out) ? out : [out]) as OmlDescription[];
    // one answer per path, in order; anything else means the chunk failed as a whole
    if (list.length === chunk.length) {
      chunk.forEach((path, n) => descriptions.set(path, list[n]));
      continue;
    }
    for (const path of chunk) descriptions.set(path, (await run(["describe", file, path, "--depth", "0"])) as OmlDescription);
  }
  return mapModule({ module, inventory, references: references ?? [], descriptions });
}

export async function importOml(options: ImportOptions): Promise<ImportResult> {
  const { scope, outDir, rules, run } = options;
  const log = options.onProgress ?? ((): void => undefined);
  const inputDir = resolve(options.inputDir);
  if (!existsSync(inputDir)) throw new OsgraphToolError("OML_INPUT_MISSING", `no such folder: ${inputDir}`, {});

  const omlVersion = String(((await run(["version"])) as { oml?: string }).oml ?? "unknown");
  const wanted = new Map(scope.modules.map((m) => [m.toLowerCase(), m]));
  const failed: ImportResult["failed"] = [];

  // identity comes from the header; a file name only narrows which headers are worth reading
  const found = new Map<string, Array<{ file: string; key: string | null; contentHash: string | null }>>();
  const candidates = omlFiles(inputDir);
  await mapLimit(candidates, options.parallel ?? 4, async (file) => {
    try {
      // one file answers with an object, several with an array
      const header = [await run(["inspect", "--header", file])].flat() as Array<{
        info?: { Name?: string; Key?: string; ContentHash?: string };
      }>;
      const info = header[0]?.info;
      if (info?.Name === undefined) throw new Error("header has no module name");
      const module = wanted.get(info.Name.toLowerCase());
      if (module === undefined) return;
      found.set(module, [
        ...(found.get(module) ?? []),
        { file, key: info.Key ?? null, contentHash: info.ContentHash ?? null }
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

  const previousPath = join(outDir, "import.json");
  const previous = existsSync(previousPath)
    ? (JSON.parse(readFileSync(previousPath, "utf8")) as { modules: ImportedModule[] }).modules
    : [];
  const before = new Map(previous.map((m) => [m.module, m.sha256]));
  const hashes = new Map(
    usable.map((m) => [m, createHash("sha256").update(readFileSync(found.get(m)![0].file)).digest("hex")])
  );
  const added = usable.filter((m) => !before.has(m));
  const changed = usable.filter((m) => before.has(m) && before.get(m) !== hashes.get(m));
  const base = {
    scope: scope.name,
    outDir,
    omlVersion,
    missing,
    duplicates,
    failed,
    added,
    changed,
    unchanged: usable.length - added.length - changed.length
  };
  if (options.dryRun === true) {
    return { ...base, written: false, modules: [], nodeCount: 0, edgeCount: 0, violationCount: 0 };
  }

  const cacheDir = join(outDir, "cache");
  mkdirSync(cacheDir, { recursive: true });
  const extracted: MappedModule[] = [];
  const modules: ImportedModule[] = [];
  let done = 0;
  await mapLimit(usable, options.parallel ?? 4, async (module) => {
    const { file, key, contentHash } = found.get(module)![0];
    const sha256 = hashes.get(module)!;
    const cacheKey = createHash("sha256").update(`${module}\n${sha256}\n${omlVersion}\n${ADAPTER_SCHEMA_VERSION}`);
    const cachePath = join(cacheDir, `${cacheKey.digest("hex")}.json`);
    try {
      const cached = existsSync(cachePath);
      const result = cached
        ? (JSON.parse(readFileSync(cachePath, "utf8")) as MappedModule)
        : await extractFile(run, file, module);
      if (!cached) writeFileAtomic(cachePath, JSON.stringify(result));
      extracted.push(result);
      modules.push({
        module,
        file,
        sha256,
        key,
        contentHash,
        nodes: result.nodes.length,
        edges: result.edges.length,
        skipped: result.skipped.length,
        gaps: result.gaps,
        cached
      });
    } catch (err) {
      failed.push({ file: basename(file), message: err instanceof Error ? err.message : String(err) });
      missing.push(module);
    }
    log(`import-oml: ${++done}/${usable.length} ${module}`);
  });

  const order = new Map(scope.modules.map((m, i) => [m, i]));
  extracted.sort((a, b) => order.get(a.module)! - order.get(b.module)!);
  modules.sort((a, b) => order.get(a.module)! - order.get(b.module)!);

  // missing input must not silently delete edges
  if (extracted.length === 0 || (missing.length > 0 && options.allowPartial !== true)) {
    return { ...base, written: false, modules, nodeCount: 0, edgeCount: 0, violationCount: 0 };
  }
  const built = buildSnapshot({
    scopeName: scope.name,
    modules: extracted,
    layerAssign: (m) => assignLayer(m, rules),
    now: (options.now ?? (() => new Date()))()
  });
  writeSnapshot(join(outDir, "graph.json"), built.snapshot, built.meta);
  writeFileAtomic(
    previousPath,
    `${JSON.stringify(
      { source: "oml", experimental: "graph only, no flows", omlVersion, adapterSchema: ADAPTER_SCHEMA_VERSION, missing, modules },
      null,
      2
    )}\n`
  );
  return {
    ...base,
    written: true,
    modules,
    nodeCount: built.snapshot.nodes.length,
    edgeCount: built.snapshot.links.length,
    violationCount: listViolations(built.snapshot, rules).violations.length
  };
}

export function requireExecutable(path: string | undefined): string {
  if (path === undefined || path === "true" || !isAbsolute(path) || !existsSync(path)) {
    throw new OsgraphToolError("READER_MISSING", "--reader must be the absolute path of an existing executable", {});
  }
  return path;
}
