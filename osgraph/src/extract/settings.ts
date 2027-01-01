/**
 * Site properties and client variables. A module's own are read from its `module/settings.json`
 * capture; every action, screen and block that names one in an expression (`Site.X`, `Client.X`)
 * gets a `references` edge to it, so `queryImpact` on a setting lists what reads or writes it.
 *
 * A client variable belongs to the module that reads it. A site property is looked up in the module
 * first, then in the producers the module already references (the owners of its external nodes);
 * more than one producer holding the name gives AMBIGUOUS edges rather than a guess.
 */
import { buildId } from "./ids.js";
import type { ExtractedEdge, ExtractedModule, ExtractedNode } from "./types.js";

export interface SettingsFile {
  siteProperties: Array<{ name: string; secret: boolean; default: string | null; description: string | null }>;
  clientVariables: Array<{ name: string; description: string | null }>;
}

export interface TextOwner {
  kind: "Screen" | "Block" | "ClientAction" | "ServerAction" | "RestMethod" | "ConsumedRestMethod";
  name: string;
  uiFlow?: string;
  text: string;
}

export function parseSettings(text: string): SettingsFile {
  try {
    const raw = JSON.parse(text) as Partial<SettingsFile>;
    return { siteProperties: raw.siteProperties ?? [], clientVariables: raw.clientVariables ?? [] };
  } catch {
    return { siteProperties: [], clientVariables: [] };
  }
}

const SITE_RE = /\bSite\.([A-Za-z_]\w*)/g;
const CLIENT_RE = /\bClient\.([A-Za-z_]\w*)/g;

function names(text: string, re: RegExp): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(re)) out.add(m[1]);
  return out;
}

/** The setting names in a text and nothing else, in a form `addSettings` reads exactly like the whole text. */
export function settingReferences(text: string): string {
  return [...[...names(text, SITE_RE)].map((n) => `Site.${n}`), ...[...names(text, CLIENT_RE)].map((n) => `Client.${n}`)].join(" ");
}

/** Adds the setting nodes and the edges to them. Mutates the extracted modules. */
export function addSettings(
  extracted: ExtractedModule[],
  settings: Map<string, SettingsFile>,
  owners: Map<string, TextOwner[]>
): void {
  const siteOwners = new Map<string, Set<string>>();
  for (const [module, file] of settings) {
    const own = extracted.find((m) => m.module === module);
    if (own === undefined) continue;
    for (const p of file.siteProperties) {
      const id = buildId({ module, kind: "SiteProperty", name: p.name });
      own.nodes.push({ id, label: p.name, kind: "SiteProperty", module });
      const set = siteOwners.get(p.name) ?? new Set<string>();
      set.add(module);
      siteOwners.set(p.name, set);
    }
    for (const v of file.clientVariables) {
      own.nodes.push({ id: buildId({ module, kind: "ClientVariable", name: v.name }), label: v.name, kind: "ClientVariable", module });
    }
  }

  for (const mod of extracted) {
    const file = settings.get(mod.module);
    const clientNames = new Set((file?.clientVariables ?? []).map((v) => v.name));
    const ownSite = new Set((file?.siteProperties ?? []).map((p) => p.name));
    const producers = new Set(mod.nodes.filter((n: ExtractedNode) => n.external === true && n.module !== undefined).map((n) => n.module as string));
    const edges: ExtractedEdge[] = [];
    const seen = new Set<string>();
    const link = (source: string, target: string, ambiguous: boolean): void => {
      const key = `${source}>${target}`;
      if (seen.has(key)) return;
      seen.add(key);
      edges.push({
        source,
        target,
        relation: "references",
        confidence: ambiguous ? "AMBIGUOUS" : "EXTRACTED",
        confidenceScore: ambiguous ? 0.5 : 1.0,
        sourceElement: source
      });
    };
    for (const o of owners.get(mod.module) ?? []) {
      const source = buildId({ module: mod.module, kind: o.kind, name: o.name, ...(o.uiFlow === undefined ? {} : { uiFlow: o.uiFlow }) });
      for (const n of names(o.text, CLIENT_RE)) {
        if (clientNames.has(n)) link(source, buildId({ module: mod.module, kind: "ClientVariable", name: n }), false);
      }
      for (const n of names(o.text, SITE_RE)) {
        if (ownSite.has(n)) {
          link(source, buildId({ module: mod.module, kind: "SiteProperty", name: n }), false);
          continue;
        }
        const candidates = [...(siteOwners.get(n) ?? [])].filter((m) => producers.has(m)).sort();
        for (const m of candidates) link(source, buildId({ module: m, kind: "SiteProperty", name: n }), candidates.length > 1);
      }
    }
    mod.edges.push(...edges);
  }
}
