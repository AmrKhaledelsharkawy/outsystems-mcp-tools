/**
 * What one module contributes to a scope's artifacts, and a cache of it (ADR-0019).
 *
 * Only work that depends on one capture is kept: the extracted nodes and edges, the settings it declares and
 * reads, and its part of `flows.json`. Everything that looks across modules (names, placeholders, site
 * properties, module edges, violations) is redone over the whole scope on every build.
 *
 * An entry is valid for exactly one capture content and one version of the code that produced it, so nothing
 * has to be invalidated by hand. The caller reads and verifies the capture first: a cached result never
 * stands in for a capture that is missing or damaged. Any problem with an entry means "compute it".
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { extractModule, type ExtractedModule, type FlowNamedText, type NamedText, type RestMethodNamedText } from "./extract/index.js";
import { parseSettings, settingReferences, type SettingsFile, type TextOwner } from "./extract/settings.js";
import { buildModuleFlows, moduleFlowsPart, summarizeModuleFlows, type FlowsPartSummary } from "./flows/index.js";
import type { ModuleFlows } from "./flows/types.js";
import { resolveScopeArtifactPaths, writeFileAtomic } from "./graph/io.js";
import { contentDigest, moduleFeatures } from "./moduleFacts.js";
import type { RawManifestEntry, RawModuleCapture } from "./rebuild/raw.js";

/** Bump when the entry layout changes. */
const ENTRY_FORMAT = 2;

export interface ModuleBuild {
  /** As `extractModule` returned it, before any scope-wide step. */
  extracted: ExtractedModule;
  settings: SettingsFile | null;
  /** The texts are reduced to the setting names in them. */
  owners: TextOwner[];
  flows: FlowsPartSummary;
  /** The constructs the module contains, see `moduleFeatures`. */
  features: string[];
  /** This module's element of `flows.json`, as the exact bytes to write. */
  flowsPart: Buffer;
}

/** Rebuilds a `ModuleTexts` from one capture, so `extractModule` sees exactly what it saw live. */
function textsFrom(capture: RawModuleCapture): Parameters<typeof extractModule>[0]["texts"] {
  const screens: FlowNamedText[] = [];
  const blocks: FlowNamedText[] = [];
  const clientActions: NamedText[] = [];
  const serverActions: NamedText[] = [];
  const restMethods: RestMethodNamedText[] = [];
  let dataModel = "";
  let structures = "";
  const flow = (e: RawManifestEntry & { text: string }): FlowNamedText => ({
    name: e.name ?? "",
    uiFlow: e.uiFlow ?? "",
    text: e.text
  });
  for (const entry of capture.texts) {
    switch (entry.kind) {
      case "Entity":
        dataModel = entry.text;
        break;
      case "Structure":
        structures = entry.text;
        break;
      case "Screen":
        screens.push(flow(entry));
        break;
      case "Block":
        blocks.push(flow(entry));
        break;
      case "ClientAction":
        clientActions.push({ name: entry.name ?? "", text: entry.text });
        break;
      case "ServerAction":
        serverActions.push({ name: entry.name ?? "", text: entry.text });
        break;
      case "RestMethod":
      case "ConsumedRestMethod":
        restMethods.push({ name: entry.name ?? "", text: entry.text, consumed: entry.kind === "ConsumedRestMethod" });
        break;
      default:
        break;
    }
  }
  return {
    dataModel,
    structures,
    screens,
    blocks,
    clientActions,
    serverActions,
    ...(restMethods.length > 0 ? { restMethods } : {})
  };
}

const OWNER_KINDS: readonly string[] = ["Screen", "Block", "ClientAction", "ServerAction", "RestMethod", "ConsumedRestMethod"];

export function buildModule(capture: RawModuleCapture): ModuleBuild {
  const { manifest } = capture;
  const extracted = extractModule({ module: manifest.module, moduleType: manifest.moduleType, texts: textsFrom(capture) });
  // The skips the capture recorded for failed element reads are part of the data, not of the run:
  // without them the snapshot would claim elements that were never read.
  for (const s of manifest.skipped) extracted.skipped.push({ kind: s.kind, name: s.name, reason: "TOOL_ERROR" });
  let settings: SettingsFile | null = null;
  const owners: TextOwner[] = [];
  for (const entry of capture.texts) {
    if (entry.kind === "Settings") settings = parseSettings(entry.text);
    else if (OWNER_KINDS.includes(entry.kind)) {
      owners.push({
        kind: entry.kind as TextOwner["kind"],
        name: entry.name ?? "",
        ...(entry.uiFlow === undefined ? {} : { uiFlow: entry.uiFlow }),
        text: settingReferences(entry.text)
      });
    }
  }
  const flows = buildModuleFlows(capture);
  const features = moduleFeatures(manifest.moduleType, extracted, settings, flows);
  return { extracted, settings, owners, flows: summarizeModuleFlows(flows), features, flowsPart: moduleFlowsPart(flows) };
}

/** `contentDigest` of a build, computed or cached. */
export function buildDigest({ extracted, settings, owners, flowsPart }: ModuleBuild): string {
  return contentDigest(extracted, settings, owners, JSON.parse(flowsPart.toString("utf8")) as ModuleFlows);
}

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

let fingerprint: string | undefined;

/**
 * Identifies the code behind a `ModuleBuild` by its own content, so a change to the extractor or the flow
 * parser can never be served stale results because somebody forgot to raise a number.
 */
export function extractorFingerprint(): string {
  if (fingerprint !== undefined) return fingerprint;
  const here = dirname(fileURLToPath(import.meta.url));
  const isCode = (name: string): boolean => /\.(js|ts)$/.test(name) && !name.endsWith(".d.ts");
  const files = readdirSync(here).filter((f) => /^(buildCache|moduleFacts|reextract)\./.test(f) && isCode(f));
  for (const dir of ["extract", "flows", "graph", "rebuild"]) {
    files.push(...readdirSync(join(here, dir)).filter(isCode).map((f) => `${dir}/${f}`));
  }
  fingerprint = sha256(
    [process.version, ...files.sort().map((f) => `${f} ${sha256(readFileSync(join(here, f)))}`)].join("\n")
  );
  return fingerprint;
}

/** The content of a capture, without its clock: taking the same texts again changes nothing. */
function keyOf(capture: RawModuleCapture): string {
  const { module, moduleType, skipped } = capture.manifest;
  const texts = capture.texts.map((t) => [t.kind, t.name ?? null, t.uiFlow ?? null, t.sha256 ?? sha256(t.text)]);
  return sha256(JSON.stringify([ENTRY_FORMAT, extractorFingerprint(), module, moduleType, skipped, texts]));
}

export class BuildCache {
  private readonly dir: string;
  private readonly used = new Set<string>();
  hits = 0;
  misses = 0;

  constructor(graphDir: string, scope: string) {
    this.dir = join(resolveScopeArtifactPaths(graphDir, scope).dir, "build-cache");
  }

  /** The module's build, from the cache when a sound entry for this very capture exists. */
  build(capture: RawModuleCapture): ModuleBuild {
    const file = `${encodeURIComponent(capture.manifest.module)}.entry`;
    this.used.add(file);
    const key = keyOf(capture);
    const cached = this.read(file, key);
    if (cached !== undefined) {
      this.hits++;
      return cached;
    }
    this.misses++;
    const built = buildModule(capture);
    this.write(file, key, built);
    return built;
  }

  /** Removes the entries of modules this build did not use. */
  prune(): void {
    try {
      for (const file of readdirSync(this.dir)) {
        if (file.endsWith(".entry") && !this.used.has(file)) rmSync(join(this.dir, file), { force: true });
      }
    } catch {
      /* no cache folder, or a locked file: a leftover entry is never read for another module */
    }
  }

  /** Entry: one line `{ key, sha256 }`, one line of JSON, then the flows part. The hash covers all after line one. */
  private read(file: string, key: string): ModuleBuild | undefined {
    try {
      const bytes = readFileSync(join(this.dir, file));
      const first = bytes.indexOf(10);
      const header = JSON.parse(bytes.toString("utf8", 0, first)) as { key?: string; sha256?: string };
      const body = bytes.subarray(first + 1);
      if (header.key !== key || header.sha256 !== sha256(body)) return undefined;
      const second = body.indexOf(10);
      const data = JSON.parse(body.toString("utf8", 0, second)) as Omit<ModuleBuild, "flowsPart">;
      return { ...data, flowsPart: body.subarray(second + 1) };
    } catch {
      return undefined;
    }
  }

  private write(file: string, key: string, { flowsPart, ...data }: ModuleBuild): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      const body = Buffer.concat([Buffer.from(`${JSON.stringify(data)}\n`, "utf8"), flowsPart]);
      writeFileAtomic(join(this.dir, file), [`${JSON.stringify({ key, sha256: sha256(body) })}\n`, body]);
    } catch {
      /* the cache only saves time: a full disk or a locked file must not fail the build */
    }
  }
}
