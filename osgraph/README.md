# osgraph

An MCP server that builds a **deterministic dependency graph** over a set of
OutSystems 11 modules, then answers impact, path, layer-violation and
logic-search questions against it — **with no LLM in the loop**.

Every answer comes from a snapshot on disk produced by parsing the modules' own code. Nothing is
inferred, summarised or guessed, so the same question returns the same answer, and "what breaks if
I change this?" is a graph traversal rather than a judgement call.

Two kinds of question it answers:

- **Between elements** — who calls this server action? what does this screen depend on?
  which cross-module references break our layering rules? how do I get from A to B?
- **Inside elements** — what do the action flows actually *do*? Which actions anywhere
  in the scope assign to this variable, or call that action?

---

## How a graph is built

A graph is built per **scope**: a named list of modules you choose (`{ name, modules }`). osgraph
never adds or drops modules by itself, so a snapshot always covers exactly what you said.

1. **Get the `.oml` files** of the modules (their published versions, exported or pulled; osgraph
   does not do this step).
2. **`osgraph import-oml`** reads each file once through a model-reader executable (not bundled) and
   stores the module's code as a **raw capture** under `<graphDir>/_oml/<scope>/raw/`.
3. The extractor and the flow parser turn the captures into `graph.json` and `flows.json`. This is
   the same step as `osgraph reextract`, which rebuilds both from existing captures at any time.

`import-oml` itself opens no Service Studio, reads no session token and contacts no server. Files hold published or
saved state only.

```
osgraph import-oml --scope <name> --input <folder> --reader <absolute path of the reader> [--dry-run] [--allow-partial]
```

Reads the `.oml` files under `--input` that belong to the scope (identified by their header, not
their file name). `--dry-run` reports additions, changes, missing and duplicated modules and writes
nothing. A missing or duplicated module writes nothing unless `--allow-partial` is given, so an absent
file never silently deletes edges; a graph built that way names the missing modules in every tool answer.
Unchanged files are not read again, and unchanged captures are not extracted again: each module's extraction
is kept in `<graphDir>/<scope>/build-cache/`, which can be deleted at any time
([ADR-0019](docs/adr/0019-per-module-extraction-is-cached-scope-wide-resolution-is-not.md)). Query the result with
`--graph-dir <graphDir>/_oml`. A module the reader cannot render as a whole is read section by
section, then flow by flow, then element by element, and only the failing element is skipped and named
in the snapshot.

---

Besides actions, screens, blocks, entities and structures, the graph has **site properties** and
**client variables**, with a `references` edge from whatever reads `Site.X` or `Client.X`. A
Traditional screen or block's **Preparation** is a flow like any other.

To keep a graph up to date on a timer, see [sync/](sync/README.md).

---

## Tools

| Tool | Does |
|---|---|
| `defineScope` | Writes a scope file `{ name, modules }`. Overwrites a scope of the same name |
| `listScopes` | Lists defined scopes, sorted by name |
| `graphStatus` | Read-only freshness report for one scope's local snapshot: build time, scope completeness (scope modules with no capture, by name), and per module `capturedAt`, version, skipped and referenced-only counts. CLI twin: `osgraph status --scope <name> [--json]` |
| `queryImpact` | Reachable node set from one node (dependents *or* dependencies, optionally depth-capped), by in-process BFS |
| `queryPath` | Shortest path between two nodes |
| `listViolations` | Every cross-module edge whose source/target layers break a layer rule, plus modules whose layer suffix is `UNKNOWN` (exempt, never scored) |
| `getFlow` | The logic **inside** one element's actions — flow nodes in walk order, a compact text listing, and the full IR |
| `searchFlows` | Regex search across the logic of every action in the scope: callee names, assignments, If conditions, ForEach lists, exception text, call arguments, and UI wiring |

Node ids look like `osgraph://<Module>/<Kind>/<Name>`, or
`osgraph://<Module>/<Kind>/<UIFlow>/<Name>` for screens and blocks.

## Layer rules

`listViolations` is driven by `layer-rules.json`, where `allow[layer]` lists every
layer that `layer` may reference (same-layer peers always allowed). Any pair not
listed is forbidden:

| Layer | May reference |
|---|---|
| `UI` | `UI`, `CW`, `SL` |
| `CW` | `CW`, `SL`, `ST`, `LKP` |
| `SL` | `SL`, `BL`, `ST`, `LKP` |
| `API` | `API`, `BL`, `ST`, `LKP` (an `API` -> `CS` edge is a violation) |
| `BL` | `BL`, `CS`, `IS`, `ST`, `LKP` |
| `IS` | `IS`, `LKP`, `ST` |
| `CS` | `CS`, `LKP` |
| `ST` | `ST`, `LKP` |
| `LKP` | `LKP` |

A module's layer comes from its name suffix (`_UI`, `_CW`, `_SL`, `_API`, `_BL`, `_IS`,
`_CS`, `_ST`, `_LKP`); anything else is tagged `UNKNOWN` and never evaluated. Edit the
file to match your own conventions.

### REST methods (`_API` and `_IS` modules)

Each REST method is an element, like a server action: an exposed method of an `_API` module is
`osgraph://<Module>/RestMethod/<Api>/<Method>`, a consumed method of an `_IS` module is
`osgraph://<Module>/ConsumedRestMethod/<Api>/<Method>`. The exposed method's calls become edges (so
`queryImpact` answers "which endpoint breaks if I change X"), and its flow is walkable with `getFlow`
and searchable with `searchFlows`. REST is read for module names ending `_API` or `_IS` only.
Callbacks (`OnAuthentication`, `OnRequest`, `OnBeforeRequest`, `OnAfterResponse`) are elements of the same
kind, named `<Api>/<Callback>`.

---

## Command line

```
osgraph                                   start the MCP server on stdio
osgraph import-oml --scope S --input DIR --reader EXE [--dry-run] [--allow-partial] [--out DIR]
osgraph reextract  --scope S              rebuild graph.json + flows.json from <graphDir>/S/raw/
osgraph status     --scope S [--json]     how fresh and complete the snapshot is
osgraph audit      --scope S              check sampled edges against the raw captures
osgraph impact     --scope S --node ID --direction dependents|dependencies
osgraph flow       --scope S --element ID|NAME
osgraph path       --scope S --from ID --to ID
```

`osgraph --help` lists every option. Every command is offline and read-only apart from
`import-oml` and `reextract`, which write the scope's own directory.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `OSGRAPH_GRAPH_DIR` | `<cwd>/.osgraph` | Where snapshots live: `<graphDir>/<scope>/graph.json` |
| `OSGRAPH_SCOPES_DIR` | `<cwd>/osgraph/scopes` if `osgraph/` exists, else `<cwd>/scopes` | Where scope files live |
| `OSGRAPH_GRAPHIFY_BIN` | `graphify` | Executable used by `queryPath` |
| `OSGRAPH_BUILD_CACHE` | on | `off` extracts every module again on each build, as `--no-build-cache` does |

## Development

```bash
npm run build          # tsc
npm run test:published # build + the suite a fresh clone can run — this is what CI gates
npm test               # build + every test present locally, published set included
npm run lint           # eslint
```

**Two suites, one directory.** The tests are split by **fixture provenance**: a test that reads a
capture carrying real module, application, entity or screen names — or that needs a reader executable,
Service Studio, a token or the network — stays local and git-ignored. Everything else is tracked, named
file-by-file in [`vitest.published.config.ts`](vitest.published.config.ts), and runs in CI on ubuntu
and windows. The rule, the per-file reasons and the one known pre-existing failure are in
[`tests/PROVENANCE.md`](tests/PROVENANCE.md).

`npm test` is still the gate for a change: locally it runs strictly more than CI can.

### Accuracy regression gate

`tests/accuracy.gate.test.ts` keeps graph correctness from regressing on the offline path: raw captures of one synthetic scope in, `graph.json` and `flows.json` out. It asserts byte-identical output for identical captures, an explicit placeholder when a producer is deleted or renamed, that skipped reads never look complete, and that edge resolution does not depend on node order. It uses fixtures only: no Service Studio, reader, token or network.

## License

MIT — see the [LICENSE](../LICENSE) at the repository root.
