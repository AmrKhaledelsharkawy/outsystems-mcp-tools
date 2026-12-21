import { z } from "zod";
import { HelperError } from "../helper.js";
import { toOsopenerError, type OsopenerTool } from "./tool.js";
import { capture, cleanTemp, click, ensureOpen, firstLocalFlowHit, fuzzyOneHit, keys, normalized, ocr, ocrAll, oneHit, requireReadback, selectModule, tempDir } from "./studioUiAutomation.js";

const shape = {
  sourceModule: z.string().min(1),
  targetModule: z.string().min(1),
  kind: z.enum(["block", "flow"]),
  name: z.string().min(1).describe("Exact source block or UI flow name."),
  sourceFlow: z.string().optional().describe("Required when kind=block; the source block's UI flow."),
  targetFlow: z.string().optional().describe("Required when kind=block; destination UI flow."),
};
const input = z.object(shape);

export const copyStudioElement: OsopenerTool<typeof shape> = {
  name: "copyStudioElement",
  description:
    "Copy one UI flow or web block between open Reactive modules through Service Studio Ctrl+C/Ctrl+V. " +
    "Opens missing modules, finds named tree rows with local OCR, and verifies the copied flow/block via Service Studio MCP reads. " +
    "Finds the Studio window containing each module and requires a visible tree row; fails closed on ambiguous OCR. " +
    "Leaves target changes unpublished.",
  inputSchema: shape,
  async handler(args, ctx) {
    const parsed = input.safeParse(args);
    if (!parsed.success) return { copied: false, error: { code: "HELPER_FAILED" as const, message: parsed.error.message } };
    const { sourceModule, targetModule, kind, name, sourceFlow, targetFlow } = parsed.data;
    if (sourceModule === targetModule) return { copied: false, error: { code: "HELPER_FAILED" as const, message: "source and target must differ" } };
    if (kind === "block" && (!sourceFlow || !targetFlow)) return { copied: false, error: { code: "HELPER_FAILED" as const, message: "sourceFlow and targetFlow are required for a block" } };

    let dir: string | undefined;
    try {
      requireReadback(ctx);
      await ensureOpen(ctx, [sourceModule, targetModule]);
      const sourceFlows = await ctx.client.getMobileFlows(sourceModule);
      const targetFlows = await ctx.client.getMobileFlows(targetModule);
      const sourceBlocks = await ctx.client.getWebBlocks(sourceModule);
      const targetBlocks = await ctx.client.getWebBlocks(targetModule);
      if (kind === "flow" && !sourceFlows.includes(name)) throw new HelperError("UIA_ELEMENT_NOT_FOUND", `${sourceModule} has no flow '${name}'`);
      if (kind === "block" && (!sourceFlows.includes(sourceFlow!) || !targetFlows.includes(targetFlow!))) {
        throw new HelperError("UIA_ELEMENT_NOT_FOUND", "sourceFlow or targetFlow does not exist");
      }
      if (kind === "block" && !sourceBlocks.some((block) => !block.IsReferenced && block.UIFlow === sourceFlow && block.Name === name)) {
        throw new HelperError("UIA_ELEMENT_NOT_FOUND", `${sourceModule}/${sourceFlow} has no local block '${name}'`);
      }

      dir = await tempDir();
      const sourceHwnd = await selectModule(ctx, sourceModule);
      let image = await capture(ctx, sourceHwnd, dir, "source");
      const tree = (hit: { center: [number, number] }) => hit.center[0] > image.width * 0.70 && hit.center[1] > image.height * 0.17 && hit.center[1] < image.height * 0.78;
      if (kind === "block") {
        const inFlow = async (captureImage: typeof image) => {
          const all = await ocrAll(ctx, captureImage);
          const flow = firstLocalFlowHit(all, sourceFlow!, tree);
          const nextY = all.filter(tree).filter((hit) => sourceFlows.some((flowName) => flowName !== sourceFlow && normalized(hit.text) === normalized(flowName)))
            .map((hit) => hit.center[1]).filter((y) => y > flow.center[1]);
          const endY = Math.min(...nextY, captureImage.height * 0.78);
          const hits = all.filter((hit) => tree(hit) && hit.center[1] > flow.center[1] + 10 && hit.center[1] < endY);
          return { flow, hits };
        };
        let region = await inFlow(image);
        let block;
        try { block = fuzzyOneHit(region.hits, name, tree); } catch { /* the flow may be collapsed */ }
        if (!block) {
          await click(ctx, sourceHwnd, region.flow.box[0] + 4, region.flow.center[1]); // disclosure arrow
          image = await capture(ctx, sourceHwnd, dir, "source-expanded");
          region = await inFlow(image);
          try { block = fuzzyOneHit(region.hits, name, tree); }
          catch { throw new HelperError("UIA_ELEMENT_NOT_FOUND", `'${name}' not found in '${sourceFlow}' (visible: ${region.hits.map((hit) => hit.text).slice(0, 20).join(", ")})`); }
        }
        await click(ctx, sourceHwnd, block.center[0], block.center[1]);
      } else {
        const flow = firstLocalFlowHit(await ocr(ctx, image, name), name, tree);
        await click(ctx, sourceHwnd, flow.center[0], flow.center[1]);
      }
      await keys(ctx, sourceHwnd, "^c");

      const targetHwnd = await selectModule(ctx, targetModule);
      image = await capture(ctx, targetHwnd, dir, "target");
      const targetName = kind === "flow" ? "UI Flows" : targetFlow!;
      const target = oneHit(await ocr(ctx, image, targetName), targetName, tree);
      await click(ctx, targetHwnd, target.center[0], target.center[1]);
      await keys(ctx, targetHwnd, "^v");

      let afterFlows = targetFlows;
      let afterBlocks = targetBlocks;
      for (let attempt = 0; attempt < 5; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 350));
        afterFlows = await ctx.client.getMobileFlows(targetModule);
        afterBlocks = await ctx.client.getWebBlocks(targetModule);
        if (kind === "flow" && afterFlows.some((flow) => !targetFlows.includes(flow))) break;
        if (kind === "block") {
          const beforeCount = targetBlocks.filter((block) => !block.IsReferenced && block.UIFlow === targetFlow && block.Name === name).length;
          const afterCount = afterBlocks.filter((block) => !block.IsReferenced && block.UIFlow === targetFlow && block.Name === name).length;
          if (afterCount === beforeCount + 1) break;
        }
      }
      if (kind === "flow") {
        const added = afterFlows.filter((flow) => !targetFlows.includes(flow));
        if (added.length !== 1) throw new HelperError("HELPER_FAILED", `paste produced ${added.length} new flows, expected one`);
        const localSource = sourceBlocks.filter((block) => !block.IsReferenced && block.UIFlow === name).map((block) => block.Name).sort();
        const localTarget = afterBlocks.filter((block) => !block.IsReferenced && block.UIFlow === added[0]).map((block) => block.Name).sort();
        if (localSource.some((block) => !localTarget.includes(block))) throw new HelperError("HELPER_FAILED", "new flow is missing source blocks");
        return { copied: true, kind, sourceModule, targetModule, source: name, targetFlow: added[0], blocks: localTarget, published: false };
      }
      const beforeCount = targetBlocks.filter((block) => !block.IsReferenced && block.UIFlow === targetFlow && block.Name === name).length;
      const afterCount = afterBlocks.filter((block) => !block.IsReferenced && block.UIFlow === targetFlow && block.Name === name).length;
      if (afterCount !== beforeCount + 1) throw new HelperError("HELPER_FAILED", `block paste not verified in ${targetModule}/${targetFlow}`);
      return { copied: true, kind, sourceModule, targetModule, sourceFlow, targetFlow, name, published: false };
    } catch (error) {
      return { copied: false, error: toOsopenerError(error) };
    } finally {
      if (dir) await cleanTemp(dir);
    }
  },
};
