import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpServiceStudioClient } from "../src/servicestudio.js";

describe("current Service Studio module listing", () => {
  it("calls listOpenModules and reads open names from modules", async () => {
    const tokenFile = join(mkdtempSync(join(tmpdir(), "osopener-api-")), "token.txt");
    writeFileSync(tokenFile, "fixture-token");
    const called: string[] = [];
    const client = new HttpServiceStudioClient({
      url: "http://fixture/mcp",
      tokenFile,
      fetch: async (_url, init) => {
        const request = JSON.parse(String(init.body)) as { params: { name: string } };
        called.push(request.params.name);
        if (request.params.name !== "listOpenModules") {
          return new Response(JSON.stringify({
            jsonrpc: "2.0", id: 1,
            error: { code: -32602, message: `Unknown tool: '${request.params.name}'` }
          }));
        }
        return new Response(JSON.stringify({
          jsonrpc: "2.0", id: 1,
          result: { content: [{ type: "text", text: JSON.stringify({
            modules: [
              { name: "Demo_Open", isOpen: true, isReference: false },
              { name: "Demo_Reference", isOpen: false, isReference: true }
            ]
          }) }] }
        }));
      }
    });

    await expect(client.listOpenModules()).resolves.toEqual(["Demo_Open"]);
    expect(called).toEqual(["listOpenModules"]);
  });
});
