# outsystems-mcp-tools

Three tools that make an AI agent genuinely useful against an **OutSystems 11**
codebase, built around the MCP server that ships inside Service Studio.

Service Studio's own `servicestudio` MCP server can read the module that happens to be
open, one element at a time, if you hold a human-approved session token. That's a
narrow window onto a large codebase. These three widen it:

| Folder | What it is | Needs Studio running? |
|---|---|---|
| **[osgraph](osgraph/)** | MCP server: a deterministic dependency graph over a chosen set of modules, built from their `.oml` files. Impact, shortest path, layer violations, and regex search *inside* action logic | No — it reads files, and queries run offline |
| **[osopener](osopener/)** | MCP server: opens/closes modules in a running Service Studio via Windows UI Automation, so an agent can read a module that isn't on screen | Yes — it drives the real UI |
| **[outsystems-token-manager](outsystems-token-manager/)** | Claude Code skill + hooks that manage the Service Studio session token: approve once, reuse across sessions, never leak it into a transcript | — |

The three are independent. osopener needs the token manager for its token; osgraph needs neither.

---

## The problems each one solves

**"No module is currently open in Service Studio."** That's what `servicestudio`
answers for any module that isn't open — even when others *are*. It doesn't mean Studio
is empty; it means *that name isn't open*. **osopener** opens it and confirms through
`listApps`.

**"What breaks if I change this?"** On a real OutSystems estate that question spans
dozens of modules, and asking an LLM to read them all is slow, expensive and
non-reproducible. **osgraph** reads each module's file once, writes a snapshot, and answers
from the graph — same question, same answer, no model involved, Studio can be shut.

**The approval dialog.** Service Studio requires a human to approve each new agent
session, and an unmanaged agent will request a fresh one every session, forget to pass
the token to the tools whose schemas omit it, and print it into chat.
**outsystems-token-manager** makes all three mechanically impossible.

---

## Quick start

Both servers need **Node.js 20+**. osopener is **Windows-only** (it drives UI
Automation). osgraph runs anywhere.

```bash
git clone https://github.com/AmrKhaledelsharkawy/outsystems-mcp-tools.git
cd outsystems-mcp-tools

cd osgraph && npm install && npm run build && cd ..                          # graph from .oml files
cd osopener && npm install && npm run build && cd ..                         # opens modules (Windows only)
cd outsystems-token-manager && ./install.ps1 -SkipMcpGuard && cd ..          # session token, for osopener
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
[osgraph/README.md](osgraph/README.md). osopener and the token manager are set up as in their own READMEs.

---

## How they fit together

```
   .oml files ──► osgraph ──► graph.json + flows.json ──► queries (offline)

   Service Studio 11 ◄── osopener ◄── token manager (reads the approved token)
```

---

## Scope and honesty about it

- **OutSystems 11 only** (Traditional Web / Reactive via Service Studio 11.55.x).
  Not ODC.
- **Design-time only.** These read and navigate module *structure and logic*. None of
  them touch a running OutSystems app, its database or its runtime.
- **osopener drives a live GUI**, so it's version-sensitive by nature: selectors and
  timings were verified against Service Studio 11.55.94 and may need revisiting on
  other builds.
- **Read-only.** osgraph only reads files. osopener's single mutating action is opening and
  closing Service Studio tabs, and it refuses to close a module with unsaved changes or to answer a
  save prompt.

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
