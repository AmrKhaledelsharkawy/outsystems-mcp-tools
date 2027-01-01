import { existsSync } from "node:fs";
import { join } from "node:path";
import type { OsgraphErrorCode } from "./types.js";

/** Thrown by `loadConfig` when the environment cannot yield a usable configuration. */
export class OsgraphConfigError extends Error {
  readonly code: OsgraphErrorCode;
  constructor(code: OsgraphErrorCode, message: string) {
    super(message);
    this.name = "OsgraphConfigError";
    this.code = code;
  }
}

export interface OsgraphConfig {
  /** Where snapshots live: `<graphDir>/<scope>/graph.json`. */
  graphDir: string;
  /** Where scope files live: `<scopesDir>/<scope>.json` (ADR-0005). */
  scopesDir: string;
  /** Graphify executable used by `queryPath` (ADR-0003: pinned, never `install`/`hook install`). */
  graphifyBin: string;
  /** Reuse the extraction of unchanged captures (ADR-0019). `OSGRAPH_BUILD_CACHE=off` turns it off. */
  buildCache: boolean;
}

export const ENV_GRAPH_DIR = "OSGRAPH_GRAPH_DIR";
export const ENV_SCOPES_DIR = "OSGRAPH_SCOPES_DIR";
export const ENV_GRAPHIFY_BIN = "OSGRAPH_GRAPHIFY_BIN";
export const ENV_BUILD_CACHE = "OSGRAPH_BUILD_CACHE";

export interface LoadConfigOptions {
  /** Defaults to `process.cwd()`. */
  cwd?: string;
  /** Injectable for tests; defaults to `fs.existsSync`. */
  existsSync?: (path: string) => boolean;
}

type Env = Record<string, string | undefined>;

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

/** Pure (given `env` + options): builds the runtime configuration from environment variables. */
export function loadConfig(env: Env, options: LoadConfigOptions = {}): OsgraphConfig {
  const cwd = options.cwd ?? process.cwd();
  const exists = options.existsSync ?? existsSync;
  return {
    graphDir: nonEmpty(env[ENV_GRAPH_DIR]) ?? join(cwd, ".osgraph"),
    scopesDir:
      nonEmpty(env[ENV_SCOPES_DIR]) ??
      (exists(join(cwd, "osgraph")) ? join(cwd, "osgraph", "scopes") : join(cwd, "scopes")),
    graphifyBin: nonEmpty(env[ENV_GRAPHIFY_BIN]) ?? "graphify",
    buildCache: nonEmpty(env[ENV_BUILD_CACHE])?.toLowerCase() !== "off"
  };
}
