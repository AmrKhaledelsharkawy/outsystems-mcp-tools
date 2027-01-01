/**
 * The per-module build cache (ADR-0019). One property matters: whatever changed in the scope and whatever
 * happened to the cache files, `graph.json`, `flows.json` and `meta.json` are byte for byte those of a build
 * that computes every module. Synthetic modules only, built in memory.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extractorFingerprint } from "../src/buildCache.js";
import { settingReferences } from "../src/extract/settings.js";
import { canonicalJson } from "../src/graph/io.js";
import type { Snapshot } from "../src/graph/types.js";
import { loadLayerRules } from "../src/layers/rules.js";
import { RawModuleWriter, rawModuleDir, type RawElementKind, type RawManifestSkip } from "../src/rebuild/raw.js";
import { reextractScope, type ReextractResult } from "../src/reextract.js";
import { captureModules, demoPortalModule, syntheticXModule } from "./rebuild.fake.js";

const rules = loadLayerRules();
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

const UI = "APP_DEMO_Shop_CW";
const SL = "APP_DEMO_Shop_SL";
const LIB = "APP_DEMO_Shared_CW";
const CFG = "APP_DEMO_Config_BL";

interface Element {
  kind: RawElementKind;
  name: string;
  uiFlow?: string;
  text: string;
}
const lines = (...l: string[]): string => l.join("\r\n");
const action = (name: string, ...body: string[]): Element => ({
  kind: "ServerAction",
  name,
  text: lines(
    "(OutSystems.Model.IESpace eSpace) => {",
    `/*** creating IServerAction '${name}' ***/`,
    `var act = eSpace.CreateServerAction("${name}");`,
    "var start = act.CreateNode<OutSystems.Model.Logic.Nodes.IStartNode>();",
    ...body,
    "var end = act.CreateNode<OutSystems.Model.Logic.Nodes.IEndNode>().ConnectedBelow(start);",
    "}"
  )
});
const call = (id: string, module: string, target: string, disabled = false): string[] => [
  `var ${id}Ref = eSpace.References.Named("${module}");`,
  `var ${id}Callee = ${id}Ref.ServerActions.Named("${target}");`,
  `var ${id} = act.CreateNode<OutSystems.Model.Logic.Nodes.IExecuteServerActionNode>("${target}").ConnectedBelow(start);`,
  `${id}.Action = ${id}Callee;`,
  `${id}.IsDisabled = ${disabled};`
];
/** A block that embeds `LIB`'s block `Card`, seen through the consumer's own name of the UI flow. */
const consumerBlock: Element = {
  kind: "Block",
  name: "Basket",
  uiFlow: "Main",
  text: lines(
    "(OutSystems.Model.UI.Mobile.IMobileFlow main) => {",
    "/*** creating IMobileBlock 'Basket' ***/",
    'var basket = main.CreateBlock("Basket");',
    "var eSpace = main.GetESpace();",
    `// IMobileBlockSignature ${LIB}/Common2/Card`,
    'var card = (OutSystems.Model.UI.Mobile.IMobileBlockSignature)eSpace.AddDependency(Services.ModelServices.ParseGlobalKey("a*b"));',
    "var cardInstance = basket.CreateWidget<OutSystems.Model.UI.Mobile.Widgets.IMobileBlockInstanceWidget>();",
    "cardInstance.SourceBlock = card;",
    "}"
  )
};
const block = (flow: string): Element => ({
  kind: "Block",
  name: "Card",
  uiFlow: flow,
  text: lines(
    `(OutSystems.Model.UI.Mobile.IMobileFlow ${flow.toLowerCase()}) => {`,
    "/*** creating IMobileBlock 'Card' ***/",
    `var card = ${flow.toLowerCase()}.CreateBlock("Card");`,
    "}"
  )
});

interface Module {
  elements: Element[];
  site?: string[];
  skipped?: RawManifestSkip[];
}
const scopeOf = (): Record<string, Module> => ({
  [UI]: {
    elements: [
      consumerBlock,
      action("Save", ...call("a", SL, "SL_Save"), ...call("b", SL, "SL_Old", true), 'act.Note = "Site.Limit";')
    ],
    skipped: [{ kind: "Screen", name: "Broken", reason: "TOOL_ERROR" }]
  },
  [SL]: { elements: [action("SL_Save", ...call("c", CFG, "Get")), action("SL_Old")] },
  [LIB]: { elements: [block("Common")] },
  [CFG]: { elements: [action("Get", 'act.Note = "Site.Limit";')], site: ["Limit"] }
});

class Lab {
  readonly dir = mkdtempSync(join(tmpdir(), "osgraph-cache-"));
  modules: string[] = [];
  private clock = 0;
  constructor() {
    dirs.push(this.dir);
  }
  put(name: string, { elements, site = [], skipped = [] }: Module): void {
    const w = new RawModuleWriter(this.dir, "s", name);
    w.add({ kind: "dataModel", manifestKind: "Entity", call: "test", text: "" });
    w.add({ kind: "structures", manifestKind: "Structure", call: "test", text: "" });
    const siteProperties = site.map((p) => ({ name: p, secret: false, default: null, description: null }));
    w.add({ kind: "settings", manifestKind: "Settings", call: "test", text: JSON.stringify({ siteProperties, clientVariables: [] }) });
    for (const e of elements) w.add({ ...e, manifestKind: e.kind, call: "test" });
    const capturedAt = new Date(Date.UTC(2026, 11, 1, 0, 0, this.clock++)).toISOString();
    w.writeManifest({ moduleType: "Reactive", capturedAt, moduleKey: "k", moduleVersion: "v", referencedOnlyCount: 0, skipped });
    if (!this.modules.includes(name)) this.modules.push(name);
  }
  build(buildCache: boolean, extra: object = {}): { result: ReextractResult; files: string[] } {
    // the same place for both, so nothing but the cache differs
    const out = join(this.dir, "s");
    const result = reextractScope({
      scope: { name: "s", modules: this.modules },
      graphDir: this.dir,
      snapshotPath: join(out, "graph.json"),
      rules,
      now: () => new Date("2026-12-31T00:00:00.000Z"),
      buildCache,
      ...extra
    });
    return { result, files: ["graph.json", "flows.json", "meta.json"].map((f) => readFileSync(join(out, f), "utf8")) };
  }
  /** Builds through the cache, checks it against a full build, and returns the cached build. */
  check(hits: number, misses: number): { result: ReextractResult; graph: Snapshot } {
    const cached = this.build(true);
    const full = this.build(false);
    expect(cached.files).toEqual(full.files);
    expect({ ...cached.result, durationMs: 0, buildCache: 0 }).toEqual({ ...full.result, durationMs: 0, buildCache: 0 });
    expect(cached.result.buildCache).toEqual({ hits, misses });
    expect(full.result.buildCache).toEqual({ hits: 0, misses: 0 });
    return { result: cached.result, graph: JSON.parse(cached.files[0]) as Snapshot };
  }
  entry(module: string): string {
    return join(this.dir, "s", "build-cache", `${module}.entry`);
  }
}
function lab(): Lab {
  const l = new Lab();
  for (const [name, m] of Object.entries(scopeOf())) l.put(name, m);
  l.check(0, 4);
  return l;
}
const node = (g: Snapshot, id: string) => g.nodes.find((n) => n.id === `osgraph://${id}`);
const links = (g: Snapshot, source: string, relation: string): string[] =>
  g.links.filter((l) => l.source === `osgraph://${source}` && l.relation === relation).map((l) => l.target.slice("osgraph://".length));
const skipped = (g: Snapshot) => g.graph.osgraph.skipped;

describe("a build from the cache", () => {
  it("equals a full build, with calls, embeds, settings, disabled nodes and skipped elements", () => {
    const { graph, result } = lab().check(4, 0);
    expect(links(graph, `${UI}/ServerAction/Save`, "calls")).toEqual([`${SL}/ServerAction/SL_Save`]); // not the disabled SL_Old
    expect(links(graph, `${UI}/Block/Main/Basket`, "embeds")).toEqual([`${LIB}/Block/Common/Card`]);
    expect(links(graph, `${CFG}/ServerAction/Get`, "references")).toEqual([`${CFG}/SiteProperty/Limit`]);
    expect(skipped(graph)).toEqual([{ module: UI, kind: "Screen", name: "Broken", reason: "TOOL_ERROR" }]);
    const flows = readFileSync(result.flowsPath, "utf8");
    expect(flows).toMatch(/"name": "IsDisabled",\s+"value": "true"/);
    expect(flows).toBe(canonicalJson(JSON.parse(flows)));
  });

  it("equals a full build on the larger fixture modules", () => {
    const l = new Lab();
    captureModules(l.dir, "s", [demoPortalModule({ referencedOnly: false }), syntheticXModule()], "2026-10-30T12:00:00.000Z");
    l.modules = ["demoportal", "x"];
    l.check(0, 2);
    expect(l.check(2, 0).result.flowActionCount).toBeGreaterThan(0);
  });

  it("carries the time of the current capture when the same texts were taken again", () => {
    const l = lab();
    l.put(CFG, scopeOf()[CFG]);
    l.check(4, 0);
  });

  it("handles a module with nothing in it", () => {
    const l = new Lab();
    l.put(LIB, { elements: [] });
    l.check(0, 1);
    l.check(1, 0);
  });
});

describe("scope-wide results are never cached", () => {
  it("a changed module: its consumers' edges are resolved again", () => {
    const l = lab();
    l.put(SL, { elements: [action("SL_Save2"), action("SL_Old")] });
    const { graph } = l.check(3, 1);
    expect(node(graph, `${SL}/ServerAction/SL_Save`)).toMatchObject({ placeholder: true });
  });

  it("an added module: references to it stop being external", () => {
    const all = scopeOf();
    const l = new Lab();
    for (const name of [UI, LIB, CFG]) l.put(name, all[name]);
    expect(node(l.check(0, 3).graph, `${SL}/ServerAction/SL_Save`)).toMatchObject({ external: true });
    l.put(SL, all[SL]);
    const { graph } = l.check(3, 1);
    expect(node(graph, `${SL}/ServerAction/SL_Save`)).not.toHaveProperty("external");
    expect(links(graph, `${SL}/ServerAction/SL_Save`, "calls")).toEqual([`${CFG}/ServerAction/Get`]);
  });

  it("a removed module: its elements and its entry go, references to it become external", () => {
    const l = lab();
    l.modules = l.modules.filter((m) => m !== SL);
    const { graph } = l.check(3, 0);
    expect(node(graph, `${SL}/ServerAction/SL_Save`)).toMatchObject({ external: true });
    expect(links(graph, `${SL}/ServerAction/SL_Save`, "calls")).toEqual([]);
    expect(existsSync(l.entry(SL))).toBe(false);
    expect(existsSync(l.entry(UI))).toBe(true);
  });

  it("an ambiguous block name: appears, drops the consumer's edge, and heals", () => {
    const l = lab();
    l.put(LIB, { elements: [block("Common"), block("Extra")] });
    const ambiguous = l.check(3, 1).graph;
    expect(links(ambiguous, `${UI}/Block/Main/Basket`, "embeds")).toEqual([]);
    expect(skipped(ambiguous)).toContainEqual({ module: UI, kind: "Block", name: "Card", reason: "DUPLICATE_NAME_UNRESOLVABLE" });
    l.put(LIB, scopeOf()[LIB]);
    expect(links(l.check(3, 1).graph, `${UI}/Block/Main/Basket`, "embeds")).toEqual([`${LIB}/Block/Common/Card`]);
  });

  it("an ambiguous site property: a second referenced producer makes the reader's edges ambiguous", () => {
    const l = lab();
    const before = l.check(4, 0).graph;
    const confidences = (g: Snapshot): string[] =>
      g.links.filter((x) => x.source === `osgraph://${UI}/ServerAction/Save` && x.target.includes("/SiteProperty/")).map((x) => x.confidence);
    expect(confidences(before)).toEqual([]);
    l.put(SL, { ...scopeOf()[SL], site: ["Limit"] });
    expect(confidences(l.check(3, 1).graph)).toEqual(["EXTRACTED"]);
    l.put(LIB, { ...scopeOf()[LIB], site: ["Limit"] });
    expect(confidences(l.check(3, 1).graph)).toEqual(["AMBIGUOUS", "AMBIGUOUS"]);
  });
});

describe("a bad cache entry", () => {
  const damages: Record<string, (file: string, l: Lab) => void> = {
    empty: (f) => writeFileSync(f, ""),
    truncated: (f) => writeFileSync(f, readFileSync(f).subarray(0, -20)),
    "not an entry": (f) => writeFileSync(f, "garbage\nmore\n"),
    "one byte changed in the graph part": (f) => writeFileSync(f, readFileSync(f, "utf8").replace("SL_Save", "SL_Save".replace("v", "w"))),
    "one byte changed in the flows part": (f) => {
      const bytes = readFileSync(f);
      bytes[bytes.length - 3] ^= 1;
      writeFileSync(f, bytes);
    },
    "another module's entry": (f, l) => writeFileSync(f, readFileSync(l.entry(CFG))),
    "made by other code": (f) => writeFileSync(f, readFileSync(f, "utf8").replace(/"key":"[0-9a-f]{8}/, '"key":"00000000')),
    "a folder in its place": (f) => {
      rmSync(f);
      mkdirSync(f);
    }
  };
  for (const [name, damage] of Object.entries(damages)) {
    it(`${name}: is computed again`, () => {
      const l = lab();
      damage(l.entry(SL), l);
      l.check(3, 1);
      // and repaired, except where a folder blocks the file
      l.check(...((name.startsWith("a folder") ? [3, 1] : [4, 0]) as [number, number]));
    });
  }

  it("never stands in for a capture that is gone or damaged", () => {
    for (const damage of [(f: string) => rmSync(f), (f: string) => writeFileSync(f, "tampered")]) {
      const l = lab();
      damage(join(rawModuleDir(l.dir, "s", SL), "ServerAction", "SL_Save.txt"));
      expect(() => l.build(true, { requireComplete: true })).toThrowError(expect.objectContaining({ code: "CAPTURES_INCOMPLETE" }));
      const { files, result } = l.build(true);
      expect(files).toEqual(l.build(false).files);
      expect(result.missingCaptures.map((m) => m.module)).toEqual([SL]);
      expect(JSON.parse(files[2])).toMatchObject({ missingModules: [SL] });
    }
  });

  it("does not fail the build when the cache cannot be written", () => {
    const l = new Lab();
    l.put(CFG, scopeOf()[CFG]);
    writeFileSync(join(l.dir, "s", "build-cache"), "a file, not a folder");
    l.check(0, 1);
  });
});

describe("the parts", () => {
  it("leaves no temporary files and one entry per module", () => {
    const l = lab();
    expect(readdirSync(join(l.dir, "s", "build-cache")).sort()).toEqual([UI, SL, LIB, CFG].map((m) => `${m}.entry`).sort());
  });

  it("identifies the extractor code", () => {
    expect(extractorFingerprint()).toMatch(/^[0-9a-f]{64}$/);
    expect(extractorFingerprint()).toBe(extractorFingerprint());
  });

  it("reduces a text to the settings it names, in order and once each", () => {
    expect(settingReferences('x = Client.B + Site.A; // Site.A\nMySite.C Site.D2 "Client.B"')).toBe("Site.A Site.D2 Client.B");
    expect(settingReferences("nothing")).toBe("");
  });
});
