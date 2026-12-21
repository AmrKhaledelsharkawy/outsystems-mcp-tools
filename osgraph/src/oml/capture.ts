/**
 * One model query per module returns the same Model API code Service Studio's read tools return
 * (`ModelAPICode(scope: Subtree)`). This turns that answer into an ordinary osgraph raw capture, so
 * the existing extractor and flow parser do the rest: there is no second parser to keep in step.
 */
import { RawModuleWriter, type RawElementKind } from "../rebuild/raw.js";
import { restMethodName, restModeOf, splitIntegrations } from "../rest/split.js";

/** Bump when the query or the capture layout changes: it invalidates earlier captures. */
export const ADAPTER_SCHEMA_VERSION = 6;

const CODE = "ModelAPICode(scope: Subtree)";
const NAMED = `{ Name ${CODE} }`;
const flowNodes = (screen: string, block: string): string =>
  `{ Name Nodes { __typename ... on ${screen} ${NAMED} ... on ${block} ${NAMED} } }`;

const SITE_PROPERTIES = "SiteProperties { Name DefaultValue IsSecret Description }";
const CLIENT_VARIABLES = "ClientVariables { Name Description }";

/** The sections of the whole-module query, for reading one at a time when the whole fails. */
export const PLAIN_SECTIONS: ReadonlyArray<[keyof ModuleModel, string]> = [
  ["Entities", `Entities ${NAMED}`],
  ["Structures", `Structures ${NAMED}`],
  ["ServerActions", `ServerActions ${NAMED}`],
  ["ServiceActions", `ServiceActions ${NAMED}`],
  ["ClientActions", `ClientActions ${NAMED}`],
  ["Integrations", `Integrations { __typename ... on RestClient ${NAMED} ... on RestService ${NAMED} }`],
  ["References", `References { Name ${CODE} }`],
  ["SiteProperties", SITE_PROPERTIES],
  ["ClientVariables", CLIENT_VARIABLES]
];

export const FLOW_SECTIONS = [
  { section: "MobileFlows", screen: "MobileScreen", block: "MobileBlock" },
  { section: "WebFlows", screen: "WebScreen", block: "WebBlock" }
] as const;

/** Names only: which screens and blocks exist, without asking for their code. */
export const flowNamesQuery = (section: string, screen: string, block: string): string =>
  `Root { ${section} { Name Nodes { __typename ... on ${screen} { Name } ... on ${block} { Name } } } }`;

/** One flow with code: most flows render whole, so only a failing one is read node by node. */
export const oneFlowQuery = (section: string, screen: string, block: string, flow: string): string =>
  `Root { ${section}(name: ${JSON.stringify(flow)}) ${flowNodes(screen, block)} }`;

export const flowNodeQuery = (section: string, type: string, flow: string, name: string): string =>
  `Root { ${section}(name: ${JSON.stringify(flow)}) { Nodes(name: ${JSON.stringify(name)}) { __typename ... on ${type} ${NAMED} } } }`;

export const MODULE_QUERY =
  `Root { Entities ${NAMED} Structures ${NAMED} ServerActions ${NAMED} ServiceActions ${NAMED} ` +
  `ClientActions ${NAMED} MobileFlows ${flowNodes("MobileScreen", "MobileBlock")} ` +
  `WebFlows ${flowNodes("WebScreen", "WebBlock")} ` +
  `Integrations { __typename ... on RestClient ${NAMED} ... on RestService ${NAMED} } ` +
  `References { Name ${CODE} } ${SITE_PROPERTIES} ${CLIENT_VARIABLES} }`;

interface Coded {
  Name?: string;
  ModelAPICode?: string;
  __typename?: string;
}
interface Flow {
  Name: string;
  Nodes?: Coded[];
}

export interface ModuleModel {
  Entities?: Coded[];
  Structures?: Coded[];
  ServerActions?: Coded[];
  ServiceActions?: Coded[];
  ClientActions?: Coded[];
  MobileFlows?: Flow[];
  WebFlows?: Flow[];
  Integrations?: Coded[];
  References?: Coded[];
  SiteProperties?: SettingRow[];
  ClientVariables?: SettingRow[];
}

interface SettingRow {
  Name?: string;
  DefaultValue?: string | null;
  IsSecret?: boolean;
  Description?: string | null;
}

/**
 * `getDataModel` / `getStructures` also declare what the module references; a query lists those per
 * reference as `AddDependencies([...])`. Rewritten into the one-per-line form the extractor reads.
 */
export function declarations(references: Coded[] | undefined, wanted: RegExp): string[] {
  const out: string[] = [];
  for (const reference of references ?? []) {
    const lines = (reference.ModelAPICode ?? "").split(/\r?\n/).map((l) => l.trim());
    for (let i = 0; i + 1 < lines.length; i++) {
      const signature = /^\/\/ (I\w+Signature) /.exec(lines[i]);
      const key = /ParseGlobalKey\("([^"]+)"\)/.exec(lines[i + 1]);
      if (signature === null || key === null || !wanted.test(signature[1])) continue;
      const variable = `omlDependency${out.length / 2}`;
      out.push(
        lines[i],
        `var ${variable} = (OutSystems.Model.Data.${signature[1]})eSpace.AddDependency(Services.ModelServices.ParseGlobalKey("${key[1]}"));`
      );
    }
  }
  return out;
}

export interface SkippedRead {
  kind: "Screen" | "Block";
  name: string;
  reason: string;
}

export function writeCapture(options: {
  graphDir: string;
  scope: string;
  module: string;
  moduleType: string;
  moduleKey: string | null;
  moduleVersion: string | null;
  capturedAt: string;
  model: ModuleModel;
  skipped?: SkippedRead[];
}): void {
  const { model, module } = options;
  const writer = new RawModuleWriter(options.graphDir, options.scope, module);
  try {
    const whole = (elements: Coded[] | undefined, wanted: RegExp): string =>
      [...(elements ?? []).map((e) => e.ModelAPICode ?? ""), ...declarations(model.References, wanted)].join("\n");
    writer.add({
      kind: "dataModel",
      manifestKind: "Entity",
      call: "model query",
      text: whole(model.Entities, /EntitySignature$/)
    });
    writer.add({
      kind: "structures",
      manifestKind: "Structure",
      call: "model query",
      text: whole(model.Structures, /StructureSignature$/)
    });
    // A secret default is never written down; the property itself still is.
    const settings = {
      siteProperties: (model.SiteProperties ?? []).flatMap((p) =>
        p.Name === undefined
          ? []
          : [{ name: p.Name, secret: p.IsSecret === true, default: p.IsSecret === true ? null : (p.DefaultValue ?? null), description: p.Description ?? null }]
      ),
      clientVariables: (model.ClientVariables ?? []).flatMap((v) =>
        v.Name === undefined ? [] : [{ name: v.Name, description: v.Description ?? null }]
      )
    };
    writer.add({ kind: "settings", manifestKind: "Settings", call: "model query", text: JSON.stringify(settings) });
    const element = (kind: RawElementKind, e: Coded, uiFlow?: string, name = e.Name): void => {
      if (name === undefined || e.ModelAPICode === undefined) return;
      writer.add({
        kind,
        manifestKind: kind,
        call: "model query",
        name,
        text: e.ModelAPICode,
        ...(uiFlow === undefined ? {} : { uiFlow })
      });
    };
    for (const flow of [...(model.MobileFlows ?? []), ...(model.WebFlows ?? [])]) {
      for (const node of flow.Nodes ?? []) {
        if (/Screen$/.test(node.__typename ?? "")) element("Screen", node, flow.Name);
        else if (/Block$/.test(node.__typename ?? "")) element("Block", node, flow.Name);
      }
    }
    for (const a of model.ClientActions ?? []) element("ClientAction", a);
    for (const a of [...(model.ServerActions ?? []), ...(model.ServiceActions ?? [])]) element("ServerAction", a);
    const mode = restModeOf(module);
    if (mode !== undefined) {
      const text = (model.Integrations ?? []).map((i) => i.ModelAPICode ?? "").join("\n");
      for (const method of splitIntegrations(text, mode)) {
        element(
          method.consumed ? "ConsumedRestMethod" : "RestMethod",
          { ModelAPICode: method.text },
          undefined,
          restMethodName(method.api, method.method)
        );
      }
    }
    writer.writeManifest({
      moduleType: options.moduleType,
      capturedAt: options.capturedAt,
      moduleKey: options.moduleKey,
      moduleVersion: options.moduleVersion,
      referencedOnlyCount: 0,
      skipped: options.skipped ?? []
    });
  } catch (err) {
    writer.abort();
    throw err;
  }
}
