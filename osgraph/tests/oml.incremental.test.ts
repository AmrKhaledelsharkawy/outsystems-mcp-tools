/**
 * `import-oml` over a fake reader: header batches, read order, capture identity, the build cache and
 * incomplete graphs. Every module name and text is synthetic and built in memory.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadLayerRules } from "../src/layers/rules.js";
import { readGraphCompleteness } from "../src/graph/io.js";
import { fingerprintReader, headerBatches, importOml, type ImportOptions, type ImportResult, type OmlRunner } from "../src/oml/import.js";
import { chooseSample } from "../src/oml/rendererCheck.js";
import { rawModuleDir } from "../src/rebuild/raw.js";
import { reextractScope } from "../src/reextract.js";
import { computeGraphStatus } from "../src/status/graphStatus.js";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A service action `Go` that calls `callee` (`Module/Action`), by a disabled node when asked. */
export function actionCode(callee?: string, disabled = false): string {
  const [producer, target] = (callee ?? "").split("/");
  return [
    "(OutSystems.Model.IESpace eSpace) => {",
    "/*** creating IServerAction 'Go' ***/",
    'var go = eSpace.CreateServerAction("Go");',
    "var start = go.CreateNode<OutSystems.Model.Logic.Nodes.IStartNode>();",
    ...(callee === undefined
      ? ["var end = go.CreateNode<OutSystems.Model.Logic.Nodes.IEndNode>().ConnectedBelow(start);"]
      : [
          'var call = go.CreateNode<OutSystems.Model.Logic.Nodes.IExecuteServerActionNode>("Call").ConnectedBelow(start);',
          `var producer = eSpace.References.Named("${producer}");`,
          `var callee = producer.ServerActions.Named("${target}");`,
          "call.Action = callee;",
          disabled ? "call.IsDisabled = true;" : "call.IsDisabled = false; // default value",
          "var end = go.CreateNode<OutSystems.Model.Logic.Nodes.IEndNode>().ConnectedBelow(call);"
        ]),
    "}"
  ].join("\r\n");
}

/** What a fake `.oml` file holds: the module it says it is, and the call its `Go` action makes. */
interface FakeModule {
  name: string;
  calls?: string;
  disabled?: boolean;
  padding?: string;
}

class Workspace {
  readonly root = mkdtempSync(join(tmpdir(), "oml-incremental-"));
  readonly input = join(this.root, "in");
  readonly out = join(this.root, "out");
  /** Every reader call, as `verb file file ...`. */
  calls: string[] = [];
  version: Record<string, unknown> = { oml: "2.10.0", serviceStudio: "11.1" };
  /** What this Service Studio build makes of a module's code. */
  render = (code: string, _module: string): string => code;
  constructor() {
    dirs.push(this.root);
    mkdirSync(this.input);
  }
  put(file: string, module: FakeModule | string): void {
    writeFileSync(join(this.input, file), typeof module === "string" ? module : JSON.stringify(module));
  }
  drop(file: string): void {
    rmSync(join(this.input, file));
  }
  header(path: string, text: string): object {
    try {
      const { name } = JSON.parse(text) as FakeModule;
      return { path, info: { Name: name, Key: `key-${name}`, ContentHash: "h" }, ui: "Service" };
    } catch {
      return { path, error: "not a readable module" };
    }
  }
  run: OmlRunner = async (args) => {
    if (args[0] === "version") return this.version;
    const files = args[0] === "inspect" ? args.slice(2) : [args[1]];
    this.calls.push(`${args[0]} ${files.map((f) => basename(f)).join(" ")}`);
    if (args[0] === "inspect") {
      const rows = files.map((f) => this.header(f, readFileSync(f, "utf8")));
      return rows.length === 1 ? rows[0] : rows;
    }
    const m = JSON.parse(readFileSync(files[0], "utf8")) as FakeModule;
    return { data: { Root: { ServerActions: [{ Name: "Go", ModelAPICode: this.render(actionCode(m.calls, m.disabled), m.name) }] } } };
  };
  import(modules: string[], extra: Partial<ImportOptions> = {}): Promise<ImportResult> {
    return importOml({
      scope: { name: "s", modules },
      inputDir: this.input,
      outDir: this.out,
      rules: loadLayerRules(),
      run: this.run,
      parallel: 1,
      now: () => new Date("2026-12-31T00:00:00.000Z"),
      ...extra
    });
  }
  /** One written artifact: `graph.json`, `flows.json` or `meta.json`. */
  file(name: string): string {
    return readFileSync(join(this.out, "s", name), "utf8");
  }
  /** `source module > target` of every call edge. */
  edges(): string[] {
    const { links } = JSON.parse(this.file("graph.json")) as { links: Array<{ source: string; target: string; relation: string }> };
    return links.filter((l) => l.relation === "calls").map((l) => `${l.source.split("/")[2]} > ${l.target.slice("osgraph://".length)}`);
  }
  queried(): string[] {
    return this.calls.filter((c) => c.startsWith("query")).map((c) => c.slice(6));
  }
}

describe("header batches", () => {
  it("splits by count and by command-line length, and loses no file", () => {
    const many = Array.from({ length: 250 }, (_, i) => `C:/in/${i}.oml`);
    expect(headerBatches(many).map((b) => b.length)).toEqual([100, 100, 50]);
    const long = Array.from({ length: 300 }, (_, i) => `C:/${"d".repeat(240)}/${i}.oml`);
    const batches = headerBatches(long);
    expect(batches.flat()).toEqual(long);
    for (const b of batches) expect(b.reduce((n, f) => n + f.length + 3, 0)).toBeLessThanOrEqual(24_000);
    expect(headerBatches([])).toEqual([]);
  });

  it("reads all headers in one call, and a broken file again on its own without failing the rest", async () => {
    const w = new Workspace();
    w.put("a.oml", { name: "APP_DEMO_A_BL" });
    w.put("bad.oml", "not json");
    w.put("c.oml", { name: "APP_DEMO_C_BL" });
    const result = await w.import(["APP_DEMO_A_BL", "APP_DEMO_C_BL"]);
    expect(w.calls.filter((c) => c.startsWith("inspect"))).toEqual(["inspect a.oml bad.oml c.oml", "inspect bad.oml"]);
    expect(result).toMatchObject({ written: true, missing: [], failed: [{ file: "bad.oml" }] });
  });

  it("matches answers by path, not by position, and re-reads a file the batch left out", async () => {
    const w = new Workspace();
    for (const n of ["A", "B", "C"]) w.put(`${n}.oml`, { name: `APP_DEMO_${n}_BL` });
    const run: OmlRunner = async (args) => {
      const answer = await w.run(args);
      return Array.isArray(answer) ? answer.reverse().slice(1) : answer;
    };
    const result = await w.import(["APP_DEMO_A_BL", "APP_DEMO_B_BL", "APP_DEMO_C_BL"], { run });
    expect(result.modules.map((m) => [m.module, basename(m.file), m.key])).toEqual(
      ["A", "B", "C"].map((n) => [`APP_DEMO_${n}_BL`, `${n}.oml`, `key-APP_DEMO_${n}_BL`])
    );
    expect(w.calls).toContain("inspect C.oml");
  });

  it("reads one file at a time when the batch call itself fails", async () => {
    const w = new Workspace();
    for (const n of ["A", "B"]) w.put(`${n}.oml`, { name: `APP_DEMO_${n}_BL` });
    const run: OmlRunner = async (args) => {
      if (args[0] === "inspect" && args.length > 3) throw new Error("no JSON output");
      return w.run(args);
    };
    expect(await w.import(["APP_DEMO_A_BL", "APP_DEMO_B_BL"], { run })).toMatchObject({ written: true, failed: [] });
  });
});

describe("read order", () => {
  it("reads the largest file first and still builds in scope order", async () => {
    const w = new Workspace();
    w.put("small.oml", { name: "APP_DEMO_A_BL" });
    w.put("large.oml", { name: "APP_DEMO_B_BL", padding: "x".repeat(5000) });
    w.put("middle.oml", { name: "APP_DEMO_C_BL", padding: "x".repeat(500) });
    const result = await w.import(["APP_DEMO_A_BL", "APP_DEMO_B_BL", "APP_DEMO_C_BL"]);
    expect(w.queried()).toEqual(["large.oml", "middle.oml", "small.oml"]);
    expect(result.modules.map((m) => m.module)).toEqual(["APP_DEMO_A_BL", "APP_DEMO_B_BL", "APP_DEMO_C_BL"]);
  });
});

describe("an incomplete graph", () => {
  const A = "APP_DEMO_A_BL";
  const B = "APP_DEMO_B_BL";
  const two = async (): Promise<Workspace> => {
    const w = new Workspace();
    w.put("a.oml", { name: A, calls: `${B}/Go` });
    w.put("b.oml", { name: B });
    await w.import([A, B]);
    w.calls = [];
    return w;
  };
  const text = (w: Workspace, module: string): string => join(rawModuleDir(w.out, "s", module), "ServerAction", "Go.txt");

  it("is not built from a damaged or missing saved capture: that module is read again", async () => {
    for (const damage of [(f: string) => rmSync(f), (f: string) => writeFileSync(f, "tampered")]) {
      const w = await two();
      const graph = w.file("graph.json");
      const flows = w.file("flows.json");
      damage(text(w, B));
      const result = await w.import([A, B]);
      expect(w.queried()).toEqual(["b.oml"]);
      expect(result).toMatchObject({ written: true, changed: [B], unchanged: 1, missing: [] });
      expect(result.modules.map((m) => [m.module, m.cached])).toEqual([[A, true], [B, false]]);
      expect([w.file("graph.json"), w.file("flows.json")]).toEqual([graph, flows]);
    }
  });

  it("leaves the previous graph alone when the module cannot be read again either", async () => {
    const w = await two();
    const graph = w.file("graph.json");
    rmSync(text(w, B));
    const run: OmlRunner = async (args) => {
      if (args[0] === "query") throw new Error("no answer");
      return w.run(args);
    };
    expect(await w.import([A, B], { run })).toMatchObject({ written: false, missing: [B] });
    expect(w.file("graph.json")).toBe(graph);
  });

  it("names the missing modules in the metadata, the tool envelope, the flows and the status", async () => {
    const w = await two();
    w.drop("b.oml"); // its old capture stays on disk
    expect(await w.import([A, B], { allowPartial: true })).toMatchObject({ written: true, missing: [B] });
    const graphPath = join(w.out, "s", "graph.json");
    expect(readGraphCompleteness(graphPath).missingModules).toEqual([B]);
    const flows = JSON.parse(w.file("flows.json")) as { missingCaptures: Array<{ module: string; code: string }> };
    expect(flows.missingCaptures).toEqual([expect.objectContaining({ module: B, code: "NOT_IMPORTED" })]);
    expect(computeGraphStatus(w.out, "s", [A, B]).completeness).toMatchObject({ complete: false, missingModules: [B] });

    w.put("b.oml", { name: B });
    await w.import([A, B]);
    expect(readGraphCompleteness(graphPath)).not.toHaveProperty("missingModules");
    expect(computeGraphStatus(w.out, "s", [A, B]).completeness.complete).toBe(true);
  });

  it("is refused by requireComplete before anything is written", async () => {
    const w = await two();
    const before = w.file("meta.json");
    rmSync(text(w, B));
    const options = {
      scope: { name: "s", modules: [A, B] },
      graphDir: w.out,
      snapshotPath: join(w.out, "s", "graph.json"),
      rules: loadLayerRules()
    };
    expect(() => reextractScope({ ...options, requireComplete: true })).toThrowError(
      expect.objectContaining({ code: "CAPTURES_INCOMPLETE" })
    );
    expect(w.file("meta.json")).toBe(before);
    expect(existsSync(join(w.out, "s", "flows.json"))).toBe(true);
  });
});

describe("capture identity", () => {
  const A = "APP_DEMO_A_BL";
  const setup = async (): Promise<Workspace> => {
    const w = new Workspace();
    w.put("a.oml", { name: A });
    await w.import([A], { readerFingerprint: "r1" });
    w.calls = [];
    return w;
  };

  it("reuses a capture of the same file, reader build and Service Studio build", async () => {
    const w = await setup();
    expect(await w.import([A], { readerFingerprint: "r1" })).toMatchObject({ unchanged: 1, rendererChecks: [] });
    expect(w.queried()).toEqual([]);
  });

  it("reads again after the reader build or the Service Studio build changed", async () => {
    const w = await setup();
    await w.import([A], { readerFingerprint: "r2" });
    w.version = { oml: "2.10.0", serviceStudio: "11.2" };
    await w.import([A], { readerFingerprint: "r2" });
    expect(w.queried()).toEqual(["a.oml", "a.oml"]);
  });

  it("checks an older capture that records neither", async () => {
    const w = await setup();
    const path = join(rawModuleDir(w.out, "s", A), "source.json");
    const { sha256, omlVersion, adapterSchema } = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ sha256, omlVersion, adapterSchema }));
    expect((await w.import([A], { readerFingerprint: "r1" })).rendererChecks).toEqual([
      { from: "unknown", to: "11.1", captures: 1, sampled: 1, identical: true, differing: [] }
    ]);
    expect(w.queried()).toEqual(["a.oml"]);
  });

  it("fingerprints the executable and its libraries, and nothing else in the folder", () => {
    const w = new Workspace();
    const exe = join(w.root, "reader.exe");
    writeFileSync(exe, "launcher");
    writeFileSync(join(w.root, "core.dll"), "v1");
    const before = fingerprintReader(exe);
    writeFileSync(join(w.root, "notes.txt"), "anything");
    expect(fingerprintReader(exe)).toBe(before);
    writeFileSync(join(w.root, "core.dll"), "v2");
    expect(fingerprintReader(exe)).not.toBe(before);
  });
});

describe("after a Service Studio update", () => {
  const ALL = Array.from({ length: 30 }, (_, i) => `APP_DEMO_M${String(i).padStart(2, "0")}_BL`);
  /** The only module with a disabled call, and a small one: size alone would not pick it. */
  const RARE = ALL[21];
  const updated = async (): Promise<Workspace> => {
    const w = new Workspace();
    ALL.forEach((name, i) =>
      w.put(`${name}.oml`, {
        name,
        ...(i === 0 ? {} : { calls: `${ALL[0]}/Go` }),
        disabled: name === RARE,
        padding: "x".repeat(name === RARE ? 0 : 100 * i)
      })
    );
    await w.import(ALL);
    w.calls = [];
    w.version = { oml: "2.10.0", serviceStudio: "11.2" };
    return w;
  };
  const artifacts = (w: Workspace): string[] => ["graph.json", "flows.json"].map((f) => w.file(f));
  const source = (w: Workspace, module: string): Record<string, unknown> =>
    JSON.parse(readFileSync(join(rawModuleDir(w.out, "s", module), "source.json"), "utf8")) as Record<string, unknown>;

  it("reads a sample, keeps the rest when nothing differs, and does not ask again", async () => {
    const w = await updated();
    const before = JSON.parse(w.file("graph.json")) as unknown;
    const result = await w.import(ALL);
    expect(w.queried()).toHaveLength(20);
    expect(w.queried()).toContain(`${RARE}.oml`);
    expect(result).toMatchObject({ written: true, changed: [], unchanged: 30 });
    expect(result.rendererChecks).toEqual([{ from: "11.1", to: "11.2", captures: 30, sampled: 20, identical: true, differing: [] }]);
    expect(JSON.parse(w.file("graph.json"))).toEqual(before);
    const kept = ALL.find((m) => !w.queried().includes(`${m}.oml`)) as string;
    expect(source(w, kept)).toMatchObject({ studioVersion: "11.2", renderedBy: "11.1" });
    expect(source(w, RARE)).not.toHaveProperty("renderedBy");
    expect(existsSync(join(w.out, "s", "renderer-check"))).toBe(false);

    w.calls = [];
    expect((await w.import(ALL)).rendererChecks).toEqual([]);
    expect(w.queried()).toEqual([]);

    w.version = { oml: "2.10.0", serviceStudio: "11.3" };
    await w.import(ALL);
    const keptTwice = ALL.filter((m) => source(w, m).renderedBy === "11.1");
    expect(keptTwice.length).toBeGreaterThan(0);
  });

  it("reads everything again when one rare construct is written differently, like a cold import", async () => {
    const w = await updated();
    w.render = (code) => code.replace("call.IsDisabled = true;", "call.Enabled = false;");
    const result = await w.import(ALL);
    expect(w.queried().sort()).toEqual(ALL.map((m) => `${m}.oml`));
    expect(result.rendererChecks).toEqual([{ from: "11.1", to: "11.2", captures: 30, sampled: 20, identical: false, differing: [RARE] }]);
    const warm = artifacts(w);
    rmSync(w.out, { recursive: true });
    await w.import(ALL);
    expect(artifacts(w)).toEqual(warm);
  });

  it("remembers a difference when the run stops before reading everything", async () => {
    const w = await updated();
    w.render = (code, module) => (module === RARE ? code.replace("IsDisabled = true", "IsDisabled = false") : code);
    const stopped: OmlRunner = async (args) => {
      if (args[0] === "query" && w.queried().length >= 20) throw new Error("stopped");
      return w.run(args);
    };
    expect((await w.import(ALL, { run: stopped })).written).toBe(false);
    w.calls = [];
    const result = await w.import(ALL);
    expect(w.queried()).toHaveLength(10); // all that still come from the old build, no sample
    expect(result).toMatchObject({ written: true, rendererChecks: [{ sampled: 0, identical: false }] });
    expect(w.edges()).toContain(`${RARE} > ${ALL[0]}/ServerAction/Go`);
  });

  it("neither keeps nor marks anything when a sampled module cannot be read", async () => {
    const w = await updated();
    const graph = w.file("graph.json");
    const run: OmlRunner = async (args) => {
      if (args[0] === "query" && args[1].includes(RARE)) throw new Error("no answer");
      return w.run(args);
    };
    expect(await w.import(ALL, { run })).toMatchObject({ written: false, missing: [RARE] });
    expect(w.file("graph.json")).toBe(graph);
    expect(source(w, RARE)).toMatchObject({ studioVersion: "11.1" });
  });

  it("does not take another order of the same code for a difference", async () => {
    const w = new Workspace();
    w.put("a.oml", { name: ALL[0] });
    const flow = (first: string, second: string): string =>
      [
        "(OutSystems.Model.IESpace eSpace) => {",
        "/*** creating IServerAction 'Go' ***/",
        'var go = eSpace.CreateServerAction("Go");',
        "var start = go.CreateNode<OutSystems.Model.Logic.Nodes.IStartNode>();",
        'var check = go.CreateNode<OutSystems.Model.Logic.Nodes.IIfNode>("Check").ConnectedBelow(start);',
        'check.SetCondition("True");',
        ...[first, second].map((n) => `var ${n} = go.CreateNode<OutSystems.Model.Logic.Nodes.IAssignNode>("${n}");`),
        "check.TrueTarget = yes;",
        "check.FalseTarget = no;",
        "}"
      ].join("\r\n");
    w.render = () => flow("yes", "no");
    await w.import([ALL[0]]);
    w.version = { oml: "2.10.0", serviceStudio: "11.2" };
    w.render = () => flow("no", "yes");
    expect((await w.import([ALL[0]])).rendererChecks).toMatchObject([{ identical: true }]);
    w.version = { oml: "2.10.0", serviceStudio: "11.3" };
    w.render = () => flow("no", "yes").replace("check.TrueTarget = yes", "check.TrueTarget = no").replace("check.FalseTarget = no", "check.FalseTarget = yes");
    expect((await w.import([ALL[0]])).rendererChecks).toMatchObject([{ identical: false, differing: [ALL[0]] }]);
  });

  it("chooses modules that cover every construct, the largest, and no fewer than the minimum", () => {
    const modules = Array.from({ length: 100 }, (_, i) => ({ module: `m${i}`, bytes: 1000 * i, features: ["common", `f${i % 7}`] }));
    modules[3].features.push("only here");
    const sample = chooseSample(modules, 20);
    expect(sample).toHaveLength(20);
    expect(sample).toEqual(expect.arrayContaining(["m3", "m99"]));
    const covered = new Set(modules.filter((m) => sample.includes(m.module)).flatMap((m) => m.features));
    expect(covered).toEqual(new Set(modules.flatMap((m) => m.features)));
    expect(chooseSample(modules, 1).length).toBeLessThan(10);
    expect(chooseSample(modules.slice(0, 5), 20)).toHaveLength(5);
    expect(chooseSample([], 20)).toEqual([]);
  });
});
