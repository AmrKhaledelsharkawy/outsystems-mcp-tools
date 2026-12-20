import { z, type ZodRawShape, type ZodType } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { OsgraphConfig } from "../config.js";
import { readGraphCompleteness, readSnapshot, resolveScopeSnapshotPath, type Snapshot } from "../graph/index.js";
import { loadLayerRules, type LayerRules } from "../layers/rules.js";
import { ScopeStore } from "../scopes/store.js";
import { OsgraphToolError } from "../errors.js";
import { runGraphifyPath, type GraphifyPathResult, type RunGraphifyPathOptions } from "../graphify/path.js";
import {
  NO_SNAPSHOT_COMPLETENESS,
  UNKNOWN_COMPLETENESS,
  type GraphCompleteness,
  type OsgraphError,
  type ToolResponse
} from "../types.js";

/** Context handed to every tool handler by the server. Every accessor is injectable for tests. */
export interface ToolContext {
  config: OsgraphConfig;
  env: Record<string, string | undefined>;
  now: () => Date;
  /** Lazily loads + caches `layer-rules.json` (the package copy unless overridden). */
  loadRules: () => LayerRules;
  /** `<graphDir>/<scope>/graph.json` (ADR-0005). */
  snapshotPath: (scope: string) => string;
  scopeStore: ScopeStore;
  /** Diagnostic line sink; the server binds it to stderr. NEVER stdout (MCP transport). */
  log: (line: string) => void;
  /** Runs `graphify path` (real spawn by default). */
  runGraphifyPath: (options: RunGraphifyPathOptions) => Promise<GraphifyPathResult>;
}

export interface ToolContextOverrides extends Partial<Omit<ToolContext, "config">> {
  /** Layer rules file to load instead of the package copy. */
  layerRulesPath?: string;
}

export function createToolContext(config: OsgraphConfig, overrides: ToolContextOverrides = {}): ToolContext {
  let rules: LayerRules | undefined;

  const ctx: ToolContext = {
    config,
    env: overrides.env ?? process.env,
    now: overrides.now ?? (() => new Date()),
    loadRules:
      overrides.loadRules ??
      (() => {
        if (rules === undefined) rules = loadLayerRules(overrides.layerRulesPath);
        return rules;
      }),
    snapshotPath: overrides.snapshotPath ?? ((scope: string) => resolveScopeSnapshotPath(config.graphDir, scope)),
    scopeStore: overrides.scopeStore ?? new ScopeStore(config.scopesDir),
    log: overrides.log ?? ((line: string) => process.stderr.write(`${line}\n`)),
    runGraphifyPath: overrides.runGraphifyPath ?? runGraphifyPath
  };
  return ctx;
}

/** One osgraph MCP tool. */
export interface OsgraphTool<Shape extends ZodRawShape = ZodRawShape> {
  name: string;
  description: string;
  inputSchema: Shape;
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResponse>;
}

/** Serialises a `ToolResponse` into MCP content; `isError` is set when the response carries an error. */
export function toCallToolResult(response: ToolResponse): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(response) }],
    ...(response.error ? { isError: true } : {})
  };
}

export function okResponse<T>(result: T, graphCompleteness: GraphCompleteness): ToolResponse<T> {
  return { result, graphCompleteness };
}

export function errorResponse(
  error: OsgraphError,
  graphCompleteness: GraphCompleteness = NO_SNAPSHOT_COMPLETENESS
): ToolResponse<never> {
  return { error, graphCompleteness };
}

/** Placeholder handler shared by every S1 stub. */
export function notImplemented(toolName: string): ToolResponse<never> {
  return errorResponse({
    code: "NOT_IMPLEMENTED",
    message: `osgraph tool '${toolName}' is not implemented yet.`
  });
}

/**
 * OSG-011: completeness of the addressed scope's snapshot — `{0,null}` when no scope is addressed or
 * none exists, `completenessUnknown: true` when a snapshot exists but could not be read (F7).
 */
export function completenessFor(ctx: ToolContext, scope: string | undefined): GraphCompleteness {
  if (scope === undefined) return NO_SNAPSHOT_COMPLETENESS;
  let path: string;
  try {
    path = ctx.snapshotPath(scope);
  } catch (err) {
    // A name that is not a valid scope segment can hold no snapshot: same answer as before the
    // resolver validated it (the hand-joined path simply did not exist).
    if (err instanceof OsgraphToolError && err.code === "SCOPE_INVALID") return NO_SNAPSHOT_COMPLETENESS;
    throw err;
  }
  try {
    return readGraphCompleteness(path);
  } catch {
    return UNKNOWN_COMPLETENESS;
  }
}

/**
 * The scope a response's `graphCompleteness` is measured against, taken defensively from raw tool
 * arguments: anything that is not a non-empty string addresses no scope (F2 — `scope` may itself be
 * the field the strict schema rejected, and the rejection still has to answer in the normal
 * envelope rather than crash).
 */
export function scopeArg(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/**
 * F2 (goal.md decision log, 2026-10-30): registering a strict zod schema with the SDK makes it
 * reject bad arguments BEFORE the handler runs, so the caller gets a bare MCP `-32602` with no
 * `graphCompleteness` — the one response shape OSG-011's "every osgraph tool response" rule has to
 * cover, since a caller typo is the commonest way to reach a tool. Each tool therefore registers the
 * permissive shape this builds — same field names, same `.describe()` text, so tool discovery still
 * documents the surface — and calls `parseInput` with the strict schema inside its handler.
 */
export function permissiveShape(strict: z.ZodObject<ZodRawShape>): ZodRawShape {
  const out: Record<string, ZodType> = {};
  for (const [key, field] of Object.entries(strict.shape)) {
    const description = (field as ZodType).description;
    const permissive = z.unknown().optional();
    out[key] = description === undefined ? permissive : permissive.describe(description);
  }
  return out as ZodRawShape;
}

/**
 * The strict check, inside the handler. A rejection becomes `INPUT_INVALID` whose message names the
 * offending field(s) and whose `details.issues` carries the structured zod issues, so `runTool`
 * answers it in the normal envelope with `graphCompleteness`.
 */
export function parseInput<T>(strict: z.ZodType<T>, args: Record<string, unknown>, toolName: string): T {
  const parsed = strict.safeParse(args);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((i) => ({
    path: i.path.map((p) => String(p)).join("."),
    code: i.code,
    message: i.message
  }));
  const fields = [...new Set(issues.map((i) => (i.path.length > 0 ? i.path : "(root)")))];
  throw new OsgraphToolError(
    "INPUT_INVALID",
    `${toolName}: invalid input for ${fields.length === 1 ? "field" : "fields"} ${fields.map((f) => `'${f}'`).join(", ")}: ` +
      issues.map((i) => `${i.path.length > 0 ? i.path : "(root)"}: ${i.message}`).join("; "),
    { tool: toolName, fields, issues }
  );
}

/**
 * Runs a handler body and maps exceptions to error responses that still carry `graphCompleteness`
 * (OSG-011 — also on error responses, when a snapshot exists). `OsgraphToolError` keeps its code,
 * message and details verbatim (the client already redacted them); anything else becomes
 * `INTERNAL_ERROR`.
 */
export async function runTool<T>(
  ctx: ToolContext,
  scope: string | undefined,
  body: () => Promise<{ result: T; graphCompleteness?: GraphCompleteness }>
): Promise<ToolResponse<T>> {
  try {
    const out = await body();
    return okResponse(out.result, out.graphCompleteness ?? completenessFor(ctx, scope));
  } catch (err) {
    const completeness = completenessFor(ctx, scope);
    if (err instanceof OsgraphToolError) {
      const error: OsgraphError = { code: err.code, message: err.message };
      if (err.details !== undefined) error.details = err.details;
      return errorResponse(error, completeness);
    }
    return errorResponse(
      { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
      completeness
    );
  }
}

/** Reads a scope's snapshot; `SCOPE_NOT_FOUND` when neither snapshot nor scope file exists, else `SNAPSHOT_MISSING`. */
export function loadSnapshot(ctx: ToolContext, scope: string): { snapshot: Snapshot; path: string } {
  const path = ctx.snapshotPath(scope);
  let snapshot: Snapshot;
  try {
    snapshot = readSnapshot(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      if (!ctx.scopeStore.exists(scope)) ctx.scopeStore.read(scope); // throws SCOPE_NOT_FOUND
      throw new OsgraphToolError(
        "SNAPSHOT_MISSING",
        `scope '${scope}' has no snapshot yet (expected ${path}); build the scope first (reextract or import-oml)`,
        { scope, path }
      );
    }
    throw new OsgraphToolError("SNAPSHOT_MISSING", `snapshot for scope '${scope}' at ${path} is unreadable: ${(err as Error).message}`, {
      scope,
      path
    });
  }
  if (!Array.isArray(snapshot.nodes) || !Array.isArray(snapshot.links)) {
    throw new OsgraphToolError("SNAPSHOT_MISSING", `snapshot for scope '${scope}' at ${path} is not a node-link graph`, { scope, path });
  }
  return { snapshot, path };
}
