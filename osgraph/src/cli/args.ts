/**
 * CLI usage text and argument parsing, split out of `cli.ts` so it can be imported without running
 * the entry point. `cli.ts` loads configuration and may `process.exit` at module scope — importing
 * it from a test kills the test runner, which is how this split got made.
 */
export const USAGE = `osgraph — MCP server and offline tools

  osgraph                                 start the MCP server on stdio (default)
  osgraph reextract --scope <name>        rebuild graph.json + flows.json from <graphDir>/<scope>/raw/
                                          with NO Service Studio and no session token
  osgraph import-oml --scope <name> --input <folder> --reader <abs exe> [--dry-run]
                                          EXPERIMENTAL: build graph.json + flows.json from local .oml files.
                                          No Service Studio session, no token. Writes <graphDir>/_oml/<name>/;
                                          live captures are never touched
  osgraph status --scope <name>           report how fresh and complete the local snapshot is
                                          (offline, read-only; no Service Studio, no token)
  osgraph audit --scope <name>            sample edges and absent pairs, check them against the raw texts,
                                          report precision and recall (offline; see LIVE-AUDIT.md)
  osgraph impact --scope <name> --node <id> --direction dependents|dependencies
                                          what depends on / is depended on by a node (offline, reads graph.json)
  osgraph flow --scope <name> --element <id|name>
                                          the logic inside one element (offline, reads flows.json)
  osgraph path --scope <name> --from <id> --to <id>
                                          shortest path between two nodes (offline; needs the pinned graphify)
  osgraph --help

reextract options:
  --scope <name>     required; the scope to re-extract
  --graph-dir <dir>  override OSGRAPH_GRAPH_DIR
  --no-build-cache   extract every module again; do not read or write <graphDir>/<scope>/build-cache/
  --json             print the full result as JSON instead of a summary
  --quiet            no per-module progress on stderr

import-oml options:
  --scope <name>     required; only this scope's modules are read from --input
  --input <folder>   required; searched recursively for .oml files
  --reader <path>    required; absolute path of the model-reader executable (not bundled)
  --out <dir>        graph directory to write (default <graphDir>/_oml); query it with --graph-dir
  --dry-run          report additions, changes, missing and duplicate modules; write nothing
  --allow-partial    write the graph although some scope modules have no file; it names them as missing
  --no-build-cache   extract every module again (also OSGRAPH_BUILD_CACHE=off)
  --json             print the full result as JSON
  Exit code 1 when nothing was written (except with --dry-run).

status options:
  --scope <name>     required; the scope to report on
  --graph-dir <dir>  override OSGRAPH_GRAPH_DIR
  --json             print the stable JSON result (same shape as the graphStatus MCP tool)

audit options:
  --scope <name>     required; the scope whose snapshot and raw/ captures are audited
  --k <n>            edges and absent pairs drawn per layer/kind (default 20)
  --seed <text>      sampling seed; the same snapshot, k and seed draw the same pairs (default 1)
  --graph-dir <dir>  override OSGRAPH_GRAPH_DIR
  --json             print the full report as JSON instead of Markdown

impact / flow / path options (offline mirrors of queryImpact / getFlow / queryPath: same results, no
Service Studio, no osopener, no token; they only read a snapshot an earlier run or rebuild produced):
  --scope <name>     required
  --json             print the MCP tool's response envelope as JSON (identical to the tool's answer)
  --limit <n>        impact: max nodes (default 500); path: max steps (default 200). Output reports total + truncated
  impact:  --node <osgraph:// id> --direction dependents|dependencies [--max-depth <n>]
  flow:    --element <id|name> [--action <name>] [--module <name>] [--include-ir false]
  path:    --from <id> --to <id> [--undirected]
  An unknown node or scope answers with ranked did-you-mean suggestions; the exact name is still required.
  Exit code 1 when the response is an error.

`;

/** `--flag value` and `--flag=value`, with bare flags mapping to `"true"`. */
export function parseArgs(argv: string[]): { command: string; options: Record<string, string> } {
  const options: Record<string, string> = {};
  let command = "serve";
  let i = 0;
  if (argv[0] !== undefined && !argv[0].startsWith("-")) {
    command = argv[0];
    i = 1;
  }
  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      options[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const name = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("-")) {
      options[name] = next;
      i++;
    } else {
      options[name] = "true";
    }
  }
  return { command, options };
}
