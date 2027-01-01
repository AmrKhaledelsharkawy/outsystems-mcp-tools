---
status: accepted
date: 2027-01-01
keeps: ADR-0005, ADR-0006, ADR-0009, ADR-0012, ADR-0015, ADR-0018
adds: `src/buildCache.ts`, `<graphDir>/<scope>/build-cache/`
---

# Per-module extraction is cached; scope-wide resolution is not

## Context

A build extracted and parsed every captured module again, although usually only a few had changed. On a
304-module scope that took about 16 s and 2.3 GB for each refresh, whatever changed.

## Decision

1. **What is kept.** For one module: its extracted nodes and edges, the settings it declares and names, and
   its element of `flows.json` as ready bytes. All of it depends on that module's capture alone.
2. **What is never kept.** Everything that looks across modules: names and duplicates, renamed references,
   placeholders, external elements, site-property edges, module edges, layers, violations, totals. It is
   computed over the whole scope on every build, because a change in one module can change another's edges.
3. **Identity.** An entry is found by a hash of the capture content (module, type, recorded skips, and the
   kind, name, UI flow and sha256 of every text) and of the extractor code itself. No version number has to
   be raised by hand. The capture clock is not part of it.
4. **The reader and Studio builds belong to the capture, not to this cache.** `source.json` records the
   reader's content fingerprint and the Service Studio version whose tool rendered the code; a change of
   either reads the module again. Captures from before that record are kept, counted and reported.
5. **The capture is always read and verified first.** A cached result never hides a missing or damaged one.
6. **A bad entry is no entry.** Each carries a hash of its own content. Unreadable, truncated, altered or
   foreign entries are computed again, and a cache that cannot be written never fails a build.

## Consequences

- `graph.json`, `flows.json` and `meta.json` are byte-identical with and without the cache for the same
  captures. `tests/buildCache.test.ts` checks this for changed, added, removed and ambiguous modules and for
  damaged entries.
- The reader gives the same file's elements in a different order from one read to the next. Two *reads* can
  therefore differ in `flows.json` order; compare graphs from the same captures, or compare flows by content.
- The cache takes about as much disk space as `flows.json`.
- **Turning it off:** `--no-build-cache` or `OSGRAPH_BUILD_CACHE=off`. Deleting the folder is always safe.
