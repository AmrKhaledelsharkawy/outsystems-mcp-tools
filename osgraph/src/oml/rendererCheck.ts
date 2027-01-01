/**
 * After a Service Studio update, decides which saved captures must be read again (ADR-0019).
 *
 * The code in a capture is rendered by a tool of Service Studio, so another build could write the same module
 * differently. Reading every module again to find out costs a full cold import. Instead a sample is read that
 * contains every construct the saved captures contain; only if one of them differs is the rest read again.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../graph/index.js";

/** A sample is never smaller than this, however few modules cover every construct. */
export const MIN_SAMPLE = 20;

export interface SampleCandidate {
  module: string;
  bytes: number;
  features: string[];
}

/**
 * Modules that together contain every feature of `candidates`, preferring few bytes per new feature, plus
 * the largest one, filled up to `minimum` with modules spread evenly over the sizes.
 */
export function chooseSample(candidates: SampleCandidate[], minimum = MIN_SAMPLE): string[] {
  const bySize = [...candidates].sort((a, b) => b.bytes - a.bytes || (a.module < b.module ? -1 : 1));
  const chosen = new Set<string>();
  const open = new Set(bySize.flatMap((c) => c.features));
  const take = (c: SampleCandidate): void => {
    chosen.add(c.module);
    for (const f of c.features) open.delete(f);
  };
  if (bySize.length > 0) take(bySize[0]);
  while (open.size > 0) {
    let best: SampleCandidate | undefined;
    let bestCost = Infinity;
    for (const c of bySize) {
      const gain = c.features.reduce((n, f) => n + (open.has(f) ? 1 : 0), 0);
      // 200 kB: reading even an empty module has a fixed cost
      const cost = (c.bytes + 200_000) / gain;
      if (gain > 0 && cost < bestCost) [best, bestCost] = [c, cost];
    }
    take(best!);
  }
  const rest = bySize.filter((c) => !chosen.has(c.module));
  const wanted = Math.min(rest.length, Math.max(0, minimum - chosen.size));
  for (let i = 0; i < wanted; i++) chosen.add(rest[Math.floor(((i + 0.5) * rest.length) / wanted)].module);
  return bySize.filter((c) => chosen.has(c.module)).map((c) => c.module);
}

/** What is remembered of a check that found a difference, so an interrupted run does not sample again. */
interface Verdict {
  studioVersion: string;
  /** Builds whose captures differ from what `studioVersion` renders. */
  differs: string[];
}

const verdictPath = (scopeDir: string): string => join(scopeDir, "renderer-check.json");

/** Builds already known to render differently from `studioVersion`. */
export function knownDifferent(scopeDir: string, studioVersion: string): Set<string> {
  const path = verdictPath(scopeDir);
  if (!existsSync(path)) return new Set();
  try {
    const verdict = JSON.parse(readFileSync(path, "utf8")) as Verdict;
    return new Set(verdict.studioVersion === studioVersion ? verdict.differs : []);
  } catch {
    return new Set();
  }
}

export function rememberDifferent(scopeDir: string, studioVersion: string, from: string): void {
  const differs = [...knownDifferent(scopeDir, studioVersion).add(from)].sort();
  writeFileAtomic(verdictPath(scopeDir), `${JSON.stringify({ studioVersion, differs } satisfies Verdict)}\n`);
}
