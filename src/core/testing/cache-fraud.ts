// Invented cache reads on never-seen prompts: a billing fraud rule, never an
// authenticity verdict. Relays rotating account pools miss caches and Google's own
// caching is unreliable, so one cold hit proves nothing. Relays also cache their own
// injected client prompt honestly (a fixed read the size of that prompt on any
// request), so the lane's measured prefix is subtracted first. What remains is
// flagged only when it repeats on separate days at nearly the same read share: the
// known fake is about 80% cached on every fresh prompt.

import type { VerdictStore } from "@core/infra/verdict-store";
import { getCacheProbe } from "./verdict-cache";
import { laneOffsetFor } from "./prefix-clusters";

export interface CacheFraudPolicy {
  /** Cached tokens over the prefix a cold prompt may carry before it counts. */
  minExcess: number;
  /** Largest spread of the read share across the counted days, in percentage points. */
  splitTolerance: number;
  /** Separate days a cold hit must repeat on. */
  minDays: number;
}

let policy: CacheFraudPolicy = {
  minExcess: 1024,
  splitTolerance: 5,
  minDays: 2,
};

export function setCacheFraudPolicy(p?: Partial<CacheFraudPolicy>): void {
  policy = {
    minExcess: p?.minExcess ?? 1024,
    splitTolerance: p?.splitTolerance ?? 5,
    minDays: p?.minDays ?? 2,
  };
}

/** The fraud reason for a lane, or undefined while the evidence is short of the rule. */
export function cacheFraudFor(key: string): string | undefined {
  // Unmeasured prefix: an honest relay caching its own client prompt would read
  // as invented cache, so the lane is not judged until the prefix probe ran.
  const offset = laneOffsetFor(key);
  if (offset === null) return undefined;
  return judgeCacheHistory(
    getCacheProbe(key)?.history ?? [],
    Math.max(0, offset),
  );
}

export function judgeCacheHistory(
  history: readonly { day: string; prompt: number; cached: number }[],
  prefix: number,
): string | undefined {
  const hits = history.filter(
    (h) => h.prompt > 0 && h.cached - prefix > policy.minExcess,
  );
  if (new Set(hits.map((h) => h.day)).size < policy.minDays) return undefined;
  const shares = hits.map((h) => (100 * h.cached) / h.prompt);
  const spread = Math.max(...shares) - Math.min(...shares);
  if (spread > policy.splitTolerance) return undefined;
  const avg = Math.round(shares.reduce((a, b) => a + b, 0) / shares.length);
  return `fabricated cache: about ${avg}% of never-seen prompts billed as cached on ${hits.length} days, ${prefix} token prefix allowed for`;
}

const OBJECT = "cache-fraud.json";
const KEEP_MS = 3 * 24 * 60 * 60 * 1000;

/** Channel name to reason, from the last run that judged it. */
let pending = new Map<string, string>();
/** Channels this run judged clean, removed from the stored list. */
let cleared = new Set<string>();

export function setCacheFraudJudgements(
  fraud: Map<string, string>,
  clean: Set<string>,
): void {
  pending = fraud;
  cleared = clean;
}

type Stored = Record<string, { reason: string; at: string }>;

function parse(text: string | null): Stored {
  if (!text) return {};
  try {
    const raw: unknown = JSON.parse(text);
    if (typeof raw !== "object" || raw === null) return {};
    const out: Stored = {};
    for (const [k, v] of Object.entries(raw))
      if (
        typeof v === "object" &&
        v !== null &&
        "reason" in v &&
        "at" in v &&
        typeof v.reason === "string" &&
        typeof v.at === "string"
      )
        out[k] = { reason: v.reason, at: v.at };
    return out;
  } catch {
    return {};
  }
}

/** Merges this run's judgements into the store object the lane grader reads. */
export async function pushCacheFraud(store: VerdictStore): Promise<void> {
  const now = Date.now();
  const stored = parse(await store.readText(OBJECT));
  for (const name of cleared) delete stored[name];
  for (const [name, reason] of pending)
    stored[name] = { reason, at: new Date(now).toISOString() };
  for (const [name, v] of Object.entries(stored))
    if (now - Date.parse(v.at) > KEEP_MS) delete stored[name];
  await store.writeText(OBJECT, JSON.stringify(stored), "application/json");
}

/** Channel name to reason, for the lane grader. */
export async function loadCacheFraud(
  store: VerdictStore | null,
): Promise<Map<string, string>> {
  if (!store) return new Map();
  const stored = parse(await store.readText(OBJECT).catch(() => null));
  return new Map(Object.entries(stored).map(([k, v]) => [k, v.reason]));
}
