/**
 * Two questions about what was extracted from one module, for the renderer check (ADR-0019):
 * which constructs does it contain, and is it the same as another read of the same file?
 */
import { createHash } from "node:crypto";
import { parseId } from "./extract/ids.js";
import type { SettingsFile, TextOwner } from "./extract/settings.js";
import type { ExtractedModule } from "./extract/types.js";
import type { Connector, FlowAction, FlowNode, ModuleFlows } from "./flows/types.js";

const sha1 = (text: string): string => createHash("sha1").update(text).digest("hex");
const sorted = (items: readonly unknown[]): string[] => items.map((i) => JSON.stringify(i)).sort();

/** Every distinct construct the extractor and the flow parser took from a module, as sorted labels. */
export function moduleFeatures(moduleType: string, extracted: ExtractedModule, settings: SettingsFile | null, flows: ModuleFlows): string[] {
  const features = new Set<string>([`module ${moduleType}`]);
  const kindOf = (id: string): string => parseId(id)?.kind ?? "unknown";
  for (const n of extracted.nodes) features.add(`${n.external === true ? "external" : "own"} ${n.kind}`);
  for (const e of extracted.edges) features.add(`edge ${kindOf(e.source)} ${e.relation} ${kindOf(e.target)}`);
  if ((settings?.siteProperties.length ?? 0) > 0) features.add("site property");
  if ((settings?.clientVariables.length ?? 0) > 0) features.add("client variable");
  for (const a of flows.actions) {
    features.add(`action ${a.kind}`);
    for (const p of a.parameters) features.add(`parameter ${p.kind}`);
    for (const c of a.connectors) features.add(`port ${c.port.replace(/\d+/, "n")}`);
    for (const n of a.nodes) {
      const { id: _id, type, properties = [], ...fields } = n;
      void _id;
      for (const field of Object.keys(fields)) features.add(`node ${type} ${field}`);
      for (const p of properties) features.add(`node ${type} property ${p.name}`);
      features.add(`node ${type}`);
    }
  }
  // Widget properties, events and arguments are each read by one rule whatever their name, so the name is not a
  // construct of its own. The lifecycle handlers are a fixed list, some written `<DataSource>.<Handler>`.
  for (const b of flows.bindings) {
    features.add(`binding ${b.kind}${b.kind === "lifecycle" ? ` ${(b.name ?? "").replace(/^.*\./, "")}` : ""}`);
    if (b.widgetType !== undefined) features.add(`widget ${b.widgetType}`);
  }
  return [...features].sort();
}

/**
 * An action's flow as a value that does not depend on the order its nodes were written in: each node is
 * described by its content and, round by round, by what it is connected to.
 */
function flowSignature({ nodes, connectors, ...action }: FlowAction): string {
  // A Switch's cases are numbered in the order they were written: name each by its text, here and on its port.
  const cases = new Map<string, string>();
  const labelOf = ({ id, ...node }: FlowNode): string => {
    const properties = node.properties?.map((p) => {
      if (node.type !== "Switch" || p.name !== "Cases") return p;
      const texts = p.value.split(/ \| (?=\d+:)/).map((entry) => {
        const [, index, text] = /^(\d+):([^]*)$/.exec(entry) ?? [undefined, "", entry];
        cases.set(`${id} Case[${index}]`, `Case ${text}`);
        return text;
      });
      return { ...p, value: texts.sort() };
    });
    return sha1(JSON.stringify({ ...node, properties }));
  };
  let labels = new Map(nodes.map((n) => [n.id, labelOf(n)]));
  const portOf = (c: Connector): string => cases.get(`${c.from} ${c.port}`) ?? c.port;
  for (let round = 0; round < 8; round++) {
    const around = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
    // `via` is how the text put it (an explicit link or a position), which changes with the order
    for (const c of connectors) {
      around.get(c.from)?.push(`out ${portOf(c)} ${labels.get(c.to) ?? c.to}`);
      around.get(c.to)?.push(`in ${portOf(c)} ${labels.get(c.from) ?? c.from}`);
    }
    labels = new Map([...labels].map(([id, label]) => [id, sha1([label, ...around.get(id)!.sort()].join("\n"))]));
  }
  return sha1(JSON.stringify([action, connectors.length, [...labels.values()].sort()]));
}

/**
 * Equal for two reads of one file whenever the graph and the flows mean the same. The reader lists elements,
 * nodes and links in a different order on each read, so order and order-based numbers are left out; a
 * difference in any name, edge, property, expression or connection is not.
 */
export function contentDigest(extracted: ExtractedModule, settings: SettingsFile | null, owners: TextOwner[], flows: ModuleFlows): string {
  return sha1(
    JSON.stringify([
      extracted.module,
      sorted(extracted.nodes),
      sorted(extracted.edges),
      sorted(extracted.skipped),
      [sorted(settings?.siteProperties ?? []), sorted(settings?.clientVariables ?? [])],
      sorted(owners.map((o) => ({ ...o, text: o.text.split(" ").sort().join(" ") }))),
      sorted(flows.actions.map(flowSignature)),
      sorted(flows.bindings.map(({ widget: _number, ...b }) => (void _number, b))),
      sorted(flows.parseErrors.map(({ line: _line, ...e }) => (void _line, e))),
      [...flows.unknownNodeTypes].sort()
    ])
  );
}
