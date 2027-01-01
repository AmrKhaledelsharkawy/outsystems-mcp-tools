/** What counts as the same content across two reads of one file, and what counts as a construct. In memory, synthetic. */
import { describe, expect, it } from "vitest";
import type { FlowAction, ModuleFlows } from "../src/flows/types.js";
import type { ExtractedModule } from "../src/extract/types.js";
import { contentDigest, moduleFeatures } from "../src/moduleFacts.js";

const ID = "osgraph://APP_DEMO_A_CW/ServerAction/Go";
const extracted: ExtractedModule = { module: "APP_DEMO_A_CW", nodes: [], edges: [], skipped: [] };
const flowsOf = (action: FlowAction, bindings: ModuleFlows["bindings"] = []): ModuleFlows => ({
  module: "APP_DEMO_A_CW",
  actions: [action],
  bindings,
  flowActionCount: 1,
  flowNodeCount: action.nodes.length,
  unknownNodeCount: 0,
  unknownNodeTypes: [],
  parseErrors: []
});
/** A Switch whose cases lead to assigns; `order` is the order the reader happened to list the cases in. */
const switchFlow = (order: Array<[text: string, target: string]>): ModuleFlows =>
  flowsOf({
    id: ID,
    owner: ID,
    name: "Go",
    kind: "ServerAction",
    parameters: [],
    nodes: [
      { id: `${ID}/n1`, type: "Switch", properties: [{ name: "Cases", value: order.map(([t], i) => `${i}:${t}`).join(" | ") }] },
      { id: `${ID}/n2`, type: "Assign", label: "One" },
      { id: `${ID}/n3`, type: "Assign", label: "Two" }
    ],
    connectors: order.map(([, to], i) => ({ from: `${ID}/n1`, to: `${ID}/${to}`, port: `Case[${i}]` as const, via: "explicit" as const }))
  });
const digest = (flows: ModuleFlows): string => contentDigest(extracted, null, [], flows);

describe("contentDigest", () => {
  it("does not depend on the order a Switch's cases were listed in, only on where each leads", () => {
    const first = digest(switchFlow([["Kind = 1", "n2"], ["Kind = 2 or\n3:x", "n3"]]));
    expect(digest(switchFlow([["Kind = 2 or\n3:x", "n3"], ["Kind = 1", "n2"]]))).toBe(first);
    expect(digest(switchFlow([["Kind = 1", "n3"], ["Kind = 2 or\n3:x", "n2"]]))).not.toBe(first);
    expect(digest(switchFlow([["Kind = 1", "n2"], ["Kind = 2 or\n3:y", "n3"]]))).not.toBe(first);
  });
});

describe("moduleFeatures", () => {
  it("names constructs, not the developer's own names", () => {
    const owner = "osgraph://APP_DEMO_A_CW/Screen/Main/Home";
    const features = (source: string): string[] =>
      moduleFeatures("Reactive", extracted, null, flowsOf(switchFlow([["a", "n2"]]).actions[0], [
        { owner, kind: "lifecycle", name: `${source}.OnAfterFetch` },
        { owner, kind: "lifecycle", name: "OnReady" },
        { owner, kind: "widgetExpression", widgetType: "Container", name: source, expr: "True" }
      ]));
    expect(features("GetTasks")).toEqual(features("GetOrders"));
    expect(features("GetTasks")).toEqual(
      expect.arrayContaining(["binding lifecycle OnAfterFetch", "binding lifecycle OnReady", "widget Container", "node Switch", "port Case[n]"])
    );
  });
});
