---
status: accepted
date: 2026-12-20
supersedes: ADR-0004, ADR-0011, ADR-0013, ADR-0014, ADR-0016, ADR-0017 (the live read route they govern no longer exists)
keeps: ADR-0005 (one graph per scope), ADR-0006, ADR-0008, ADR-0009, ADR-0010, ADR-0012 (flows are built offline from raw texts), ADR-0015 (atomic raw capture)
adds: `osgraph import-oml`; `src/oml/`
---

# Graphs are built from module files; the live Service Studio read route is removed

## Context

Until now a snapshot came from reading every element of every module through the `servicestudio` MCP,
one open module at a time. That needs Service Studio running, a human-approved session token and a tool
that opens modules, and it is slow: a complete read of a 287-module scope took about 6.3 hours of
captured time (measured from the capture timestamps of one full run).

A module file (`.oml`) holds the same model. A reader executable can render any element of it as the
same Model API code the MCP returns, offline. In a measured comparison on Studio-published modules,
elements, calls and action flows agreed with a live capture of the same revision, except where the
live capture redacted text.

## Decision

1. `osgraph import-oml` builds a scope from local `.oml` files. It asks a user-supplied reader
   executable for each module's code, stores it as an ordinary raw capture (ADR-0015), and the
   existing extractor and flow parser build `graph.json` and `flows.json` (ADR-0012).
2. The live route is removed: `rebuild`, `osgraph run`, `doctor`, the read-cost report, the progress
   site, and the osopener adapter, Studio client, token handling and lock they needed.
3. Everything downstream of a raw capture is unchanged: `reextract`, the extractor, the flow parser,
   `audit`, `status` and every query tool.

## Consequences

- **No Studio, token or opener at build time.** osgraph no longer depends on osopener or the token
  manager. They remain separate tools.
- **Published state only.** A file holds what was saved or published. Unpublished edits are invisible
  until saved and exported again.
- **Getting the files is a separate step**, outside osgraph (an export, a bulk pull, or a package
  download). Measured once: pulling 269 modules took 134 s.
- **Known differences from a live capture**, documented in the README: no UI-flow segment in the id
  of an external screen or block; role checks inside server actions are not linked; two same-named
  blocks in different UI flows cannot be told apart and are reported as skipped; a few structures used
  only through list mappings are not linked.
- **Safety.** The import writes only under its own graph directory, refuses to write over the live
  one, writes nothing when a scope module is missing or duplicated unless told to, and reuses a
  module's capture only when its file hash, the reader version and the adapter schema are unchanged.
- **ADR-0014's watcher and revision vector** were never built; they described detection of publishes
  through the live route and are superseded with it.
