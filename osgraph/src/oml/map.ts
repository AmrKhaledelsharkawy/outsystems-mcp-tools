/**
 * Maps what the reader's inspect and describe commands report about one module onto osgraph's
 * extraction types, so graph assembly, layering and queries are reused unchanged. Pure.
 * Graph only: flows are not produced (experimental, see README).
 */
import { buildId } from "../extract/ids.js";
import { relationForTargetKind } from "../extract/kinds.js";
import { finalizeModule } from "../extract/extractor.js";
import type { ElementKind, ExtractedEdge, ExtractedModule, ExtractedNode } from "../extract/types.js";

export interface OmlAttributeHolder {
  name: string;
  attributes?: Array<{ type?: string }>;
}
export interface OmlNamed {
  name: string;
}
export interface OmlFlowElement extends OmlNamed {
  flow: string;
  roles?: string[];
}
export interface OmlRestApi extends OmlNamed {
  methods?: OmlNamed[];
}

/** the reader's inspect command (only the parts the graph needs). */
export interface OmlInventory {
  entities?: OmlAttributeHolder[];
  staticEntities?: OmlAttributeHolder[];
  structures?: OmlAttributeHolder[];
  serverActions?: OmlNamed[];
  serviceActions?: OmlNamed[];
  clientActions?: OmlNamed[];
  screens?: OmlFlowElement[];
  blocks?: OmlFlowElement[];
  roles?: OmlNamed[];
  restServices?: OmlRestApi[];
  restClients?: OmlRestApi[];
}

/** One entry of the reader's inspect command. */
export interface OmlReference {
  module: string;
  elements?: Array<{ name: string; kind: string }>;
}

export interface OmlDescription {
  element?: string;
  text?: string;
  calls?: string[];
  uses?: { structures?: string[] };
  error?: string;
}

export interface OmlElement {
  kind: ElementKind;
  name: string;
  uiFlow?: string;
  /** The exact path the reader's describe command needs; duplicates make bare names ambiguous. */
  path: string;
}

export interface MappedModule extends ExtractedModule {
  /** Facts the source did not settle. Never silently dropped. */
  gaps: string[];
}

/** Every own element whose logic has to be described, in a stable order. */
export function describable(inv: OmlInventory): OmlElement[] {
  const actions = (kind: ElementKind, prefix: string, list: OmlNamed[] | undefined): OmlElement[] =>
    (list ?? []).map((a) => ({ kind, name: a.name, path: `${prefix}:${a.name}` }));
  const flowed = (kind: ElementKind, list: OmlFlowElement[] | undefined): OmlElement[] =>
    (list ?? []).map((s) => ({ kind, name: s.name, uiFlow: s.flow, path: `${s.flow}/${s.name}` }));
  const rest = (kind: ElementKind, apis: OmlRestApi[] | undefined): OmlElement[] =>
    (apis ?? []).flatMap((api) =>
      (api.methods ?? []).map((m) => ({ kind, name: `${api.name}/${m.name}`, path: `${api.name}.${m.name}` }))
    );
  return [
    ...actions("ServerAction", "ServerAction", inv.serverActions),
    ...actions("ServerAction", "ServiceAction", inv.serviceActions),
    ...actions("ClientAction", "ClientAction", inv.clientActions),
    ...flowed("Screen", inv.screens),
    ...flowed("Block", inv.blocks),
    ...rest("RestMethod", inv.restServices),
    // a consumed method has no logic of its own: a node, nothing to describe
    ...rest("ConsumedRestMethod", inv.restClients).map((e) => ({ ...e, path: "" }))
  ];
}

const REFERENCE_KINDS: Array<[RegExp, ElementKind]> = [
  [/(Server|Service)ActionSignature$/, "ServerAction"],
  [/ClientActionSignature$/, "ClientAction"],
  [/EntitySignature$/, "Entity"],
  [/StructureSignature$/, "Structure"],
  [/BlockSignature$/, "Block"],
  [/ScreenSignature$/, "Screen"],
  [/RoleSignature$/, "Role"]
];

const PRIMITIVES = new Set(
  ("Text,Integer,Long Integer,Boolean,Date,Date Time,Time,Decimal,Currency,Email,Phone Number,Binary Data," +
    "Object,Generic,RecordList").split(",")
);

interface Target {
  module: string;
  kind: ElementKind;
  name: string;
  uiFlow?: string;
}

const systemName = (module: string): string => module.replace(/^\((.*)\)$/, "$1");

export function mapModule(input: {
  module: string;
  inventory: OmlInventory;
  references: OmlReference[];
  /** Keyed by `OmlElement.path`. */
  descriptions: ReadonlyMap<string, OmlDescription>;
}): MappedModule {
  const { module, inventory: inv, references, descriptions } = input;
  const nodes: ExtractedNode[] = [];
  const edges: ExtractedEdge[] = [];
  const skipped: ExtractedModule["skipped"] = [];
  const gaps = new Set<string>();

  // name -> every element (own first) that carries it
  const byName = new Map<string, Target[]>();
  const remember = (t: Target): void => {
    const list = byName.get(t.name) ?? [];
    // the same element may be listed twice (server and service view of one reference)
    if (!list.some((o) => buildId(o) === buildId(t))) byName.set(t.name, [...list, t]);
  };
  const own = (kind: ElementKind, name: string, uiFlow?: string): void => {
    const target: Target = { module, kind, name, ...(uiFlow === undefined ? {} : { uiFlow }) };
    remember(target);
    nodes.push({ id: buildId(target), label: name, kind, module, ...(uiFlow === undefined ? {} : { uiFlow }) });
  };

  for (const e of [...(inv.entities ?? []), ...(inv.staticEntities ?? [])]) own("Entity", e.name);
  for (const s of inv.structures ?? []) own("Structure", s.name);
  for (const r of inv.roles ?? []) own("Role", r.name);
  const elements = describable(inv);
  for (const e of elements) own(e.kind, e.name, e.uiFlow);
  for (const ref of references) {
    for (const element of ref.elements ?? []) {
      const kind = REFERENCE_KINDS.find(([re]) => re.test(element.kind))?.[1];
      if (kind === undefined) continue;
      const target: Target = { module: systemName(ref.module), kind, name: element.name };
      remember(target);
      // a declared dependency is a node (and a module reference) even when nothing uses it, as in a live
      // capture; screens and blocks need a flow to be identified, so only used ones are added
      if (kind === "Entity" || kind === "Structure") {
        nodes.push({ id: buildId(target), label: target.name, kind, module: target.module, external: true });
      }
    }
  }

  const link = (source: string, target: Target): void => {
    const id = buildId(target);
    if (id === source) return;
    edges.push({
      source,
      target: id,
      relation: relationForTargetKind(target.kind),
      confidence: "EXTRACTED",
      confidenceScore: 1.0,
      sourceElement: source
    });
    if (target.module !== module) {
      nodes.push({ id, label: target.name, kind: target.kind, module: target.module, external: true });
    }
  };

  /** `Name`, `Module.Name` or `Module.Api.Method` -> the one element of an accepted kind. */
  const resolve = (raw: string, kinds: ElementKind[], where: string, uiFlow?: string): Target | undefined => {
    const parts = raw.replace("(System)", "System").split(".");
    const qualifier = parts.length > 1 ? parts[0] : undefined;
    const name = parts.length > 2 ? parts.slice(1).join("/") : parts[parts.length - 1];
    let found = (byName.get(name) ?? []).filter(
      (t) => kinds.includes(t.kind) && (qualifier === undefined || t.module === qualifier)
    );
    // unqualified names mean the module's own element when it has one
    if (qualifier === undefined && found.some((t) => t.module === module)) found = found.filter((t) => t.module === module);
    if (found.length > 1 && uiFlow !== undefined) {
      const sameFlow = found.filter((t) => t.uiFlow === uiFlow);
      if (sameFlow.length === 1) return sameFlow[0];
    }
    if (found.length === 1) return found[0];
    // a qualified name is authoritative even when the reference list does not carry it
    // (entity actions such as `CreateOrder` are in no list: a qualified call of one is a server action)
    if (found.length === 0 && qualifier !== undefined && parts.length === 2) {
      return { module: qualifier, kind: kinds[0], name };
    }
    // duplicate own screens/blocks: leave the flow off and let the graph builder report it
    if (found.length > 1 && found.every((t) => t.module === found[0].module && t.kind === found[0].kind)) {
      return { module: found[0].module, kind: found[0].kind, name };
    }
    gaps.add(`${where}: ${found.length === 0 ? "unresolved" : "ambiguous"} ${kinds.join("/")} '${raw}'`);
    return undefined;
  };

  const holders: Array<[ElementKind, OmlAttributeHolder[]]> = [
    ["Entity", [...(inv.entities ?? []), ...(inv.staticEntities ?? [])]],
    ["Structure", inv.structures ?? []]
  ];
  for (const [kind, list] of holders) {
    for (const holder of list) {
      const source = buildId({ module, kind, name: holder.name });
      for (const { type } of holder.attributes ?? []) {
        if (type === undefined) continue;
        const bare = type.replace(/^List of /, "").replace(/ (List|Record)$/, "");
        if (PRIMITIVES.has(bare) || PRIMITIVES.has(bare.replace(/ Identifier$/, ""))) continue;
        const target = bare.endsWith(" Identifier")
          ? resolve(bare.slice(0, -" Identifier".length), ["Entity"], holder.name)
          : resolve(bare, ["Structure", "Entity"], holder.name);
        if (target !== undefined) link(source, target);
      }
    }
  }

  for (const element of elements) {
    if (element.path === "") continue;
    const d = descriptions.get(element.path);
    if (d === undefined || d.error !== undefined || d.text === undefined) {
      skipped.push({ kind: element.kind, name: element.name, reason: "TOOL_ERROR" });
      continue;
    }
    const source = buildId({ module, kind: element.kind, name: element.name, uiFlow: element.uiFlow });
    // lines `oml` appends for callees it only knows the signature of are not this element's logic
    const lines = d.text.split(/\r?\n/).filter((l) => !l.includes("[signature only"));
    const where = `${element.kind} ${element.name}`;

    for (const call of d.calls ?? []) {
      if (call.includes("/")) continue; // an action local to this screen or block
      const target = resolve(call, ["ServerAction", "ClientAction", "RestMethod", "ConsumedRestMethod"], where);
      if (target !== undefined) link(source, target);
    }

    // A structure counts as used when the element declares something of that type. `uses` alone also
    // lists types that only appear in the signatures of what it calls.
    const declarations = lines
      .filter((l, i) => i === 0 || /^\s*(locals\b|(Screen|Client|Data)Action\b|Aggregate\b|event\b|variables?\b)/.test(l))
      .join("\n");
    for (const used of d.uses?.structures ?? []) {
      const bare = used.split(".").pop() as string;
      // the name has to stand where a type stands: a variable called `Response` is not the type `Response`
      if (PRIMITIVES.has(bare)) continue;
      const name = bare.replace(/[^\w]/g, "\\$&");
      // declared as a type, or named as an output of one of its SQL queries
      const declared = new RegExp(`(?::\\s*|List of )${name}(?!\\w)`).test(declarations);
      const queried = new RegExp(`^\\s*sql \\w+\\(.*?\\) -> (?:\\w+, )*${name}[,:]`, "m").test(lines.join("\n"));
      if (!declared && !queried) continue;
      const target = resolve(used, ["Structure"], where);
      if (target !== undefined) link(source, target);
    }

    if (element.kind !== "Screen" && element.kind !== "Block") continue;
    const localActions = new Set(lines.flatMap((l) => /^\s*(?:Screen|Client)Action (\w+)\(/.exec(l)?.[1] ?? []));
    for (const line of lines) {
      for (const m of line.matchAll(/sourceBlock=([\w.]+)/g)) {
        const target = resolve(m[1], ["Block"], where, element.uiFlow);
        if (target !== undefined) link(source, target);
      }
      for (const m of line.matchAll(/(?:navigate to |onClick=|event \w+=)([A-Za-z_][\w.]*)/g)) {
        const name = m[1].split(".").pop() as string;
        if (localActions.has(name) || !(byName.get(name) ?? []).some((t) => t.kind === "Screen")) continue;
        const target = resolve(m[1], ["Screen"], where, element.uiFlow);
        if (target !== undefined) link(source, target);
      }
    }
  }

  for (const screen of [...(inv.screens ?? []), ...(inv.blocks ?? [])]) {
    const kind: ElementKind = (inv.screens ?? []).includes(screen) ? "Screen" : "Block";
    const source = buildId({ module, kind, name: screen.name, uiFlow: screen.flow });
    for (const role of screen.roles ?? []) {
      const known = (byName.get(role) ?? []).find((t) => t.kind === "Role");
      link(source, known ?? { module: "System", kind: "Role", name: role });
    }
  }

  return { ...finalizeModule({ module, nodes, edges, skipped }), gaps: [...gaps].sort() };
}
