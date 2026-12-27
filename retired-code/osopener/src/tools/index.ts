import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { toCallToolResult, type OsopenerTool, type ToolContext } from "./tool.js";
import { closeModule } from "./closeModule.js";
import { focusStudio } from "./focusStudio.js";
import { listOpenModules } from "./listOpenModules.js";
import { locateStudioText } from "./locateStudioText.js";
import { copyStudioElement } from "./copyStudioElement.js";
import { setBlockDependency } from "./setBlockDependency.js";
import { openModule } from "./openModule.js";
import { StudioBusyError, busyToError, withStudioLock } from "../lock.js";

/** Module lifecycle tools and focused Service Studio UI automation. */
export const tools: readonly OsopenerTool[] = [openModule, closeModule, listOpenModules, focusStudio, locateStudioText, copyStudioElement, setBlockDependency] as readonly OsopenerTool[];

/** Tools that read only (no focus, no keyboard) and skip the Studio UI lock. */
export const LOCK_FREE_TOOLS: ReadonlySet<string> = new Set(["listOpenModules"]);

function lockTarget(args: Record<string, unknown>): string | undefined {
  for (const k of ["name", "targetModule", "module", "text"]) {
    if (typeof args[k] === "string") return String(args[k]);
  }
  return undefined;
}

/** Runs a tool handler, holding the machine-wide Studio UI lock unless the tool is read-only. */
export async function runTool(tool: OsopenerTool, args: Record<string, unknown>, ctx: ToolContext): Promise<{ error?: never }> {
  if (LOCK_FREE_TOOLS.has(tool.name)) return (await tool.handler(args, ctx)) as { error?: never };
  try {
    return (await withStudioLock(tool.name, lockTarget(args), () => tool.handler(args, ctx))) as { error?: never };
  } catch (err) {
    if (err instanceof StudioBusyError) return { error: busyToError(err) } as unknown as { error?: never };
    throw err;
  }
}

export function registerTools(server: McpServer, ctx: ToolContext): void {
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      async (args: Record<string, unknown>) => toCallToolResult(await runTool(tool, args, ctx))
    );
  }
}
