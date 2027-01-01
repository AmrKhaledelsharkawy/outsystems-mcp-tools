#!/usr/bin/env node
import { loadConfig, OsgraphConfigError, type OsgraphConfig } from "./config.js";
import { resolveScopeSnapshotPath } from "./graph/io.js";
import { loadLayerRules } from "./layers/rules.js";
import { reextractScope } from "./reextract.js";
import { createOmlRunner, fingerprintReader, importOml, requireExecutable } from "./oml/import.js";
import { computeGraphStatus, formatGraphStatus } from "./status/graphStatus.js";
import { auditScope, DEFAULT_K, DEFAULT_SEED, formatReport } from "./audit/index.js";
import { readScope } from "./scopes/index.js";
import { parseArgs, USAGE } from "./cli/args.js";
import { startServer } from "./server.js";
import { CliUsageError, formatQueryResponse, isQueryCommand, runQueryCommand, type QueryCommand } from "./cli/query.js";
import { join } from "node:path";
import { createToolContext } from "./tools/tool.js";

const EXIT_CONFIG = 2;
const EXIT_FATAL = 1;
const EXIT_USAGE = 64;

/**
 * Writes the message to stderr and exits once the write has flushed.
 * On Windows, pipes are asynchronous: a synchronous `process.exit` right after
 * `stderr.write` can truncate the message the host captures.
 */
function fail(code: number, message: string): void {
  process.exitCode = code;
  process.stderr.write(`osgraph: ${message}\n`, () => process.exit(code));
}

async function runImportOml(config: OsgraphConfig, options: Record<string, string>): Promise<void> {
  const { scope: scopeName, input } = options;
  if (scopeName === undefined || scopeName === "true" || input === undefined || input === "true") {
    fail(EXIT_USAGE, `import-oml needs --scope <name> and --input <folder>.\n${USAGE}`);
    return;
  }
  const scope = readScope(config.scopesDir, scopeName);
  const dryRun = options["dry-run"] === "true";
  const reader = requireExecutable(options.reader);
  const result = await importOml({
    scope,
    inputDir: input,
    outDir: options.out ?? join(options["graph-dir"] ?? config.graphDir, "_oml"),
    liveGraphDir: options["graph-dir"] ?? config.graphDir,
    rules: loadLayerRules(),
    run: createOmlRunner(reader),
    readerFingerprint: fingerprintReader(reader),
    dryRun,
    allowPartial: options["allow-partial"] === "true",
    buildCache: config.buildCache && options["no-build-cache"] === undefined,
    ...(options.quiet === "true" ? {} : { onProgress: (line: string) => process.stderr.write(`${line}\n`) })
  });
  if (options.json === "true") {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const lines = [
      `import-oml '${result.scope}' (EXPERIMENTAL; reader ${result.omlVersion})`,
      `  ${result.added.length} added, ${result.changed.length} changed, ${result.unchanged} unchanged, ` +
        `${result.missing.length} missing, ${result.duplicates.length} duplicated, ${result.failed.length} failed`,
      ...result.rendererChecks.map(
        (c) =>
          `  Service Studio ${c.from} -> ${c.to}: ${c.sampled} of ${c.captures} capture(s) read again to compare, ` +
          (c.identical ? "no difference, the others kept" : "different, all read again")
      ),
      ...result.missing.map((m) => `  MISSING    ${m}`),
      ...result.duplicates.map((d) => `  DUPLICATE  ${d.module}: ${d.files.join(", ")}`),
      ...result.failed.map((f) => `  FAILED     ${f.file}: ${f.message}`),
      result.written
        ? `  graph.json  ${result.nodeCount} nodes, ${result.edgeCount} edges, ${result.violationCount} violation(s)\n` +
          `  flows.json  ${result.flowActionCount} actions, ${result.flowNodeCount} flow nodes, ` +
          `${result.unknownNodeCount} unknown, ${result.parseErrorCount} parse error(s)\n` +
          `  query with: --graph-dir ${result.outDir} --scope ${result.scope}`
        : dryRun
          ? "  dry run: nothing written"
          : "  nothing written (use --allow-partial to accept missing modules)"
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
  }
  if (!result.written && !dryRun) process.exitCode = EXIT_FATAL;
}

async function runReextract(config: OsgraphConfig, options: Record<string, string>): Promise<void> {
  const scopeName = options.scope;
  if (scopeName === undefined || scopeName === "true") {
    fail(EXIT_USAGE, `reextract needs --scope <name>.\n${USAGE}`);
    return;
  }
  const graphDir = options["graph-dir"] ?? config.graphDir;
  const scope = readScope(config.scopesDir, scopeName);
  const result = reextractScope({
    scope,
    graphDir,
    snapshotPath: resolveScopeSnapshotPath(graphDir, scope.name),
    rules: loadLayerRules(),
    buildCache: config.buildCache && options["no-build-cache"] === undefined,
    ...(options.quiet === "true" ? {} : { onProgress: (line: string) => process.stderr.write(`${line}\n`) })
  });
  if (options.json === "true") {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  const lines = [
    `scope '${result.scope}': ${result.modules.length} module(s) re-extracted in ${result.durationMs} ms`,
    `  graph.json  ${result.nodeCount} nodes, ${result.edgeCount} edges, ${result.violationCount} violation(s)`,
    `  flows.json  ${result.flowActionCount} actions, ${result.flowNodeCount} flow nodes, ` +
      `${result.unknownNodeCount} unknown, ${result.parseErrorCount} parse error(s)`
  ];
  if (result.unknownNodeTypes.length > 0) lines.push(`  unknown node types: ${result.unknownNodeTypes.join(", ")}`);
  for (const m of result.missingCaptures) lines.push(`  NO CAPTURE  ${m.module}: ${m.code}`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

/** #66 `osgraph status`: offline, read-only freshness report for one scope's local snapshot. */
function runStatus(config: OsgraphConfig, options: Record<string, string>): void {
  const scopeName = options.scope;
  if (scopeName === undefined || scopeName === "true") {
    fail(EXIT_USAGE, `status needs --scope <name>.
${USAGE}`);
    return;
  }
  const graphDir = options["graph-dir"] ?? config.graphDir;
  const scope = readScope(config.scopesDir, scopeName);
  const result = computeGraphStatus(graphDir, scope.name, scope.modules);
  process.stdout.write(options.json === "true" ? `${JSON.stringify(result, null, 2)}
` : `${formatGraphStatus(result)}
`);
}

/** #70 `osgraph impact | flow | path`: offline mirrors of the MCP query tools. */
async function runQuery(command: QueryCommand, config: OsgraphConfig, options: Record<string, string>): Promise<void> {
  const ctx = createToolContext(options["graph-dir"] !== undefined ? { ...config, graphDir: options["graph-dir"] } : config);
  let response;
  try {
    response = await runQueryCommand(command, options, ctx);
  } catch (err) {
    if (err instanceof CliUsageError) {
      fail(EXIT_USAGE, `${err.message}\n${USAGE}`);
      return;
    }
    throw err;
  }
  process.stdout.write(
    options.json === "true" ? `${JSON.stringify(response, null, 2)}\n` : `${formatQueryResponse(command, response)}\n`
  );
  if (response.error) process.exitCode = EXIT_FATAL;
}

/** A non-negative integer flag, or `fallback` when absent; `null` when present but not a number. */
function intFlag(value: string | undefined, fallback: number): number | null {
  if (value === undefined) return fallback;
  // Plain decimal digits only: `Number("")`/`Number(" ")` is 0 (which would silently disable the
  // circuit breaker), and `0x10` / `1e2` are not what anyone means on a command line.
  if (!/^\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

/** #67 `osgraph audit`: offline accuracy audit of a scope's snapshot against its raw texts. */
function runAudit(config: OsgraphConfig, options: Record<string, string>): void {
  const scopeName = options.scope;
  if (scopeName === undefined || scopeName === "true") {
    fail(EXIT_USAGE, `audit needs --scope <name>.
${USAGE}`);
    return;
  }
  const k = intFlag(options.k, DEFAULT_K);
  if (k === null || k < 1) {
    fail(EXIT_USAGE, `--k must be an integer >= 1.
${USAGE}`);
    return;
  }
  if (options.seed === "true") {
    fail(EXIT_USAGE, `--seed needs a value.
${USAGE}`);
    return;
  }
  const graphDir = options["graph-dir"] ?? config.graphDir;
  const scope = readScope(config.scopesDir, scopeName);
  const report = auditScope({ graphDir, scope: scope.name, k, seed: options.seed ?? DEFAULT_SEED });
  process.stdout.write(options.json === "true" ? `${JSON.stringify(report, null, 2)}
` : formatReport(report));
}

const { command, options } = parseArgs(process.argv.slice(2));

if (options.help === "true" || command === "help") {
  process.stdout.write(USAGE);
} else {
  let config: OsgraphConfig | undefined;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    fail(EXIT_CONFIG, err instanceof OsgraphConfigError ? `${err.code}: ${err.message}` : String(err));
  }

  if (config !== undefined) {
    if (command === "import-oml") {
      runImportOml(config, options).catch((err: unknown) => {
        fail(EXIT_FATAL, err instanceof Error ? err.message : String(err));
      });
    } else if (command === "reextract") {
      runReextract(config, options).catch((err: unknown) => {
        fail(EXIT_FATAL, err instanceof Error ? err.message : String(err));
      });
    } else if (command === "status") {
      try {
        runStatus(config, options);
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        fail(EXIT_FATAL, `${typeof code === "string" ? `${code}: ` : ""}${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (command === "audit") {
      try {
        runAudit(config, options);
      } catch (err) {
        fail(EXIT_FATAL, err instanceof Error ? err.message : String(err));
      }
    } else if (isQueryCommand(command)) {
      runQuery(command, config, options).catch((err: unknown) => {
        fail(EXIT_FATAL, err instanceof Error ? err.message : String(err));
      });
    } else if (command === "serve") {
      startServer(config).catch((err: unknown) => {
        fail(EXIT_FATAL, `fatal: ${err instanceof Error ? err.message : String(err)}`);
      });
    } else {
      fail(EXIT_USAGE, `unknown command '${command}'.\n${USAGE}`);
    }
  }
}
