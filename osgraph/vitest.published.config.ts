/**
 * The suite a fresh clone can run, and the one CI gates on.
 *
 * The include list is **explicit, not a glob**, and that is the point. The repository publishes
 * tests by *fixture provenance* (see `tests/PROVENANCE.md`): a test that reads a capture carrying
 * real module, application, entity or screen names stays local and git-ignored. A glob would
 * silently pull such a test into CI the moment someone wrote one — and on a developer machine,
 * where the local-only files are present, it would pass, so nobody would notice until the name was
 * already public. Naming each file means adding one is a deliberate act with a reviewable diff.
 *
 * Everything listed here runs with **no Service Studio, no reader executable, no session token and no
 * network**. A test that needs any of those belongs in the local set.
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Hosted Windows runners stall for seconds now and then: a 65 ms test once exceeded the default 5 s.
    testTimeout: 30_000,
    include: [
      "tests/accuracy.gate.test.ts",
      "tests/audit.test.ts",
      "tests/buildCache.test.ts",
      "tests/config.test.ts",
      "tests/extractor.nodeOrder.test.ts",
      "tests/flows.serviceAction.test.ts",
      "tests/graph.test.ts",
      "tests/graphify.test.ts",
      "tests/layers.test.ts",
      "tests/moduleFacts.test.ts",
      "tests/oml.incremental.test.ts",
      "tests/query.ergonomics.test.ts",
      "tests/raw.test.ts",
      "tests/rest.test.ts",
      "tests/reextract.test.ts",
      "tests/scopes.test.ts",
      "tests/smoke.test.ts",
      "tests/status.test.ts",
      "tests/tools.test.ts"
    ]
  }
});
