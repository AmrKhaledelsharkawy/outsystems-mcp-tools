import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { assertHelperOk, HelperError } from "../helper.js";
import { openModule } from "./openModule.js";
import type { ToolContext } from "./tool.js";
import type { OpenModuleResult } from "../types.js";

const execFileAsync = promisify(execFile);
export interface OcrHit { text: string; confidence: number; box: [number, number, number, number]; center: [number, number] }
export interface Capture { path: string; width: number; height: number }

export function normalized(value: string): string {
  return [...value.toLowerCase()].filter((char) => /[\p{L}\p{N}]/u.test(char)).join("");
}
export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
export function requireReadback(ctx: ToolContext): asserts ctx is ToolContext & { client: Required<Pick<ToolContext["client"], "getMobileFlows" | "getWebBlocks">> & ToolContext["client"] } {
  if (!ctx.client.getMobileFlows || !ctx.client.getWebBlocks) throw new HelperError("HELPER_FAILED", "Service Studio read-back methods are unavailable");
}
export async function ensureOpen(ctx: ToolContext, names: string[]): Promise<void> {
  const open = new Set(await ctx.client.listOpenModules());
  for (const name of names) {
    if (open.has(name)) continue;
    const result = await openModule.handler({ name }, ctx) as OpenModuleResult;
    if (!result.opened) throw new HelperError(result.error?.code ?? "MODULE_NOT_FOUND", result.error?.message ?? `could not open ${name}`);
    open.add(name);
  }
}
export async function mainWindow(ctx: ToolContext): Promise<number> {
  const r = assertHelperOk(await ctx.helper.run("find-window"), "find-window");
  const hwnd = Number(r.hwnd);
  if (!Number.isSafeInteger(hwnd) || hwnd <= 0) throw new HelperError("STUDIO_NOT_FOUND", "Service Studio has no main window");
  return hwnd;
}
export async function selectModule(ctx: ToolContext, moduleName: string): Promise<number> {
  const pattern = `^(\\* )?${escapeRegex(moduleName)}(?: \\([^)]*\\))?$`;
  const windows = assertHelperOk(await ctx.helper.run("enum-windows"), "enum-windows").windows as Array<{ nativeHwnd: number }>;
  const candidates: number[] = [];
  for (const window of windows) {
    const hwnd = Number(window.nativeHwnd);
    const tabs = assertHelperOk(await ctx.helper.run("tab-list", { Hwnd: hwnd }), "tab-list").tabs as Array<{ label: string }>;
    if (tabs.some((tab) => new RegExp(pattern).test(tab.label))) candidates.push(hwnd);
  }
  if (candidates.length !== 1) throw new HelperError("UIA_ELEMENT_NOT_FOUND", `expected one Studio window containing '${moduleName}', found ${candidates.length}`);
  const hwnd = candidates[0]!;
  assertHelperOk(await ctx.helper.run("tab-select", { Name: pattern, Hwnd: hwnd }), `select ${moduleName}`);
  return hwnd;
}
export async function click(ctx: ToolContext, hwnd: number, x: number, y: number): Promise<void> {
  assertHelperOk(await ctx.helper.run("click-point", { Hwnd: hwnd, X: Math.round(x), Y: Math.round(y) }), "click-point");
}
export async function keys(ctx: ToolContext, hwnd: number, sequence: string): Promise<void> {
  assertHelperOk(await ctx.helper.run("send-keys", { Hwnd: hwnd, Keys: sequence, TakeFocus: true }), `send-keys ${sequence}`);
}
export async function waitForDialog(ctx: ToolContext, title: string): Promise<number> {
  for (let i = 0; i < 20; i++) {
    const r = assertHelperOk(await ctx.helper.run("studio-dialog"), "studio-dialog");
    if (r.title === title && r.isStudioMain === false) return Number(r.hwnd);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new HelperError("UIA_ELEMENT_NOT_FOUND", `${title} did not open`);
}
export async function tempDir(): Promise<string> { return mkdtemp(join(tmpdir(), "osopener-edit-")); }
export async function cleanTemp(dir: string): Promise<void> { await rm(dir, { recursive: true, force: true }); }
export async function capture(ctx: ToolContext, hwnd: number, dir: string, name: string): Promise<Capture> {
  const path = join(dir, `${name}.png`);
  const r = assertHelperOk(await ctx.helper.run("screenshot", { Hwnd: hwnd, Out: path }), "screenshot");
  return { path, width: Number(r.width), height: Number(r.height) };
}
async function python(ctx: ToolContext, argv: string[]): Promise<unknown> {
  const script = join(dirname(ctx.config.helperScript), "studio-ocr.py");
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(process.env.OSOPENER_PYTHON ?? "python", [script, ...argv], { timeout: 30_000, windowsHide: true, maxBuffer: 64_000 }));
  } catch (error) {
    const diagnostic = (error as { stdout?: string }).stdout;
    if (!diagnostic) throw error;
    stdout = diagnostic;
  }
  return JSON.parse(stdout.trim());
}
export async function ocr(ctx: ToolContext, image: Capture, query: string): Promise<OcrHit[]> {
  const r = await python(ctx, [image.path, "--query", query]) as { matches?: Record<string, OcrHit[]> };
  return r.matches?.[query] ?? [];
}
export async function ocrAll(ctx: ToolContext, image: Capture): Promise<OcrHit[]> {
  const r = await python(ctx, [image.path, "--all"]) as { lines?: OcrHit[] };
  return r.lines ?? [];
}
export async function pixel(ctx: ToolContext, image: Capture, x: number, y: number): Promise<number[]> {
  const r = await python(ctx, [image.path, "--pixel", String(Math.round(x)), String(Math.round(y))]) as { ok: boolean; rgb?: number[] };
  if (!r.ok || !r.rgb) throw new HelperError("HELPER_FAILED", "cannot sample screenshot pixel");
  return r.rgb;
}
export function oneHit(hits: OcrHit[], query: string, predicate: (hit: OcrHit) => boolean): OcrHit {
  const filtered = hits.filter((hit) => normalized(hit.text) === normalized(query) && predicate(hit));
  if (filtered.length !== 1) throw new HelperError("UIA_ELEMENT_NOT_FOUND", `expected one visible '${query}', found ${filtered.length}`);
  return filtered[0]!;
}
export function firstLocalFlowHit(hits: OcrHit[], query: string, predicate: (hit: OcrHit) => boolean): OcrHit {
  const matches = hits.filter((hit) => normalized(hit.text) === normalized(query) && predicate(hit)).sort((a, b) => a.center[1] - b.center[1]);
  if (matches.length === 0 || (matches.length > 1 && matches[1]!.center[1] - matches[0]!.center[1] < 40)) {
    throw new HelperError("UIA_ELEMENT_NOT_FOUND", `local flow '${query}' is not uniquely identifiable`);
  }
  return matches[0]!;
}

function distance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) curr[j] = Math.min(curr[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev.splice(0, prev.length, ...curr);
  }
  return prev[b.length]!;
}
export function fuzzyOneHit(hits: OcrHit[], query: string, predicate: (hit: OcrHit) => boolean): OcrHit {
  const exact = hits.filter((hit) => normalized(hit.text) === normalized(query) && predicate(hit));
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) throw new HelperError("UIA_ELEMENT_NOT_FOUND", `'${query}' appears more than once`);
  const needle = normalized(query);
  if (needle.length < 6) throw new HelperError("UIA_ELEMENT_NOT_FOUND", `'${query}' not visible`);
  const candidates = hits.filter(predicate).map((hit) => ({ hit, edits: distance(normalized(hit.text), needle) }))
    .filter((candidate) => candidate.edits <= Math.max(1, Math.floor(needle.length * 0.12)))
    .sort((a, b) => a.edits - b.edits);
  if (candidates.length !== 1) throw new HelperError("UIA_ELEMENT_NOT_FOUND", `'${query}' has ${candidates.length} safe OCR matches`);
  return candidates[0]!.hit;
}
