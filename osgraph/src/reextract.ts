/**
 * Offline re-extraction (F4; ADR-0012): rebuild `graph.json` and `flows.json` for one scope from
 * the persisted raw texts, with **no Service Studio, no session token and no network**.
 *
 * This is the payoff of F0. A live rebuild of the 38-module scope costs ≈3–5 hours (ADR-0011's
 * corrected figure); re-running the extractor and the flow parser over the texts it already fetched
 * costs seconds. Every change to `src/extract` or `src/flows` can therefore be validated against
 * the real portal's texts without touching the portal.
 *
 * The contract it is tested against: for the same capture, the `snapshot` this writes is **byte-
 * identical** to the one a live rebuild wrote. Only `meta.json`'s clock fields may differ, which is
 * why `now` is injectable.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { BuildCache, buildModule, type ModuleBuild } from "./buildCache.js";
import { addSettings, type SettingsFile, type TextOwner } from "./extract/settings.js";
import { assembleFlows, flowsPath as flowsPathOf, type FlowsArtifact } from "./flows/index.js";
import { buildSnapshot, writeFileAtomic, writeSnapshot } from "./graph/index.js";
import { assignLayer } from "./layers/assign.js";
import { listViolations } from "./layers/violations.js";
import type { LayerRules } from "./layers/rules.js";
import { readRawModule, RawCaptureError, type RawManifest, type RawModuleCapture } from "./rebuild/raw.js";
import type { ScopeDefinition } from "./scopes/store.js";
import { OsgraphToolError } from "./errors.js";

export interface ReextractOptions {
  scope: ScopeDefinition;
  /** Where `raw/`, `graph.json` and `flows.json` live. */
  graphDir: string;
  snapshotPath: string;
  rules: LayerRules;
  now?: () => Date;
  /** Injectable for tests; defaults to reading `raw/` from disk. */
  readCapture?: (graphDir: string, scope: string, module: string) => RawModuleCapture;
  onProgress?: (line: string) => void;
  /** Scope modules the caller already knows it has no data for. Recorded as missing, never read. */
  absent?: string[];
  /** Throw `IncompleteCapturesError`, before anything is written, when any other module has no usable capture. */
  requireComplete?: boolean;
  /** `false` computes every module again and neither reads nor writes `<scope>/build-cache/`. */
  buildCache?: boolean;
}

export class IncompleteCapturesError extends OsgraphToolError {
  constructor(
    scope: string,
    readonly missing: FlowsArtifact["missingCaptures"]
  ) {
    super("CAPTURES_INCOMPLETE", `scope '${scope}': no usable raw capture for ${missing.map((m) => m.module).join(", ")}`, {
      scope,
      missingCaptures: missing
    });
  }
}

export interface ReextractResult {
  scope: string;
  snapshotPath: string;
  flowsPath: string;
  modules: Array<{
    module: string;
    capturedAt: string;
    textCount: number;
    nodeCount: number;
    edgeCount: number;
    skippedCount: number;
    flowActionCount: number;
    flowNodeCount: number;
    unknownNodeCount: number;
    parseErrorCount: number;
  }>;
  nodeCount: number;
  edgeCount: number;
  violationCount: number;
  flowActionCount: number;
  flowNodeCount: number;
  unknownNodeCount: number;
  unknownNodeTypes: string[];
  parseErrorCount: number;
  /** Scope modules with no usable raw capture. Never silently skipped. */
  missingCaptures: FlowsArtifact["missingCaptures"];
  /** Modules reused from and added to the build cache; both 0 when it is off. */
  buildCache: { hits: number; misses: number };
  durationMs: number;
}

/**
 * Runs the offline pass. Throws `FLOWS_NOT_BUILT` when **no** scope module has a usable capture —
 * there is nothing to extract and writing an empty snapshot over a good one would be the exact
 * silent-wrong-answer failure ADR-0011 forbids. A scope that is only *partly* captured still writes,
 * with every missing module named in `missingCaptures` and in `meta.json`, so no reader of the snapshot
 * can take it for a complete one. `requireComplete` refuses instead.
 */
export function reextractScope(options: ReextractOptions): ReextractResult {
  const { scope, graphDir, snapshotPath, rules } = options;
  const now = options.now ?? (() => new Date());
  const log = options.onProgress ?? ((): void => undefined);
  const startedAt = Date.now();
  const read = options.readCapture ?? readRawModule;

  const cache = options.buildCache === false ? undefined : new BuildCache(graphDir, scope.name);
  const built: Array<{ manifest: RawManifest; build: ModuleBuild }> = [];
  const settings = new Map<string, SettingsFile>();
  const owners = new Map<string, TextOwner[]>();
  const missing: FlowsArtifact["missingCaptures"] = [];

  const seen = new Set<string>();
  for (const name of options.absent ?? []) {
    seen.add(name.toLowerCase());
    missing.push({ module: name, code: "NOT_IMPORTED", message: "the import had no usable file or read for this module" });
  }
  for (const name of scope.modules) {
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    let capture: RawModuleCapture;
    try {
      capture = read(graphDir, scope.name, name);
    } catch (err) {
      missing.push({
        module: name,
        code: err instanceof RawCaptureError ? err.code : "RAW_READ_FAILED",
        message: err instanceof Error ? err.message : String(err)
      });
      log(`reextract: ${name}: no usable raw capture, skipped`);
      continue;
    }
    const build = cache?.build(capture) ?? buildModule(capture);
    const { extracted } = build;
    built.push({ manifest: capture.manifest, build });
    if (build.settings !== null) settings.set(extracted.module, build.settings);
    owners.set(extracted.module, build.owners);
    log(
      `reextract: ${extracted.module}: ${capture.texts.length} texts, ` +
        `${extracted.nodes.length} nodes, ${extracted.edges.length} edges`
    );
  }
  const extracted = built.map((m) => m.build.extracted);

  const unusable = missing.slice(options.absent?.length ?? 0);
  if (options.requireComplete === true && unusable.length > 0) throw new IncompleteCapturesError(scope.name, unusable);

  if (extracted.length === 0) {
    throw new OsgraphToolError(
      "FLOWS_NOT_BUILT",
      `scope '${scope.name}': no module has a usable raw capture under ${graphDir}, so there is nothing ` +
        `to re-extract and the existing snapshot is left untouched. Run a rebuild (needs Service Studio) ` +
        `to capture the texts first.`,
      { scope: scope.name, graphDir, missingCaptures: missing }
    );
  }

  addSettings(extracted, settings, owners);
  const graph = buildSnapshot({
    scopeName: scope.name,
    modules: extracted,
    layerAssign: (m) => assignLayer(m, rules),
    now: now()
  });
  // #69: a capture taken with a kind switched off says so in its manifest; the snapshot built from it
  // must carry the same note a live rebuild would have written, so partial never looks complete.
  const skippedKinds = [...new Set(built.flatMap((m) => m.manifest.skippedKinds ?? []))].sort();
  if (skippedKinds.length > 0) graph.meta.skippedKinds = skippedKinds;
  if (missing.length > 0) graph.meta.missingModules = missing.map((m) => m.module).sort();
  mkdirSync(dirname(snapshotPath), { recursive: true });
  writeSnapshot(snapshotPath, graph.snapshot, graph.meta);

  const { totals, content } = assembleFlows({
    scope: scope.name,
    builtAt: now().toISOString(),
    graphRebuiltAt: graph.meta.rebuiltAt,
    modules: built.map((m) => ({ capturedAt: m.manifest.capturedAt, summary: m.build.flows, part: m.build.flowsPart })),
    missingCaptures: missing
  });
  const flowsPath = flowsPathOf(snapshotPath);
  writeFileAtomic(flowsPath, content);
  cache?.prune();

  const report = listViolations(graph.snapshot, rules);
  return {
    scope: scope.name,
    snapshotPath,
    flowsPath,
    modules: built.map(({ manifest, build }) => ({
      module: manifest.module,
      capturedAt: manifest.capturedAt,
      textCount: manifest.texts.length,
      nodeCount: build.extracted.nodes.length,
      edgeCount: build.extracted.edges.length,
      skippedCount: build.extracted.skipped.length,
      flowActionCount: build.flows.flowActionCount,
      flowNodeCount: build.flows.flowNodeCount,
      unknownNodeCount: build.flows.unknownNodeCount,
      parseErrorCount: build.flows.parseErrorCount
    })),
    nodeCount: graph.snapshot.nodes.length,
    edgeCount: graph.snapshot.links.length,
    violationCount: report.violations.length,
    flowActionCount: totals.flowActionCount,
    flowNodeCount: totals.flowNodeCount,
    unknownNodeCount: totals.unknownNodeCount,
    unknownNodeTypes: totals.unknownNodeTypes,
    parseErrorCount: totals.parseErrorCount,
    missingCaptures: missing,
    buildCache: { hits: cache?.hits ?? 0, misses: cache?.misses ?? 0 },
    durationMs: Date.now() - startedAt
  };
}
