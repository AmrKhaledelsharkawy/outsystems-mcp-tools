/**
 * #68 accuracy regression gate.
 *
 * Keeps graph correctness from regressing on the offline path: raw captures in, `graph.json` and
 * `flows.json` out (`reextractScope`). Every case runs on one **synthetic** scope: no Service Studio,
 * no reader executable, no token, no network, no real module name.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildId } from "../src/extract/ids.js";
import { extractModule } from "../src/extract/extractor.js";
import type { ExtractedEdge, ModuleInput } from "../src/extract/types.js";
import { resolveScopeArtifactPaths, readGraphCompleteness } from "../src/graph/index.js";
import type { Snapshot } from "../src/graph/types.js";
import { loadLayerRules } from "../src/layers/rules.js";
import { reextractScope } from "../src/reextract.js";
import { captureModules, demoPortalModule, syntheticWideModule, syntheticXModule, type FakeModule } from "./rebuild.fake.js";

const rules = loadLayerRules();
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "osgraph-gate-"));
  dirs.push(d);
  return d;
}

const NOW = new Date("2026-11-01T00:00:00.000Z");
const now = (): Date => NOW;
const N = "OutSystems.Model.Logic.Nodes";

/* -------------------------------------------------------------------------------------------- */
/* Divergence reporting: the failure message names the artifact and the JSON path                */
/* -------------------------------------------------------------------------------------------- */

function firstDivergence(a: unknown, b: unknown, path = "$"): string | undefined {
  if (a === b) return undefined;
  if (Array.isArray(a) && Array.isArray(b)) {
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) {
      const d = firstDivergence(a[i], b[i], `${path}[${i}]`);
      if (d !== undefined) return d;
    }
    return undefined;
  }
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const k of keys) {
      const d = firstDivergence((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`);
      if (d !== undefined) return d;
    }
    return undefined;
  }
  return `${path}: ${JSON.stringify(a)?.slice(0, 120)} vs ${JSON.stringify(b)?.slice(0, 120)}`;
}

/** Throws a message naming the artifact, both producers and the first diverging JSON path. */
function assertIdentical(artifact: "graph.json" | "flows.json", labelA: string, textA: string, labelB: string, textB: string): void {
  if (textA === textB) return;
  let where: string;
  try {
    where = firstDivergence(JSON.parse(textA), JSON.parse(textB)) ?? "bytes differ but parsed JSON is equal (formatting)";
  } catch {
    where = "one side is not valid JSON";
  }
  throw new Error(`${artifact} diverges between ${labelA} and ${labelB} at ${where}`);
}

/* -------------------------------------------------------------------------------------------- */
/* The synthetic scope                                                                           */
/* -------------------------------------------------------------------------------------------- */

const producerText = (action: string): string =>
  [
    "(OutSystems.Model.IESpace eSpace) => {",
    `    /*** creating IServerAction '${action}' ***/`,
    `    var action = eSpace.CreateServerAction("${action}");`,
    `    var startNode = action.CreateNode<${N}.IStartNode>();`,
    `    var endNode = action.CreateNode<${N}.IEndNode>();`,
    "}"
  ].join("\n");

/** A consumer server action that calls `producer.<called>` through `References.Named`. */
const consumerText = (action: string, producer: string, called: string): string =>
  [
    "(OutSystems.Model.IESpace eSpace) => {",
    `    /*** creating IServerAction '${action}' ***/`,
    `    var action = eSpace.CreateServerAction("${action}");`,
    `    var startNode = action.CreateNode<${N}.IStartNode>();`,
    `    var producerRef = eSpace.References.Named("${producer}");`,
    `    var calledAction2 = producerRef.ServerActions.Named("${called}");`,
    `    var calledAction = action.CreateNode<${N}.IExecuteServerActionNode>("${called}");`,
    "    calledAction.Action = calledAction2;",
    `    var endNode = action.CreateNode<${N}.IEndNode>();`,
    "}"
  ].join("\n");

function actionModule(name: string, actions: Record<string, string>): FakeModule {
  const base = syntheticWideModule(1, name);
  const texts: Record<string, string> = {};
  for (const [action, text] of Object.entries(actions)) texts[`ServerAction/${action}`] = text;
  return {
    ...base,
    clientActions: [],
    serverActions: Object.keys(actions).map((n) => ({ Name: n, IsReferenced: false })),
    texts
  };
}

const PRODUCER = "prodmod";
const CONSUMER = "consmod";
const ACTION = "ProduceThing";
const sa = (module: string, name: string): string => buildId({ module, kind: "ServerAction", name });

/** The producer as it exists upstream: an action under `producerAction` (the original, a rename or nothing). */
function producerModule(producerAction: string | null): FakeModule {
  return actionModule(PRODUCER, producerAction === null ? {} : { [producerAction]: producerText(producerAction) });
}
/** The consumer always calls the ORIGINAL name: it was captured before any upstream rename. */
const consumerModule = (): FakeModule => actionModule(CONSUMER, { UseThing: consumerText("UseThing", PRODUCER, ACTION) });

const scope = { name: "gate", modules: ["demoportal", "x", PRODUCER, CONSUMER] };

/** `producerAction`: the producer's action name upstream, or `null` when it was deleted. */
function scopeModules(producerAction: string | null = ACTION): FakeModule[] {
  return [demoPortalModule({ referencedOnly: false }), syntheticXModule(), producerModule(producerAction), consumerModule()];
}

/* -------------------------------------------------------------------------------------------- */
/* Building a snapshot from captures                                                             */
/* -------------------------------------------------------------------------------------------- */

interface Artifacts {
  graph: string;
  flows: string;
  snapshot: Snapshot;
  graphDir: string;
}

function readArtifacts(graphDir: string): Artifacts {
  const paths = resolveScopeArtifactPaths(graphDir, scope.name);
  const graph = readFileSync(paths.graph, "utf8");
  return { graph, flows: readFileSync(paths.flows, "utf8"), snapshot: JSON.parse(graph) as Snapshot, graphDir };
}

function reextract(graphDir: string, modules = scope.modules): Artifacts {
  reextractScope({ scope: { name: scope.name, modules }, graphDir, snapshotPath: resolveScopeArtifactPaths(graphDir, scope.name).graph, rules, now });
  return readArtifacts(graphDir);
}

/** Captures the modules, then re-extracts. `skip` leaves elements out and records them as skipped reads. */
function build(modules: FakeModule[], skip: Array<{ module: string; kind: "ServerAction"; name: string }> = []): Artifacts {
  const graphDir = tmp();
  captureModules(graphDir, scope.name, modules, NOW.toISOString(), skip);
  return reextract(graphDir);
}

describe("gate: the same captures always produce byte-identical graph.json and flows.json", () => {
  it("on a synthetic scope with a producer, a consumer and flows", () => {
    const modules = scopeModules();
    const a = build(modules);
    const b = build(modules);
    assertIdentical("graph.json", "first run", a.graph, "second run", b.graph);
    assertIdentical("flows.json", "first run", a.flows, "second run", b.flows);
    // The scope is not trivially empty: there is real graph and flow content to compare.
    expect(a.snapshot.nodes.length).toBeGreaterThan(20);
    expect(JSON.parse(a.flows).flowNodeCount).toBeGreaterThan(0);
    expect(a.snapshot.links).toContainEqual(expect.objectContaining({ source: sa(CONSUMER, "UseThing"), target: sa(PRODUCER, ACTION) }));
  });

  it("names the diverging artifact and the JSON path when two outputs differ", () => {
    const a = build(scopeModules());
    const other = JSON.parse(a.graph) as { nodes: Array<{ label: string }> };
    other.nodes[0].label = "changed";
    expect(() => assertIdentical("graph.json", "a", a.graph, "b", JSON.stringify(other))).toThrow(/graph\.json diverges between a and b at \$\.nodes\[0\]\.label/);
  });
});

describe("gate: a producer deleted or renamed upstream yields an explicit placeholder", () => {
  const target = sa(PRODUCER, ACTION);

  it.each([
    ["renamed", "ProduceThingRenamed"],
    ["deleted", null]
  ] as const)("%s: the consumer's edge points at a counted placeholder", (_case, upstream) => {
    const a = build(scopeModules(upstream));
    const node = a.snapshot.nodes.find((n) => n.id === target);
    expect(node).toMatchObject({ kind: "ServerAction", module: PRODUCER, placeholder: true });
    expect(node?.external).toBeUndefined();
    expect(a.snapshot.graph.osgraph.placeholderCount).toBeGreaterThanOrEqual(1);
    expect(a.snapshot.links).toContainEqual(expect.objectContaining({ source: sa(CONSUMER, "UseThing"), target }));
    if (upstream !== null) {
      expect(a.snapshot.nodes.find((n) => n.id === sa(PRODUCER, upstream))?.placeholder).toBeUndefined();
    }
  });

  it("control: while the producer exists there is no placeholder for it", () => {
    const a = build(scopeModules());
    expect(a.snapshot.nodes.find((n) => n.id === target)?.placeholder).toBeUndefined();
    expect(a.snapshot.graph.osgraph.placeholderCount).toBe(a.snapshot.nodes.filter((n) => n.placeholder === true).length);
  });
});

describe("gate: skipped reads never make a module or scope look complete", () => {
  it("a skipped element is recorded with no node stubbed for it, and completeness says so", () => {
    const a = build(scopeModules(), [{ module: CONSUMER, kind: "ServerAction", name: "UseThing" }]);
    expect(a.snapshot.graph.osgraph.skipped).toContainEqual({ module: CONSUMER, kind: "ServerAction", name: "UseThing", reason: "TOOL_ERROR" });
    expect(a.snapshot.nodes.find((n) => n.id === sa(CONSUMER, "UseThing"))).toBeUndefined();
    const completeness = readGraphCompleteness(resolveScopeArtifactPaths(a.graphDir, scope.name).graph);
    expect(completeness.skippedCount).toBeGreaterThanOrEqual(1);
    expect(completeness.completenessUnknown).toBeUndefined();
  });

  it("an edge into a skipped producer element is dropped, not stubbed as a real node or placeholder", () => {
    const a = build(scopeModules(), [{ module: PRODUCER, kind: "ServerAction", name: ACTION }]);
    const id = sa(PRODUCER, ACTION);
    expect(a.snapshot.nodes.find((n) => n.id === id)).toBeUndefined();
    expect(a.snapshot.links.filter((l) => l.target === id)).toEqual([]);
    expect(a.snapshot.graph.osgraph.skipped).toContainEqual({ module: PRODUCER, kind: "ServerAction", name: ACTION, reason: "TOOL_ERROR" });
  });

  it("a module whose raw capture is missing is named by reextract and flows.json, never silently complete", () => {
    const a = build(scopeModules());
    rmSync(join(a.graphDir, scope.name, "raw", CONSUMER), { recursive: true, force: true });
    const result = reextractScope({
      scope,
      graphDir: a.graphDir,
      snapshotPath: resolveScopeArtifactPaths(a.graphDir, scope.name).graph,
      rules,
      now
    });
    expect(result.missingCaptures).toEqual([expect.objectContaining({ module: CONSUMER, code: "RAW_NOT_CAPTURED" })]);
    const flows = JSON.parse(readFileSync(resolveScopeArtifactPaths(a.graphDir, scope.name).flows, "utf8")) as {
      missingCaptures: Array<{ module: string }>;
      perModule: Array<{ module: string }>;
    };
    expect(flows.missingCaptures.map((m) => m.module)).toContain(CONSUMER);
    expect(flows.perModule.map((m) => m.module)).not.toContain(CONSUMER);
    const graph = JSON.parse(readFileSync(resolveScopeArtifactPaths(a.graphDir, scope.name).graph, "utf8")) as Snapshot;
    expect(graph.nodes.find((n) => n.id === sa(CONSUMER, "UseThing"))).toBeUndefined();
  });
});

/** One node "group": the lines the emitter prints for a node and the declarations it needs. */
const groups: string[][] = [
  [`var startNode = action.CreateNode<${N}.IStartNode>();`],
  [
    `var producerRef = eSpace.References.Named("${PRODUCER}");`,
    `var first2 = producerRef.ServerActions.Named("First");`,
    `var first = action.CreateNode<${N}.IExecuteServerActionNode>("First");`,
    "first.Action = first2;"
  ],
  [
    `var second2 = producerRef.ServerActions.Named("Second");`,
    `var second = action.CreateNode<${N}.IExecuteServerActionNode>("Second");`,
    "second.Action = second2;"
  ],
  [`var endNode = action.CreateNode<${N}.IEndNode>();`]
];

function permutedConsumer(order: number[]): string {
  return [
    "(OutSystems.Model.IESpace eSpace) => {",
    `    /*** creating IServerAction 'UseThing' ***/`,
    `    var action = eSpace.CreateServerAction("UseThing");`,
    ...order.flatMap((i) => groups[i].map((l) => `    ${l}`)),
    "}"
  ].join("\n");
}

function permutations(n: number): number[][] {
  const out: number[][] = [];
  const rec = (prefix: number[], rest: number[]): void => {
    if (rest.length === 0) out.push(prefix);
    for (const r of rest) rec([...prefix, r], rest.filter((x) => x !== r));
  };
  rec([], Array.from({ length: n }, (_, i) => i));
  return out;
}

describe("gate: edge resolution is invariant under node order (#60)", () => {
  const edgesOf = (order: number[]): ExtractedEdge[] => {
    const input: ModuleInput = {
      module: CONSUMER,
      moduleType: "Reactive",
      texts: { dataModel: "", structures: "", screens: [], blocks: [], clientActions: [], serverActions: [{ name: "UseThing", text: permutedConsumer(order) }] }
    };
    return extractModule(input).edges;
  };
  const baseline = edgesOf([0, 1, 2, 3]);

  it("the canonical order resolves both calls", () => {
    expect(baseline.map((e) => e.target)).toEqual(expect.arrayContaining([sa(PRODUCER, "First"), sa(PRODUCER, "Second")]));
  });

  it.each(permutations(groups.length).map((p) => [p.join(",")] as const))("extractor: permutation %s yields identical edges", (key) => {
    expect(edgesOf(key.split(",").map(Number))).toEqual(baseline);
  });

  it("end to end: every permutation yields a byte-identical graph.json", () => {
    const producer = actionModule(PRODUCER, { First: producerText("First"), Second: producerText("Second") });
    const buildOrder = (order: number[]): string => {
      const graphDir = tmp();
      const modules = [producer, actionModule(CONSUMER, { UseThing: permutedConsumer(order) })];
      captureModules(graphDir, scope.name, modules, NOW.toISOString());
      return reextract(graphDir, [PRODUCER, CONSUMER]).graph;
    };
    const reference = buildOrder([0, 1, 2, 3]);
    expect(JSON.parse(reference).links.map((l: { target: string }) => l.target)).toEqual(
      expect.arrayContaining([sa(PRODUCER, "First"), sa(PRODUCER, "Second")])
    );
    for (const order of permutations(groups.length)) {
      assertIdentical("graph.json", "canonical order", reference, `order ${order.join(",")}`, buildOrder(order));
    }
  });
});
