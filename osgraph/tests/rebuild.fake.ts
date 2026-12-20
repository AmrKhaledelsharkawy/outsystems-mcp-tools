/**
 * Fixture modules and a capture writer for tests (no Service Studio, no reader executable).
 *
 * Serves **synthetic** modules only — `demoportal`, `demoservices`, `x` and the generated `wide` —
 * so this file and every test that uses it can be published (see `PROVENANCE.md`).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { unfence } from "../src/extract/index.js";
import { RawModuleWriter, type RawElementKind } from "../src/rebuild/raw.js";
import { restMethodName, restModeOf, splitIntegrations } from "../src/rest/split.js";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

export interface ServiceStudioApp {
  key: string;
  name: string;
  kind: string;
  version: string;
  description: string;
  isOpen: boolean;
  isReference: boolean;
  moduleType: string;
}

/** One entry of a module's element listing. */
export interface ServiceStudioElementName {
  Name: string;
  Description?: string;
  UIFlow?: string;
  IsReferenced?: boolean;
  [extra: string]: unknown;
}
/**
 * Reads a fixture text with its line endings normalised to LF first. A fixture checked out on a
 * Windows runner (`core.autocrlf=true`) arrives as CRLF and the same file on ubuntu as LF; without
 * this, the bytes the fake serves — and so every raw file and snapshot — would differ between the
 * two CI legs.
 */
const read = (rel: string): string => unfence(readFileSync(join(fixtures, rel), "utf8").replace(/\r\n/g, "\n"));
/** Service Studio answers with CRLF line endings; the `demoportal` texts are served that way on purpose. */
const crlf = (text: string): string => text.replace(/\n/g, "\r\n");

export interface NamesListing {
  screens: ServiceStudioElementName[];
  blocks: ServiceStudioElementName[];
  cacts: ServiceStudioElementName[];
  sacts: ServiceStudioElementName[];
  services?: ServiceStudioElementName[];
}
export const readNames = (rel: string): NamesListing => JSON.parse(readFileSync(join(fixtures, rel), "utf8")) as NamesListing;

export interface FakeModule {
  app: ServiceStudioApp;
  dataModel: string;
  structures: string;
  /** #90: `getIntegrations` text; only served (and only called) for `_API` / `_IS` modules. */
  integrations?: string;
  screens: ServiceStudioElementName[];
  blocks: ServiceStudioElementName[];
  clientActions: ServiceStudioElementName[];
  serverActions: ServiceStudioElementName[];
  /** `SL_*` actions a Service module publishes. Optional: absent means the module declares none. */
  serviceActions?: ServiceStudioElementName[];
  texts: Record<string, string>; // `<Kind>/<Name>` → text
}

export function app(name: string, overrides: Partial<ServiceStudioApp> = {}): ServiceStudioApp {
  return {
    key: `key-${name}`,
    name,
    kind: "eSpace",
    version: "1.0",
    description: "",
    isOpen: true,
    isReference: false,
    moduleType: "Reactive",
    ...overrides
  };
}

export interface ListingOptions {
  /**
   * Override every listing entry's `IsReferenced` to `false`, so the S6-audit-F3 filter fetches all
   * of them. The default is the listing as written, which carries the realistic mix; tests that need
   * the ADR-0008 duplicate-name path, or the text of a referenced-only entry, pass `false` here.
   */
  referencedOnly?: false;
}

export function withIsReferenced(entries: ServiceStudioElementName[], value: boolean): ServiceStudioElementName[] {
  return entries.map((e) => ({ ...e, IsReferenced: value }));
}

/**
 * The synthetic Reactive module `demoportal` (`fixtures/synthetic/demoportal/`). It is the published
 * stand-in for the real capture this fake used to serve, and is built to carry the same SHAPES, each
 * on purpose — the numbers are this fixture's own, not the real module's:
 *
 * | shape | where |
 * |---|---|
 * | more elements of every kind than the width-4 pool holds | 5 screens, 8 blocks (5 fetched), 5 client actions, 6 server actions (5 fetched) |
 * | a duplicate block name across two UI flows (ADR-0008) | `Card` in `Common` and in `DemoPatterns` |
 * | commented externals (ADR-0006) | 12 `// I…Signature` lines in `module/dataModel.txt`, the first behind `var eSpace = …` as Studio writes it |
 * | an uncommented, opaque `AddDependency` | `legacySource` in `DemoVisit` |
 * | a mixed `IsReferenced` listing | `Card` ×2, `OtpPanel` and `CNF_ExternalPage` are referenced-only; everything else is not |
 * | action flows and UI bindings | `screen/SignIn.txt`, mirroring a sign-in screen's wiring |
 * | an edge to a local element that is never read (placeholder, ADR-0009) | `SignIn` navigates to `MainFlow/Dashboard`, which the listing does not contain |
 *
 * Its texts are served with CRLF line endings, as Service Studio returns them.
 */
export const DEMO_PORTAL = "demoportal";
export function demoPortalModule(options: ListingOptions = {}): FakeModule {
  const names = readNames("synthetic/demoportal/names.json");
  const asListed = (entries: ServiceStudioElementName[]): ServiceStudioElementName[] =>
    options.referencedOnly === false ? withIsReferenced(entries, false) : entries;
  const texts: Record<string, string> = {};
  const load = (kind: string, dir: string, entries: ServiceStudioElementName[]): void => {
    for (const e of entries) texts[`${kind}/${String(e.Name)}`] = crlf(read(`synthetic/demoportal/${dir}/${String(e.Name)}.txt`));
  };
  load("Screen", "screen", names.screens);
  load("Block", "block", names.blocks);
  load("ClientAction", "clientAction", names.cacts);
  load("ServerAction", "serverAction", names.sacts);
  return {
    app: app(DEMO_PORTAL),
    dataModel: crlf(read("synthetic/demoportal/module/dataModel.txt")),
    structures: crlf(read("synthetic/demoportal/module/structures.txt")),
    screens: asListed(names.screens),
    blocks: asListed(names.blocks),
    clientActions: asListed(names.cacts),
    serverActions: asListed(names.sacts),
    texts
  };
}

/**
 * The synthetic Service module `demoservices`: three `SL_*` service actions, every one of them
 * `IsReferenced: true`, and nothing else to list. Its service actions therefore cost zero element
 * fetches unless the F3 escape hatch is on, which is the case the published suite had no fixture for.
 */
export const DEMO_SERVICES = "demoservices";
export function demoServicesModule(): FakeModule {
  const names = readNames("synthetic/demoservices/names.json");
  const services = names.services ?? [];
  const texts: Record<string, string> = {};
  // Served only when the escape hatch fetches them anyway; derived from the one synthetic server action.
  const template = read("synthetic/serverAction-BL_IsCodePatternValid.txt");
  for (const s of services) texts[`ServerAction/${String(s.Name)}`] = template.split("BL_IsCodePatternValid").join(String(s.Name));
  return {
    app: app(DEMO_SERVICES, { moduleType: "Service" }),
    dataModel: read("synthetic/demoservices/module/dataModel.txt"),
    structures: read("synthetic/demoservices/module/structures.txt"),
    screens: names.screens,
    blocks: names.blocks,
    clientActions: names.cacts,
    serverActions: names.sacts,
    serviceActions: services,
    texts
  };
}

export function syntheticXModule(): FakeModule {
  return {
    app: app("x"),
    dataModel: read("synthetic/entities.txt"),
    structures: read("synthetic/structures.txt"),
    screens: [],
    blocks: [],
    clientActions: [{ Name: "OSM004ToggleFlag", IsReferenced: false }],
    serverActions: [{ Name: "BL_IsCodePatternValid", IsReferenced: false }],
    texts: {
      "ClientAction/OSM004ToggleFlag": read("synthetic/clientAction-OSM004ToggleFlag.txt"),
      "ServerAction/BL_IsCodePatternValid": read("synthetic/serverAction-BL_IsCodePatternValid.txt")
    }
  };
}

/**
 * A module with `count` client actions, all derived from the one synthetic capture (OSG-016 §A6).
 * The real fixtures top out at 3 elements of a kind, which is below the default pool width and so
 * cannot show a pool at full stretch; this one can. Names are zero-padded so a test can make the
 * fake answer in reverse by deriving a delay from the name.
 */
export function syntheticWideModule(count: number, name = "wide"): FakeModule {
  const template = read("synthetic/clientAction-OSM004ToggleFlag.txt");
  const names = Array.from({ length: count }, (_, i) => `A_Act${String(i).padStart(2, "0")}`);
  const texts: Record<string, string> = {};
  for (const n of names) texts[`ClientAction/${n}`] = template.split("OSM004ToggleFlag").join(n);
  return {
    app: app(name),
    dataModel: read("synthetic/entities.txt"),
    structures: read("synthetic/structures.txt"),
    screens: [],
    blocks: [],
    clientActions: names.map((n) => ({ Name: n, IsReferenced: false })),
    serverActions: [],
    texts
  };
}


/**
 * Writes one raw capture per module, the way an import does: each element text under its kind, the
 * listing's `IsReferenced` entries left out, REST methods split from `integrations`.
 */
export function captureModules(
  graphDir: string,
  scope: string,
  modules: FakeModule[],
  capturedAt = "2026-10-30T12:00:00.000Z",
  /** Elements whose read failed: left out of the capture and named in the manifest. */
  skip: Array<{ module: string; kind: string; name: string }> = []
): void {
  for (const m of modules) {
    const writer = new RawModuleWriter(graphDir, scope, m.app.name);
    writer.add({ kind: "dataModel", manifestKind: "Entity", call: "fixture", text: m.dataModel });
    writer.add({ kind: "structures", manifestKind: "Structure", call: "fixture", text: m.structures });
    let referencedOnly = 0;
    const skipped: Array<{ kind: string; name: string; reason: string }> = [];
    const put = (kind: RawElementKind, entries: ServiceStudioElementName[], flowed: boolean): void => {
      for (const e of entries) {
        if (e.IsReferenced === true) {
          referencedOnly++;
          continue;
        }
        if (skip.some((x) => x.module === m.app.name && x.kind === kind && x.name === e.Name)) {
          skipped.push({ kind, name: e.Name, reason: "TOOL_ERROR" });
          continue;
        }
        const text = m.texts[`${kind}/${e.Name}`];
        if (text === undefined) continue;
        writer.add({ kind, manifestKind: kind, call: "fixture", name: e.Name, text, ...(flowed ? { uiFlow: e.UIFlow ?? "" } : {}) });
      }
    };
    put("Screen", m.screens, true);
    put("Block", m.blocks, true);
    put("ClientAction", m.clientActions, false);
    put("ServerAction", [...m.serverActions, ...(m.serviceActions ?? [])], false);
    const mode = restModeOf(m.app.name);
    if (mode !== undefined && m.integrations !== undefined) {
      for (const x of splitIntegrations(m.integrations, mode)) {
        const kind: RawElementKind = x.consumed ? "ConsumedRestMethod" : "RestMethod";
        writer.add({ kind, manifestKind: kind, call: "fixture", name: restMethodName(x.api, x.method), text: x.text });
      }
    }
    writer.writeManifest({
      moduleType: m.app.moduleType,
      capturedAt,
      moduleKey: m.app.key,
      moduleVersion: m.app.version,
      referencedOnlyCount: referencedOnly,
      skipped
    });
  }
}
