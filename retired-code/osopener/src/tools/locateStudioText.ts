import { z } from "zod";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { assertHelperOk } from "../helper.js";
import { toOsopenerError, type OsopenerTool } from "./tool.js";

const execFileAsync = promisify(execFile);
const shape = {
  queries: z.array(z.string().min(1)).min(1).max(20).describe("Visible text to locate. Each query must match exactly one OCR line."),
  surface: z.enum(["main", "dialog"]).default("main").describe("Capture the main Studio window or its topmost dialog."),
};
const input = z.object(shape);

/** Local OCR: screenshot bytes and detected text stay on this computer. No Studio edit is made. */
export const locateStudioText: OsopenerTool<typeof shape> = {
  name: "locateStudioText",
  description:
    "Locate visible text in Service Studio and return compact JSON with confidence and pixel coordinates. " +
    "Runs local OCR; no screenshot is sent to the agent and no UI action is made. Requires Python and " +
    "rapidocr_onnxruntime (`python -m pip install rapidocr_onnxruntime`). Fails if a query is missing or ambiguous.",
  inputSchema: shape,
  async handler(args, ctx) {
    const parsed = input.safeParse(args);
    if (!parsed.success) return { ok: false, error: { code: "HELPER_FAILED" as const, message: parsed.error.message } };

    let temp: string | undefined;
    try {
      const window = assertHelperOk(await ctx.helper.run(parsed.data.surface === "dialog" ? "studio-dialog" : "find-window"), "find Studio window");
      if (parsed.data.surface === "dialog" && window.isStudioMain === true) {
        return { ok: false, error: { code: "UIA_ELEMENT_NOT_FOUND" as const, message: "no Studio dialog is open" } };
      }
      const hwnd = Number(window.hwnd);
      if (!Number.isSafeInteger(hwnd) || hwnd <= 0) throw new Error("Studio returned no valid window handle");

      temp = await mkdtemp(join(tmpdir(), "osopener-ocr-"));
      const image = join(temp, "studio.png");
      assertHelperOk(await ctx.helper.run("screenshot", { Hwnd: hwnd, Out: image }), "capture Studio window");

      const script = join(dirname(ctx.config.helperScript), "studio-ocr.py");
      const python = process.env.OSOPENER_PYTHON ?? "python";
      const argv = [script, image, ...parsed.data.queries.flatMap((query) => ["--query", query])];
      let stdout: string;
      try {
        ({ stdout } = await execFileAsync(python, argv, { timeout: 30_000, windowsHide: true, maxBuffer: 64_000 }));
      } catch (error) {
        // An ambiguous or missing OCR match exits 1 but still prints the diagnostic JSON.
        const output = (error as { stdout?: string }).stdout;
        if (!output) throw error;
        stdout = output;
      }
      const result = JSON.parse(stdout.trim()) as { ok: boolean; matches?: unknown; error?: string };
      const detail = { matches: result.matches, window: { title: String(window.title ?? ""), hwnd } };
      if (!result.ok) {
        return { ok: false, ...detail, error: { code: "UIA_ELEMENT_NOT_FOUND" as const, message: result.error ?? "OCR query was missing or ambiguous" } };
      }
      return { ok: true, ...detail };
    } catch (error) {
      return { ok: false, error: toOsopenerError(error) };
    } finally {
      if (temp) await rm(temp, { recursive: true, force: true });
    }
  },
};
