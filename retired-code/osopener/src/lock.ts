/**
 * Cross-process UI lock for the osopener tools that drive Service Studio's UI.
 *
 * Every Claude session starts its own osopener process, and all of them drive the ONE Service Studio window
 * (focus, keyboard, dialogs). Two UI tools running at once steal focus from each other and leave dialogs half
 * open. This lock serializes them machine-wide through a file created with O_EXCL (`wx`).
 *
 * - Lock file: `OSOPENER_LOCK_FILE`, default `%LOCALAPPDATA%\osopener\studio-ui.lock` (tmpdir fallback).
 * - Holder JSON: { pid, nonce, tool, target, cwd, since }.
 * - Stale: holder pid no longer alive, or held longer than `OSOPENER_LOCK_STALE_MS` (default 15 min).
 * - Wait: up to `OSOPENER_LOCK_WAIT_MS` (default 5 min), polling every 500 ms; then STUDIO_BUSY with the holder.
 * - Released in `finally`, only when the file still carries our nonce.
 */
import { mkdirSync, openSync, readFileSync, rmSync, writeSync, closeSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import type { OsopenerError } from "./types.js";

export interface LockHolder {
  pid: number;
  nonce: string;
  tool: string;
  target?: string;
  cwd: string;
  since: string;
}

export interface LockOptions {
  file?: string;
  waitMs?: number;
  staleMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  isAlive?: (pid: number) => boolean;
}

export function defaultLockFile(env: Record<string, string | undefined> = process.env): string {
  if (env.OSOPENER_LOCK_FILE) return env.OSOPENER_LOCK_FILE;
  const base = env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "osopener") : join(tmpdir(), "osopener");
  return join(base, "studio-ui.lock");
}

function numEnv(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = exists but not ours to signal → alive.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readHolder(file: string): LockHolder | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as LockHolder;
  } catch {
    return undefined;
  }
}

/** Busy error: another process holds the Studio UI longer than we were willing to wait. */
export class StudioBusyError extends Error {
  readonly code = "STUDIO_BUSY";
  constructor(
    message: string,
    readonly details: unknown
  ) {
    super(message);
  }
}

/**
 * Runs `fn` while holding the machine-wide Studio UI lock.
 */
export async function withStudioLock<T>(tool: string, target: string | undefined, fn: () => Promise<T>, opts: LockOptions = {}): Promise<T> {
  const file = opts.file ?? defaultLockFile();
  const waitMs = opts.waitMs ?? numEnv("OSOPENER_LOCK_WAIT_MS", 5 * 60_000);
  const staleMs = opts.staleMs ?? numEnv("OSOPENER_LOCK_STALE_MS", 15 * 60_000);
  const pollMs = opts.pollMs ?? 500;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const isAlive = opts.isAlive ?? pidAlive;

  mkdirSync(dirname(file), { recursive: true });
  const me: LockHolder = { pid: process.pid, nonce: randomUUID(), tool, target, cwd: process.cwd(), since: new Date(now()).toISOString() };
  const started = now();

  for (;;) {
    try {
      const fd = openSync(file, "wx");
      try {
        writeSync(fd, JSON.stringify(me));
      } finally {
        closeSync(fd);
      }
      break; // acquired
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const holder = readHolder(file);
    const age = holder ? now() - Date.parse(holder.since) : Number.POSITIVE_INFINITY;
    const stale = !holder || !isAlive(holder.pid) || !(age < staleMs);
    if (stale) {
      // Only remove what we just inspected; a racing taker re-creates it and we loop.
      const again = readHolder(file);
      if (!again || !holder || again.nonce === holder.nonce) {
        try {
          rmSync(file, { force: true });
        } catch {
          /* another process removed it */
        }
      }
      continue;
    }
    if (now() - started >= waitMs) {
      throw new StudioBusyError(
        `Service Studio UI is in use by another osopener call (${holder.tool}${holder.target ? ` ${holder.target}` : ""}, pid ${holder.pid}, since ${holder.since}). Waited ${Math.round(waitMs / 1000)} s. Retry later; do not drive Studio meanwhile.`,
        { lockFile: file, holder }
      );
    }
    await sleep(pollMs);
  }

  try {
    return await fn();
  } finally {
    const cur = readHolder(file);
    if (cur && cur.nonce === me.nonce) {
      try {
        rmSync(file, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

export function busyToError(err: StudioBusyError): OsopenerError {
  return { code: "STUDIO_BUSY", message: err.message, details: err.details };
}
