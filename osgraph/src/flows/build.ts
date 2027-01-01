/**
 * Builds the `flows.json` artifact from persisted raw captures (F4; ADR-0012).
 *
 * This is the **only** path that produces flow data. A finalizing staged rebuild, an all-at-once
 * rebuild and the offline `reextract` command all come through here, reading `raw/` back from disk
 * rather than using whatever extraction happens to be in memory. That is what makes "`reextract`
 * reproduces a live rebuild" true by construction instead of by test: there is no second
 * implementation to drift from the first.
 *
 * Pure: no token, no Service Studio, no clock of its own (`builtAt` is passed in), so two builds over the
 * same capture are byte-identical. The artifact is assembled from one rendered part per module, because a
 * part depends on that module's capture alone and can be reused (ADR-0019).
 */
import type { ElementKind } from "../extract/types.js";
import { isUnknownNodeType } from "./nodeKinds.js";
import { parseElementFlows } from "./parse.js";
import { canonicalJson } from "../graph/io.js";
import type { RawManifestEntry, RawModuleCapture } from "../rebuild/raw.js";
import type { Binding, FlowAction, FlowParseError, ModuleFlows } from "./types.js";

/** Bumped when `FlowsArtifact`'s shape changes incompatibly; an older artifact is treated as stale. */
export const FLOWS_SCHEMA_VERSION = 1;

/** Manifest `kind` → the element kind the parser needs. Entity/Structure texts carry no flows. */
function elementKindFor(entry: RawManifestEntry): ElementKind | undefined {
  switch (entry.kind) {
    case "Screen":
    case "Block":
    case "ClientAction":
    case "ServerAction":
    case "RestMethod":
    case "ConsumedRestMethod":
      return entry.kind;
    default:
      return undefined;
  }
}

export interface ModuleFlowsSummary {
  module: string;
  /** From the raw manifest, so the artifact says how old the data behind it is (cf. `stageAge`). */
  capturedAt: string;
  flowActionCount: number;
  flowNodeCount: number;
  bindingCount: number;
  unknownNodeCount: number;
  parseErrorCount: number;
}

export interface FlowsArtifact {
  schemaVersion: number;
  scope: string;
  /** ISO-8601, supplied by the caller. */
  builtAt: string;
  /**
   * The `meta.json` `rebuiltAt` of the snapshot this was built beside, or null when none existed.
   * The staleness check compares this for **equality** with the current `rebuiltAt`, not for order:
   * file mtimes do not survive copying a `.osgraph` directory between machines, and "equal to the
   * snapshot it was built with" is the property the query tools actually need.
   */
  graphRebuiltAt: string | null;
  flowActionCount: number;
  flowNodeCount: number;
  bindingCount: number;
  unknownNodeCount: number;
  parseErrorCount: number;
  /** Distinct `Unknown:*` node types across the scope, sorted. Empty is the DoD's target. */
  unknownNodeTypes: string[];
  perModule: ModuleFlowsSummary[];
  /** Modules whose raw capture was absent or unusable, with the reason. Never silently omitted. */
  missingCaptures: Array<{ module: string; code: string; message: string }>;
  modules: ModuleFlows[];
}

/** Parses every flow-bearing text of one captured module. */
export function buildModuleFlows(capture: RawModuleCapture): ModuleFlows {
  const module = capture.manifest.module;
  const actions: FlowAction[] = [];
  const bindings: Binding[] = [];
  const parseErrors: Array<FlowParseError & { element: string }> = [];
  const unknownNodeTypes = new Set<string>();

  for (const entry of capture.texts) {
    const kind = elementKindFor(entry);
    if (kind === undefined || entry.name === undefined) continue;
    const parsed = parseElementFlows(
      entry.text,
      {
      module,
      kind,
      name: entry.name,
      ...(entry.uiFlow !== undefined ? { uiFlow: entry.uiFlow } : {})
      }
    );
    actions.push(...parsed.actions);
    bindings.push(...parsed.bindings);
    for (const t of parsed.unknownNodeTypes) unknownNodeTypes.add(t);
    for (const e of parsed.parseErrors) parseErrors.push({ ...e, element: parsed.element.id });
  }

  const flowNodeCount = actions.reduce((n, a) => n + a.nodes.length, 0);
  const unknownNodeCount = actions.reduce(
    (n, a) => n + a.nodes.filter((node) => isUnknownNodeType(node.type)).length,
    0
  );
  return {
    module,
    actions,
    bindings,
    flowActionCount: actions.length,
    flowNodeCount,
    unknownNodeCount,
    unknownNodeTypes: [...unknownNodeTypes].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    parseErrors
  };
}

/** What the artifact's totals need to know about one module's flows. */
export type FlowsPartSummary = Omit<ModuleFlowsSummary, "capturedAt"> & { unknownNodeTypes: string[] };

export function summarizeModuleFlows(flows: ModuleFlows): FlowsPartSummary {
  return {
    module: flows.module,
    flowActionCount: flows.flowActionCount,
    flowNodeCount: flows.flowNodeCount,
    bindingCount: flows.bindings.length,
    unknownNodeCount: flows.unknownNodeCount,
    parseErrorCount: flows.parseErrors.length,
    unknownNodeTypes: flows.unknownNodeTypes
  };
}

/** One element of the artifact's `modules`, indented for its place there. A JSON string holds no raw line break. */
export function moduleFlowsPart(flows: ModuleFlows): Buffer {
  return Buffer.from(canonicalJson(flows).trimEnd().replaceAll("\n", "\n    "), "utf8");
}

export interface AssembleFlowsOptions {
  scope: string;
  builtAt: string;
  graphRebuiltAt: string | null;
  /**
   * In the order they should appear, which must be the **scope's** order so two builds of one capture
   * produce byte-identical artifacts.
   */
  modules: Array<{ capturedAt: string; summary: FlowsPartSummary; part: Buffer }>;
  /**
   * Modules with no usable raw capture. They contribute nothing and are named: the artifact must never look
   * complete when it is not, and `getFlow` on such a module then reports a gap rather than "no flows".
   */
  missingCaptures: FlowsArtifact["missingCaptures"];
}

/** The artifact without its `modules`, and the whole file as pieces equal to `canonicalJson(artifact)`. */
export function assembleFlows(options: AssembleFlowsOptions): { totals: Omit<FlowsArtifact, "modules">; content: Array<string | Buffer> } {
  const { modules } = options;
  const sum = (pick: (m: FlowsPartSummary) => number): number => modules.reduce((n, m) => n + pick(m.summary), 0);
  const totals: Omit<FlowsArtifact, "modules"> = {
    schemaVersion: FLOWS_SCHEMA_VERSION,
    scope: options.scope,
    builtAt: options.builtAt,
    graphRebuiltAt: options.graphRebuiltAt,
    flowActionCount: sum((m) => m.flowActionCount),
    flowNodeCount: sum((m) => m.flowNodeCount),
    bindingCount: sum((m) => m.bindingCount),
    unknownNodeCount: sum((m) => m.unknownNodeCount),
    parseErrorCount: sum((m) => m.parseErrorCount),
    unknownNodeTypes: [...new Set(modules.flatMap((m) => m.summary.unknownNodeTypes))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    perModule: modules.map(({ capturedAt, summary }) => {
      const { unknownNodeTypes: _types, ...counts } = summary;
      void _types;
      return { ...counts, capturedAt };
    }),
    missingCaptures: options.missingCaptures
  };
  const empty = canonicalJson({ ...totals, modules: [] });
  if (modules.length === 0) return { totals, content: [empty] };
  // Two spaces of indent and no quote before it: only the top-level key can match.
  const slot = '\n  "modules": [';
  const at = empty.indexOf(`${slot}]`) + slot.length;
  const content: Array<string | Buffer> = [empty.slice(0, at)];
  modules.forEach(({ part }, i) => content.push(i === 0 ? "\n    " : ",\n    ", part));
  content.push(`\n  ${empty.slice(at)}`);
  return { totals, content };
}
