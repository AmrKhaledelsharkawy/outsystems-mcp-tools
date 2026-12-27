# outsystems-mcp-tools

Tools for AI-assisted development against an **OutSystems 11** codebase, built around the MCP server that ships inside Service Studio.

| Folder | Status | What it is |
|---|---|---|
| **[osgraph](osgraph/)** | Active | Deterministic dependency graph and action-flow search from `.oml` files; queries run offline |
| **[outsystems-token-manager](outsystems-token-manager/)** | Active | Claude Code skill and hooks to manage an approved Service Studio session token |
| **[osrecovery](osrecovery/)** | Experimental | Reads and closes known Service Studio dialogs; publishes through Studio only after the MCP publish failed; with your consent, lets agents connect. [Install](osrecovery/README.md#install) |
| **[osopener](retired-code/osopener/)** | Retired, in `retired-code/` | Windows UI Automation MCP server for opening and closing modules |

> **OS Opener is retired as of December 2026.** Its core module-navigation functionality is now available in the official Service Studio MCP: `listOpenModules`, `searchApps`, `openModule` and `closeModule`. Use the native tools for new setups. The current stable Service Studio 11.55.102 (MCP contract 5) also supports native dependency discovery, addition and targeted refresh. See the [official MCP skill v2.0.1](https://github.com/OutSystems/outsystems11-mcp/releases/tag/v2.0.1) and [module navigation guide](https://github.com/OutSystems/outsystems11-mcp/blob/v2.0.1/servicestudio-mcp-oml/reference/module-discovery.md).
>
> Existing OS Opener code remains available for legacy installations. The native MCP is the recommended path, not a claim of identical behavior for every UI-specific helper. OSGraph and Token Manager remain independent and active.

---

## The problems each one solves

**Opening modules.** The official Service Studio MCP now discovers, opens and closes modules directly. Use it instead of OS Opener on supported builds.

**"What breaks if I change this?"** On a real OutSystems estate that question spans
dozens of modules, and asking an LLM to read them all is slow, expensive and
non-reproducible. **osgraph** reads each module's file once, writes a snapshot, and answers
from the graph — same question, same answer, no model involved, Studio can be shut.

**The approval dialog.** Service Studio requires a human to approve each new agent
session. **outsystems-token-manager** helps reuse approved tokens across sessions and pass them to MCP tools without exposing them in chat. Older MCP contracts omitted the token from some tool schemas even though those tools needed it.

---

## Quick start

OSGraph needs **Node.js 20+**. Graph queries run offline; importing `.oml` files requires a compatible reader executable.

```bash
git clone https://github.com/AmrKhaledelsharkawy/outsystems-mcp-tools.git
cd outsystems-mcp-tools

cd osgraph && npm install && npm run build && cd ..                          # graph from .oml files
```

Build a graph, then register osgraph with your MCP client (a stdio server — the client launches it):

```bash
node osgraph/dist/cli.js import-oml --scope my-scope --input <folder of .oml files> --reader <absolute path of the reader>
```

```json
{
  "mcpServers": {
    "osgraph": {
      "type": "stdio",
      "command": "node",
      "args": ["C:/path/to/outsystems-mcp-tools/osgraph/dist/cli.js"],
      "env": { "OSGRAPH_GRAPH_DIR": "C:/path/to/graphs", "OSGRAPH_SCOPES_DIR": "C:/path/to/scopes" }
    }
  }
}
```

osgraph's reader executable and the `.oml` files are not part of this repository; see
[osgraph/README.md](osgraph/README.md). For session-token reuse, follow the [Token Manager instructions](outsystems-token-manager/). For live module operations, use the [official Service Studio MCP](https://github.com/OutSystems/outsystems11-mcp).

---

## How they fit together

```
   .oml files ──► osgraph ──► graph.json + flows.json ──► queries (offline)

   AI agent ──► official Service Studio MCP ──► Service Studio 11
                        ▲
                 token manager (approved token)
```

---

## Scope and honesty about it

- **OutSystems 11 only** (Traditional Web / Reactive via Service Studio 11.55.x).
  Not ODC.
- **Design-time only.** These read and navigate module *structure and logic*. None of
  them touch a running OutSystems app, its database or its runtime.
- **OSGraph is read-only** with respect to OutSystems; it reads files and writes local graph snapshots.
- **Legacy OS Opener** drives a live GUI and remains version-sensitive; its existing safety rules and setup notes are retained in its README.

This repository ships `src/` plus per-folder docs. Test suites, scope files,
UI-Automation dumps and architecture-decision records are kept out of the published
tree: they carry real module and application names from the environment these were
developed against.

---

## Contributing

Branching strategy, milestone branches, ticket workflow and the checks a change
has to pass are in **[CONTRIBUTING.md](CONTRIBUTING.md)** — and in
**[CLAUDE.md](CLAUDE.md)** for Claude Code sessions.

## License

MIT — see [LICENSE](LICENSE).
