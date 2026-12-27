import { z } from "zod";
import { HelperError } from "../helper.js";
import { toOsopenerError, type OsopenerTool } from "./tool.js";
import { capture, cleanTemp, click, ensureOpen, keys, normalized, ocr, oneHit, pixel, requireReadback, selectModule, tempDir, waitForDialog } from "./studioUiAutomation.js";

const shape = {
  targetModule: z.string().min(1),
  producerModule: z.string().min(1),
  blockName: z.string().min(1),
  present: z.boolean().describe("true to tick the producer's block, false to untick it"),
};
const input = z.object(shape);

export const setBlockDependency: OsopenerTool<typeof shape> = {
  name: "setBlockDependency",
  description:
    "Tick or untick one named public web block in Service Studio Manage Dependencies (Ctrl+Q), then Apply and " +
    "verify the target module's referenced block list through Service Studio MCP. Uses local OCR and fails on " +
    "ambiguous names or an unknown checkbox state. Does not publish. Only supports web blocks; other dependency " +
    "element types need a separate workflow.",
  inputSchema: shape,
  async handler(args, ctx) {
    const parsed = input.safeParse(args);
    if (!parsed.success) return { changed: false, error: { code: "HELPER_FAILED" as const, message: parsed.error.message } };
    const { targetModule, producerModule, blockName, present } = parsed.data;
    let dir: string | undefined;
    let dialog: number | undefined;
    let applied = false;
    try {
      requireReadback(ctx);
      await ensureOpen(ctx, [targetModule]);
      const before = await ctx.client.getWebBlocks(targetModule);
      const beforeCount = before.filter((block) => block.IsReferenced && block.Name === blockName).length;
      const hwnd = await selectModule(ctx, targetModule);
      await keys(ctx, hwnd, "^q");
      dialog = await waitForDialog(ctx, "Manage Dependencies");
      dir = await tempDir();

      let image = await capture(ctx, dialog, dir, "dialog-open");
      if (image.width < 600 || image.height < 500) throw new HelperError("UIA_ELEMENT_NOT_FOUND", "Manage Dependencies dialog is unexpectedly small");
      const fields = (await ocr(ctx, image, "Search modules")).filter((hit) =>
        normalized(hit.text).includes(normalized("Search modules")) && hit.center[0] < image.width * 0.4 && hit.center[1] < image.height * 0.2
      );
      if (fields.length !== 1) throw new HelperError("UIA_ELEMENT_NOT_FOUND", "module search field is not uniquely visible");
      const moduleField = fields[0]!;
      await click(ctx, dialog, moduleField.center[0], moduleField.center[1]);
      await keys(ctx, dialog, producerModule);

      let producer;
      for (let attempt = 0; attempt < 5; attempt++) {
        image = await capture(ctx, dialog, dir, `module-${attempt}`);
        const hits = await ocr(ctx, image, producerModule);
        const rows = hits.filter((hit) => normalized(hit.text) === normalized(producerModule) && hit.center[0] < image.width * 0.41 && hit.center[1] > image.height * 0.2 && hit.center[1] < image.height * 0.75);
        if (rows.length === 1) { producer = rows[0]; break; }
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      if (!producer) throw new HelperError("UIA_ELEMENT_NOT_FOUND", `producer '${producerModule}' not uniquely visible`);
      await click(ctx, dialog, producer.center[0], producer.center[1]);

      image = await capture(ctx, dialog, dir, "producer-selected");
      const block = oneHit(await ocr(ctx, image, blockName), blockName, (hit) => hit.center[0] > image.width * 0.42 && hit.center[1] > image.height * 0.2 && hit.center[1] < image.height * 0.75);
      const checkY = block.center[1];
      // OCR may include the icon to the left of a block name in its box. Probe the few possible checkbox centers
      // and accept only a black empty interior or the light checked glyph; the panel background is neither.
      let checkX: number | undefined;
      let rgb: number[] | undefined;
      let sum = 0;
      for (const offset of [12, 18, 25, 31]) {
        const x = block.box[0] - offset;
        if (x < image.width * 0.42) continue;
        const sample = await pixel(ctx, image, x, checkY);
        const value = sample[0]! + sample[1]! + sample[2]!;
        if (value < 40 || value > 480) { checkX = x; rgb = sample; sum = value; break; }
      }
      if (checkX === undefined || !rgb) throw new HelperError("UIA_ELEMENT_NOT_FOUND", "checkbox center could not be identified");
      const checked = sum > 400;
      if (checked === present) {
        if ((present && beforeCount === 0) || (!present && beforeCount > 0)) {
          throw new HelperError("HELPER_FAILED", "dialog state disagrees with MCP block list");
        }
        const cancel = oneHit(await ocr(ctx, image, "Cancel"), "Cancel", (hit) => hit.center[1] > image.height * 0.8);
        await click(ctx, dialog, cancel.center[0], cancel.center[1]);
        dialog = undefined;
        return { changed: false, targetModule, producerModule, blockName, present, published: false };
      }

      await click(ctx, dialog, checkX, checkY);
      image = await capture(ctx, dialog, dir, "toggled");
      const newRgb = await pixel(ctx, image, checkX, checkY);
      const newSum = newRgb[0]! + newRgb[1]! + newRgb[2]!;
      if ((newSum > 400) !== present) throw new HelperError("HELPER_FAILED", `checkbox did not reach requested state at ${checkX},${checkY}: ${rgb.join(",")} -> ${newRgb.join(",")}`);
      const apply = oneHit(await ocr(ctx, image, "Apply"), "Apply", (hit) => hit.center[1] > image.height * 0.8);
      await click(ctx, dialog, apply.center[0], apply.center[1]);
      applied = true;
      dialog = undefined;
      const expectedCount = beforeCount + (present ? 1 : -1);
      let afterCount = beforeCount;
      for (let attempt = 0; attempt < 5; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 350));
        const after = await ctx.client.getWebBlocks(targetModule);
        afterCount = after.filter((item) => item.IsReferenced && item.Name === blockName).length;
        if (afterCount === expectedCount) break;
      }
      if (afterCount !== expectedCount) throw new HelperError("HELPER_FAILED", `Apply was not verified: block count ${beforeCount} -> ${afterCount}`);
      return { changed: true, targetModule, producerModule, blockName, present, published: false };
    } catch (error) {
      if (dialog && !applied) {
        try {
          const r = await ctx.helper.run("studio-dialog");
          if (r.ok && r.hwnd === dialog && r.title === "Manage Dependencies") {
            const image = dir ? await capture(ctx, dialog, dir, "cancel-error") : undefined;
            if (image) {
              const cancel = oneHit(await ocr(ctx, image, "Cancel"), "Cancel", (hit) => hit.center[1] > image.height * 0.8);
              await click(ctx, dialog, cancel.center[0], cancel.center[1]);
            }
          }
        } catch { /* leave Studio's dialog visible if cancellation cannot be proven */ }
      }
      return { changed: false, error: toOsopenerError(error) };
    } finally {
      if (dir) await cleanTemp(dir);
    }
  },
};
