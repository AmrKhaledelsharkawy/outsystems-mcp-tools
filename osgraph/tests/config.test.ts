import { describe, expect, it } from "vitest";
import { join, resolve, sep } from "node:path";
import { loadConfig } from "../src/config.js";

// Absolute on every platform ("C:\work\proj" on Windows, "/work/proj" elsewhere).
const cwd = resolve(sep, "work", "proj");

describe("loadConfig", () => {
  it("defaults to <cwd>/.osgraph and <cwd>/scopes", () => {
    const cfg = loadConfig({}, { cwd, existsSync: () => false });
    expect(cfg).toEqual({ graphDir: join(cwd, ".osgraph"), scopesDir: join(cwd, "scopes"), graphifyBin: "graphify", buildCache: true });
  });

  it("defaults scopesDir to <cwd>/osgraph/scopes when cwd contains an osgraph folder", () => {
    const cfg = loadConfig({}, { cwd, existsSync: (p) => p === join(cwd, "osgraph") });
    expect(cfg.scopesDir).toBe(join(cwd, "osgraph", "scopes"));
  });

  it("keeps the build cache on unless it is turned off by name", () => {
    for (const [value, on] of [["off", false], ["OFF", false], ["on", true], ["", true]] as const) {
      expect(loadConfig({ OSGRAPH_BUILD_CACHE: value }, { cwd: "/w" }).buildCache).toBe(on);
    }
  });

  it("honours every override and ignores blank ones", () => {
    const cfg = loadConfig(
      {
        OSGRAPH_GRAPH_DIR: join("D:", "graphs"),
        OSGRAPH_SCOPES_DIR: join("D:", "scopes"),
        OSGRAPH_GRAPHIFY_BIN: join("D:", "bin", "graphify.exe")
      },
      { cwd, existsSync: () => false }
    );
    expect(cfg).toEqual({
      graphDir: join("D:", "graphs"),
      scopesDir: join("D:", "scopes"),
      graphifyBin: join("D:", "bin", "graphify.exe"),
      buildCache: true
    });
    expect(loadConfig({ OSGRAPH_GRAPH_DIR: "  " }, { cwd, existsSync: () => false }).graphDir).toBe(join(cwd, ".osgraph"));
  });
});
