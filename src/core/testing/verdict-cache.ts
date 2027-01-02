import { readJson, writeJsonAtomic } from "@core/infra/fs";
import { appendFileSync, mkdirSync } from "fs";
import { dirname } from "path";
import { logsDir, reportsDir } from "@core/infra/paths";
import { consola } from "consola";
import { join } from "path";
import { t } from "@server/i18n";
import type { VerdictStore } from "@core/infra/verdict-store";
import { hostOf } from "@core/infra/concurrency";
import type { MediaKind } from "./request-configs";
import { TOKEN_TEXT_VERSION } from "ai-model-verifier/rules";

// ONE verdict file for every model+group pair: general test verdicts
// (http/stream/tool) AND claude authenticity. Key: `${provider}|${model}` (same
// shape as runner's passingByKey/blacklistKey). Every verdict ages out on its
// own clock (the TTL constants below): passes are retested several times a
// day, fails once a day. First load migrates the legacy authenticity-cache.json
// and authenticity-blacklist.json.
export type AuthenticityVerdict = "pass" | "fail";

export interface VerdictEntry {
  key: string;
  success?: boolean;
  streamSuccess?: boolean | null;
  toolCallSuccess?: boolean | null;
  toolParallel?: boolean | null;
  // Whether a test image and a test clip reached the model. An ask without a
  // clear answer only stamps `at`, so a busy lane is not asked on every run.
  media?: Partial<Record<MediaKind, { seen?: boolean; at: string }>>;
  authenticity?: AuthenticityVerdict;
  authenticityReason?: string;
  // Input-token delta for the verifier's fixed text, deterministic per lane;
  // a change between probes means the backend changed whatever the reply says.
  tokenizerDelta?: number;
  // Which fixed text the delta was measured on, deltas of two texts never match.
  tokenizerText?: number;
  // Timestamp of the last pass. A pass expires (AUTHENTICITY_PASS_TTL_HOURS)
  // because a merchant swaps its backend after the probe (a7 383 went from opus
  // to haiku 20 hours after a clean probe).
  verifiedAt?: string;
  // Consecutive authenticity passes with an unchanged tokenizer delta; stretches
  // the pass lifetime of long-lived lanes (authenticityPassLifetimeMs).
  passStreak?: number;
  // Timestamp of the last authenticity fail. Blacklists the lane for
  // AUTHENTICITY_FAIL_TTL_HOURS, then one probe decides again: a merchant that
  // fixed its backend comes back, one still faking is failed again for a day.
  authFailedAt?: string;
  // Consecutive authenticity fails across retests, reset by a pass. Each strike
  // doubles the block; AUTH_FAIL_PERMANENT_STRIKES blocks the lane for good.
  authFailStrikes?: number;
  // Date of the last functional pass (http/stream/tool). Expires after
  // TEST_PASS_TTL_DAYS plus a per-key jitter so the fleet retests spread out.
  testedAt?: string;
  // Last functional fail; skips the probe for TEST_FAIL_TTL_HOURS so a dead
  // merchant costs one key, pin and probe a day instead of one per run.
  failedAt?: string;
  // Fail came from a 429, 5xx or timeout: retried after TEST_FAIL_TRANSIENT_TTL_HOURS.
  failTransient?: boolean;
  // HTTP status of that fail, so a cached fail is judged by acceptRateLimited
  // exactly like the fresh probe it replays.
  failStatus?: number;
  // A fail withdrawn by clearTestFail. Stamped so the merge does not resurrect
  // the store's copy of the fail, whose failedAt would otherwise be newest.
  failClearedAt?: string;
  // Visible reasoning on a plain streamed probe, the request customers send:
  // some merchants sell a thinking model with thinking off.
  reasoning?: ReasoningEvidence;
  // Billed input of the system prompt probe: a lane billing a fixed amount over
  // the other lanes of its model adds a hidden prefix (testing/prefix-clusters.ts).
  prefixProbe?: PrefixProbeEvidence;
  // Cold prompt cache reads per day (testing/cache-fraud.ts): a billing record,
  // never authenticity.
  cacheProbe?: CacheProbeEvidence;
  // Last large prompt usage check (usage-truth.ts): a merchant that bills a
  // long prompt several times over passes every short probe.
  usageCheckedAt?: string;
  // The sync itself set this lane's channel to status 2 for an authenticity
  // fail. The gateway's retest re-enables status 3 but never 2, so only a later
  // pass may restore it, and only a status 2 the sync set (sync/auth-status.ts).
  authDisabled?: { channel: string; at: string };
  // Stamp of the restore, so the store merge does not bring the marker back.
  authDisabledClearedAt?: string;
  since: string;
}

export interface ReasoningEvidence {
  visible: boolean;
  chars: number;
  tokens: number | null;
  /** Plain probe showed none: whether reasoning_effort high made it visible. */
  withEffort?: boolean;
  at: string;
}

export interface PrefixProbeEvidence {
  billed: number;
  wire: string;
  /** The system prompt probe's verdict on this run (followed, system-ignored, ...). */
  state: string;
  /** Names the wrapper-leak rule read out of the lane's hidden instructions. */
  leak?: string[];
  /** Recent billed inputs with their UTC day, for the constancy check. */
  history: { billed: number; day: string }[];
  at: string;
}

export interface CacheProbeEvidence {
  /** One cold prompt per UTC day: its billed input and the cache it reported. */
  history: {
    day: string;
    prompt: number;
    cached: number;
    cacheWrite?: number;
  }[];
  at: string;
}

export const REASONING_TTL_HOURS = 24;

const DAY_MS = 24 * 60 * 60 * 1000;
export const TEST_PASS_TTL_DAYS = 7;
const TEST_PASS_JITTER_DAYS = 2;

function keyHash(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++)
    h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return h >>> 0;
}

function testTtlDays(key: string): number {
  const span = TEST_PASS_JITTER_DAYS * 2 + 1;
  return TEST_PASS_TTL_DAYS - TEST_PASS_JITTER_DAYS + (keyHash(key) % span);
}

export const TEST_FAIL_TTL_HOURS = 24;
export const TEST_FAIL_TRANSIENT_TTL_HOURS = 2;

export function isTestFailFresh(entry: VerdictEntry | undefined): boolean {
  if (!entry?.failedAt || entry.success) return false;
  const hours = entry.failTransient
    ? TEST_FAIL_TRANSIENT_TTL_HOURS
    : TEST_FAIL_TTL_HOURS;
  return Date.now() - Date.parse(entry.failedAt) < hours * 60 * 60 * 1000;
}

export function isTestPassFresh(entry: VerdictEntry | undefined): boolean {
  if (!entry?.success || !entry.testedAt) return false;
  return (
    Date.now() - Date.parse(entry.testedAt) < testTtlDays(entry.key) * DAY_MS
  );
}

const stampOf = (e: VerdictEntry): string =>
  [
    e.testedAt ?? "",
    e.verifiedAt ?? "",
    e.failedAt ?? "",
    e.failClearedAt ?? "",
    e.authFailedAt ?? "",
    e.reasoning?.at ?? "",
    e.prefixProbe?.at ?? "",
    e.cacheProbe?.at ?? "",
    e.media?.vision?.at ?? "",
    e.media?.video?.at ?? "",
    e.since,
  ]
    .sort()
    .at(-1) ?? "";

// Union by key, newest stamp wins; an authenticity fail on either side survives
// while it is fresh (isAuthenticityFailFresh), so a pass recorded elsewhere in
// the same day cannot launder a faker.
export function mergeVerdicts(
  a: VerdictEntry[],
  b: VerdictEntry[],
): VerdictEntry[] {
  const out = new Map<string, VerdictEntry>();
  for (const e of [...a, ...b]) {
    const prior = out.get(e.key);
    if (!prior) {
      out.set(e.key, { ...e });
      continue;
    }
    const winner = stampOf(e) > stampOf(prior) ? { ...e } : prior;
    const loser = winner === prior ? e : prior;
    if (
      loser.prefixProbe &&
      (!winner.prefixProbe || loser.prefixProbe.at > winner.prefixProbe.at)
    )
      winner.prefixProbe = loser.prefixProbe;
    if (
      loser.cacheProbe &&
      (!winner.cacheProbe || loser.cacheProbe.at > winner.cacheProbe.at)
    )
      winner.cacheProbe = loser.cacheProbe;
    for (const kind of ["vision", "video"] as const) {
      const other = loser.media?.[kind];
      if (other && other.at > (winner.media?.[kind]?.at ?? ""))
        winner.media = { ...winner.media, [kind]: other };
    }
    if (
      loser.authenticity === "fail" &&
      winner.authenticity !== "fail" &&
      isAuthenticityFailFresh(loser)
    ) {
      winner.authenticity = "fail";
      winner.authenticityReason = loser.authenticityReason;
      winner.authFailedAt = loser.authFailedAt;
      winner.authFailStrikes = loser.authFailStrikes;
      delete winner.verifiedAt;
      delete winner.passStreak;
    } else if (
      loser.authenticity === "fail" &&
      winner.authenticity === "fail"
    ) {
      winner.authFailStrikes = Math.max(
        authFailStrikes(winner),
        authFailStrikes(loser),
      );
    }
    const cleared = [winner.authDisabledClearedAt, loser.authDisabledClearedAt]
      .filter((v): v is string => v !== undefined)
      .sort()
      .at(-1);
    if (cleared) winner.authDisabledClearedAt = cleared;
    const disabled = [winner.authDisabled, loser.authDisabled]
      .filter((v): v is { channel: string; at: string } => v !== undefined)
      .sort((x, y) => (x.at < y.at ? -1 : 1))
      .at(-1);
    if (disabled && (!cleared || disabled.at > cleared))
      winner.authDisabled = disabled;
    else delete winner.authDisabled;
    const checked = [winner.usageCheckedAt, loser.usageCheckedAt]
      .filter((v): v is string => v !== undefined)
      .sort()
      .at(-1);
    if (checked) winner.usageCheckedAt = checked;
    out.set(e.key, winner);
  }
  return [...out.values()].sort((x, y) => (x.key < y.key ? -1 : 1));
}

export const AUTHENTICITY_PASS_TTL_HOURS = 12;

// Per-upstream override (provider authenticityPassTtlHours), keyed by host.
const authenticityPassTtlByHost = new Map<string, number>();
// Per-upstream [min passes in a row, hours] steps, ascending (authenticityPassStreakHours).
const authenticityPassStreakByHost = new Map<string, [number, number][]>();

/** Loaded by every job that reads a pass lifetime: the metadata cron's reverify ran on the 12h default while a7 asked for 4h. */
export function setAuthenticityPassLifetimes(
  providers: readonly {
    baseUrl?: string;
    authenticityPassTtlHours?: number;
    authenticityPassStreakHours?: Record<string, number>;
  }[],
): void {
  authenticityPassTtlByHost.clear();
  authenticityPassStreakByHost.clear();
  for (const p of providers) {
    if (!p.baseUrl) continue;
    if (p.authenticityPassTtlHours)
      authenticityPassTtlByHost.set(
        hostOf(p.baseUrl),
        p.authenticityPassTtlHours,
      );
    if (p.authenticityPassStreakHours)
      authenticityPassStreakByHost.set(
        hostOf(p.baseUrl),
        Object.entries(p.authenticityPassStreakHours)
          .map(([min, hours]): [number, number] => [Number(min), hours])
          .sort((a, b) => a[0] - b[0]),
      );
  }
}

export function authenticityPassTtlHours(baseUrl?: string): number {
  if (!baseUrl) return AUTHENTICITY_PASS_TTL_HOURS;
  return (
    authenticityPassTtlByHost.get(hostOf(baseUrl)) ??
    AUTHENTICITY_PASS_TTL_HOURS
  );
}

export const AUTHENTICITY_FAIL_TTL_HOURS = 24;
export const AUTH_FAIL_PERMANENT_STRIKES = 3;

// Entries from before the counter existed count as one strike.
export function authFailStrikes(entry: VerdictEntry | undefined): number {
  if (entry?.authenticity !== "fail") return 0;
  return Math.max(entry.authFailStrikes ?? 1, 1);
}

export function isAuthenticityFailPermanent(
  entry: VerdictEntry | undefined,
): boolean {
  return authFailStrikes(entry) >= AUTH_FAIL_PERMANENT_STRIKES;
}

// Entries from before authFailedAt existed carry only the fail date in
// `since`; that date counts as the fail time so they expire the same way.
export function isAuthenticityFailFresh(
  entry: VerdictEntry | undefined,
): boolean {
  if (entry?.authenticity !== "fail") return false;
  if (isAuthenticityFailPermanent(entry)) return true;
  const at = Date.parse(entry.authFailedAt ?? entry.since);
  if (!Number.isFinite(at)) return true;
  const hours = AUTHENTICITY_FAIL_TTL_HOURS * 2 ** (authFailStrikes(entry) - 1);
  return Date.now() - at < hours * 60 * 60 * 1000;
}

/** Channel ids of `provider` with a blocking authenticity fail on any model. */
export function channelsWithAuthenticityFail(provider: string): Set<string> {
  const prefix = `${provider}:`;
  const out = new Set<string>();
  for (const e of cache.values()) {
    if (!e.key.startsWith(prefix) || !isAuthenticityFailFresh(e)) continue;
    const id = e.key.slice(prefix.length).split("|", 1)[0];
    if (id) out.add(id);
  }
  return out;
}

// One upstream group shares one backend: `provider/group` of a relay lane
// (`provider/group/wire|model`) or an a7 merchant (`a7:<id>|model`).
export function upstreamGroupOf(key: string): string | null {
  // Group labels may hold a "|" of their own; model ids never do.
  const cut = key.lastIndexOf("|");
  const lane = cut < 0 ? key : key.slice(0, cut);
  const parts = lane.split("/");
  if (parts.length >= 3) return parts.slice(0, -1).join("/");
  return lane.includes(":") ? lane : null;
}

/** Fails every other cached lane of `key`'s upstream group; returns their keys. */
export function failUpstreamGroup(key: string, reason: string): string[] {
  const group = upstreamGroupOf(key);
  if (!group) return [];
  const hit = [...cache.values()]
    .filter(
      (e) =>
        e.key !== key &&
        upstreamGroupOf(e.key) === group &&
        !isAuthenticityFailFresh(e),
    )
    .map((e) => e.key);
  for (const k of hit) setAuthenticityVerdict(k, "fail", reason);
  return hit;
}

/** Channel ids of `provider` holding at least `min` permanent authenticity fails across models. */
export function channelsWithPermanentAuthFails(
  provider: string,
  min: number,
): Set<string> {
  const prefix = `${provider}:`;
  const counts = new Map<string, number>();
  for (const e of cache.values()) {
    if (!e.key.startsWith(prefix) || !isAuthenticityFailPermanent(e)) continue;
    const id = e.key.slice(prefix.length).split("|", 1)[0];
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, n]) => n >= min).map(([id]) => id));
}

// Only lanes rechecked on a slow cadence earn longer passes: marketplace
// merchants swap backends within hours, so their short lifetimes stay fixed.
const STREAK_MIN_BASE_HOURS = 24;
const STREAK_MAX_FACTOR = 8;
const STREAK_MAX_HOURS = 720;
const STREAK_SPREAD = 0.2;

export function authenticityPassLifetimeMs(
  entry: VerdictEntry,
  baseUrl?: string,
): number {
  const base = authenticityPassTtlHours(baseUrl);
  // A fast cadence keeps its own steps: after 16 passes in a row an a7 lane failed
  // its next check 2% of the time against 49% after one (30 days to 2026-12-01).
  const steps = baseUrl
    ? authenticityPassStreakByHost.get(hostOf(baseUrl))
    : undefined;
  if (steps) {
    const streak = Math.max(entry.passStreak ?? 1, 1);
    let hours = base;
    for (const [min, h] of steps) if (streak >= min) hours = h;
    return hours * 60 * 60 * 1000;
  }
  if (base < STREAK_MIN_BASE_HOURS) return base * 60 * 60 * 1000;
  const streak = Math.max(entry.passStreak ?? 1, 1);
  const factor = Math.min(2 ** (streak - 1), STREAK_MAX_FACTOR);
  // A fixed per-lane share keeps a stable fleet from expiring on the same day.
  const spread = 1 - STREAK_SPREAD * ((keyHash(entry.key) % 1000) / 1000);
  return Math.min(base * factor, STREAK_MAX_HOURS) * spread * 60 * 60 * 1000;
}

export function isAuthenticityPassFresh(
  entry: VerdictEntry | undefined,
  baseUrl?: string,
): boolean {
  if (entry?.authenticity !== "pass" || !entry.verifiedAt) return false;
  const age = Date.now() - Date.parse(entry.verifiedAt);
  return age < authenticityPassLifetimeMs(entry, baseUrl);
}

// Every authenticity outcome, applied or not, appended to logs/verdict-history.jsonl
// (and the store's copy). The cache keeps one row per key, so without this a
// merchant's earlier verdicts vanish the moment a new probe rewrites the row.
export interface VerdictHistoryEvent {
  key: string;
  at: string;
  verdict: AuthenticityVerdict;
  reason: string;
  prior: AuthenticityVerdict | null;
  priorReason: string;
  applied: boolean;
}

const VERDICT_HISTORY_FILE = "verdict-history.jsonl";
const pendingHistory: VerdictHistoryEvent[] = [];
// Lines already in the local file but not yet in the store: a local-only flush
// (saveVerdictCache) must not empty the queue the next store push drains.
const unpushedHistory: string[] = [];

function historyPath(): string {
  return join(logsDir(), VERDICT_HISTORY_FILE);
}

export async function flushVerdictHistory(store?: VerdictStore): Promise<void> {
  await flushObservations(store);
  if (pendingHistory.length > 0) {
    const lines = pendingHistory.map((e) => JSON.stringify(e));
    pendingHistory.length = 0;
    mkdirSync(dirname(historyPath()), { recursive: true });
    appendFileSync(historyPath(), lines.join("\n") + "\n");
    unpushedHistory.push(...lines);
  }
  if (!store || unpushedHistory.length === 0) return;
  const lines = unpushedHistory.splice(0);
  try {
    await store.appendHistory(lines);
  } catch (err) {
    unpushedHistory.unshift(...lines);
    consola.warn(
      t("CORE.VERDICT_STORE.HISTORY_FAILED", {
        store: store.label,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

// Every ladder run, decisive or observed, with what the probes saw: the
// observation log the rules for a maker are promoted from. Local file per day,
// store object per hour so the append rewrite stays small.
const pendingObservations: string[] = [];
const unpushedObservations: string[] = [];

export function recordObservation(line: Record<string, unknown>): void {
  pendingObservations.push(JSON.stringify(line));
}

async function flushObservations(store?: VerdictStore): Promise<void> {
  if (pendingObservations.length > 0) {
    const lines = pendingObservations.splice(0);
    const day = new Date().toISOString().slice(0, 10);
    const path = join(reportsDir(), `observe-${day}.jsonl`);
    appendFileSync(path, lines.join("\n") + "\n");
    unpushedObservations.push(...lines);
  }
  if (!store || unpushedObservations.length === 0) return;
  const lines = unpushedObservations.splice(0);
  const hour = new Date().toISOString().slice(0, 13);
  try {
    await store.appendText(
      `observe/${hour}.jsonl`,
      lines,
      "application/x-ndjson",
    );
  } catch (err) {
    unpushedObservations.unshift(...lines);
    consola.warn(
      t("CORE.VERDICT_STORE.HISTORY_FAILED", {
        store: store.label,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

const VERDICT_CACHE_FILE = "verdict-cache.json";
const LEGACY_AUTH_CACHE_FILE = "authenticity-cache.json";
const LEGACY_BLACKLIST_FILE = "authenticity-blacklist.json";

const cache = new Map<string, VerdictEntry>();
let activeStore: VerdictStore | null = null;
let inflightPush: Promise<void> | null = null;
let lastPushAt = 0;

const today = () => new Date().toISOString().slice(0, 10);
const cachePath = () => join(logsDir(), VERDICT_CACHE_FILE);

type LegacyAuthEntry = {
  key: string;
  verdict: string;
  since?: string;
  reason?: string;
};
type LegacyBlacklistEntry = { since: string; reason: string };
type LegacyBlacklist =
  | { rulesVersion?: number; entries: Record<string, LegacyBlacklistEntry> }
  | Record<string, LegacyBlacklistEntry>;

function migrateLegacyAuthenticity(): void {
  const authCache = readJson<LegacyAuthEntry[]>(
    join(logsDir(), LEGACY_AUTH_CACHE_FILE),
  );
  if (Array.isArray(authCache)) {
    for (const e of authCache)
      if (e && typeof e.key === "string")
        cache.set(e.key, {
          key: e.key,
          authenticity: e.verdict === "pass" ? "pass" : "fail",
          authenticityReason: e.reason ?? "",
          since: e.since ?? today(),
        });
    return;
  }
  const raw = readJson<LegacyBlacklist>(join(logsDir(), LEGACY_BLACKLIST_FILE));
  if (!raw) return;
  const entries =
    "entries" in raw && typeof raw.entries === "object"
      ? raw.entries
      : (raw as Record<string, LegacyBlacklistEntry>);
  for (const [key, val] of Object.entries(entries))
    if (val && typeof val.since === "string")
      cache.set(key, {
        key,
        authenticity: "fail",
        authenticityReason: val.reason ?? "",
        since: val.since,
      });
}

function loadLocal(): void {
  cache.clear();
  const raw = readJson<VerdictEntry[]>(cachePath());
  if (Array.isArray(raw)) {
    for (const e of raw)
      if (e && typeof e.key === "string") cache.set(e.key, e);
    return;
  }
  migrateLegacyAuthenticity();
}

// Passes recorded before testedAt existed get a synthetic date spread over the
// last TTL window, so the first run after the upgrade retests a slice of the
// fleet per night instead of all of it at once.
function backfillTestedAt(): void {
  const now = Date.now();
  for (const e of cache.values()) {
    if (!e.success || e.testedAt) continue;
    const ageDays = keyHash(e.key + ":backfill") % TEST_PASS_TTL_DAYS;
    e.testedAt = new Date(now - ageDays * DAY_MS).toISOString().slice(0, 10);
  }
}

export async function loadVerdictCache(store?: VerdictStore): Promise<void> {
  loadLocal();
  backfillTestedAt();
  activeStore = store ?? null;
  lastPushAt = Date.now();
  if (!store) return;
  try {
    const remote = await store.fetchVerdicts();
    const entries = (remote ?? []).filter(
      (e): e is VerdictEntry =>
        !!e &&
        typeof e === "object" &&
        typeof (e as VerdictEntry).key === "string",
    );
    const merged = mergeVerdicts([...cache.values()], entries);
    cache.clear();
    for (const e of merged) cache.set(e.key, e);
    consola.info(
      t("CORE.VERDICT_STORE.PULLED", {
        store: store.label,
        remote: entries.length,
        total: merged.length,
      }),
    );
  } catch (err) {
    consola.warn(
      t("CORE.VERDICT_STORE.PULL_FAILED", {
        store: store.label,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

// Re-read the object first so a run that finished elsewhere meanwhile is kept.
// Pushes are serialised: two interleaved read-merge-write cycles on the same
// object would drop each other's entries.
export async function pushVerdictCache(store: VerdictStore): Promise<void> {
  if (inflightPush) return inflightPush;
  inflightPush = pushOnce(store).finally(() => {
    inflightPush = null;
  });
  return inflightPush;
}

async function pushOnce(store: VerdictStore): Promise<void> {
  await flushVerdictHistory(store);
  try {
    const remote = ((await store.fetchVerdicts()) ?? []).filter(
      (e): e is VerdictEntry =>
        !!e &&
        typeof e === "object" &&
        typeof (e as VerdictEntry).key === "string",
    );
    const merged = mergeVerdicts(remote, [...cache.values()]);
    await store.putVerdicts(merged);
    // Probes kept recording during the round trips; fold them in before the
    // refill, synchronously, so nothing recorded meanwhile is dropped.
    const final = mergeVerdicts(merged, [...cache.values()]);
    cache.clear();
    for (const e of final) cache.set(e.key, e);
    writeJsonAtomic(cachePath(), final, { pretty: false });
    lastPushAt = Date.now();
    consola.info(
      t("CORE.VERDICT_STORE.PUSHED", {
        store: store.label,
        total: merged.length,
      }),
    );
  } catch (err) {
    consola.warn(
      t("CORE.VERDICT_STORE.PUSH_FAILED", {
        store: store.label,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

// Every verdict write lands on disk at once and in the store at most every
// interval, so a run killed at any point (Job deadline, OOM, Ctrl-C) keeps
// what it probed: the next run loads the local file before merging the store.
const PUSH_MIN_INTERVAL_MS = 10 * 60 * 1000;

function persist(): void {
  saveVerdictCache();
  if (!activeStore || inflightPush) return;
  if (Date.now() - lastPushAt < PUSH_MIN_INTERVAL_MS) return;
  void pushVerdictCache(activeStore);
}

export function saveVerdictCache(): void {
  if (cache.size === 0) return;
  writeJsonAtomic(cachePath(), [...cache.values()], { pretty: false });
  void flushVerdictHistory();
}

export const getVerdict = (key: string): VerdictEntry | undefined =>
  cache.get(key);

export function recordTestVerdict(opts: {
  key: string;
  success: boolean;
  streamSuccess: boolean | null;
  toolCallSuccess: boolean | null;
  toolParallel: boolean | null;
  /** False when the tool verdict was replayed from the cache (evidence not refreshed). */
  toolFresh: boolean;
  transientFail?: boolean;
  failStatus?: number;
}): void {
  const prior = cache.get(opts.key);
  const entry: VerdictEntry = prior ?? { key: opts.key, since: today() };
  if (opts.success) {
    entry.success = true;
    entry.streamSuccess = opts.streamSuccess;
    entry.since = today();
    entry.testedAt = today();
    delete entry.failedAt;
    delete entry.failTransient;
    delete entry.failStatus;
  } else {
    delete entry.success;
    delete entry.streamSuccess;
    entry.failedAt = new Date().toISOString();
    delete entry.failClearedAt;
    if (opts.transientFail) entry.failTransient = true;
    else delete entry.failTransient;
    if (opts.failStatus !== undefined) entry.failStatus = opts.failStatus;
    else delete entry.failStatus;
  }
  if (opts.toolFresh && opts.toolCallSuccess !== null) {
    entry.toolCallSuccess = opts.toolCallSuccess;
    entry.toolParallel = opts.toolParallel;
  }
  const hasEvidence =
    entry.success !== undefined ||
    entry.failedAt !== undefined ||
    entry.toolCallSuccess !== undefined ||
    entry.authenticity !== undefined;
  if (hasEvidence) cache.set(opts.key, entry);
  else cache.delete(opts.key);
  persist();
}

// A fail caused by a stale cached lane key is not a merchant verdict; the
// caller re-keys and re-probes, and that probe records the real outcome.
export function clearTestFail(key: string): void {
  const entry = cache.get(key);
  if (!entry?.failedAt) return;
  delete entry.failedAt;
  delete entry.failTransient;
  delete entry.failStatus;
  entry.failClearedAt = new Date().toISOString();
  persist();
}

export function recordReasoning(
  key: string,
  evidence: Omit<ReasoningEvidence, "at">,
): void {
  const entry: VerdictEntry = cache.get(key) ?? { key, since: today() };
  entry.reasoning = { ...evidence, at: new Date().toISOString() };
  cache.set(key, entry);
  persist();
}

const MEDIA_SEEN_TTL_DAYS = 14;
const MEDIA_BLIND_TTL_DAYS = 4;
const MEDIA_UNCLEAR_TTL_DAYS = 0.5;

export function isMediaFresh(key: string, kind: MediaKind): boolean {
  const media = cache.get(key)?.media?.[kind];
  if (!media) return false;
  const days =
    media.seen === undefined
      ? MEDIA_UNCLEAR_TTL_DAYS
      : media.seen
        ? MEDIA_SEEN_TTL_DAYS
        : MEDIA_BLIND_TTL_DAYS;
  return Date.now() - Date.parse(media.at) < days * DAY_MS;
}

export function recordMedia(
  key: string,
  kind: MediaKind,
  seen: boolean | undefined,
): void {
  const entry: VerdictEntry = cache.get(key) ?? { key, since: today() };
  // An unclear ask keeps what an earlier one proved.
  const known = seen ?? entry.media?.[kind]?.seen;
  const at =
    seen === undefined && known !== undefined
      ? new Date(
          Date.now() -
            ((known ? MEDIA_SEEN_TTL_DAYS : MEDIA_BLIND_TTL_DAYS) -
              MEDIA_UNCLEAR_TTL_DAYS) *
              DAY_MS,
        ).toISOString()
      : new Date().toISOString();
  entry.media = {
    ...entry.media,
    [kind]: { ...(known !== undefined && { seen: known }), at },
  };
  cache.set(key, entry);
  persist();
}

export function recordPrefixProbe(
  key: string,
  probe: { billed: number; wire: string; state: string; leak?: string[] },
): void {
  const entry: VerdictEntry = cache.get(key) ?? { key, since: today() };
  const history = [
    ...(entry.prefixProbe?.history ?? []),
    { billed: probe.billed, day: today() },
  ].slice(-PREFIX_HISTORY);
  entry.prefixProbe = {
    ...probe,
    history,
    at: new Date().toISOString(),
  };
  cache.set(key, entry);
  persist();
}

const PREFIX_HISTORY = 6;
const CACHE_HISTORY = 6;

/** Keeps the first cold prompt of each day: the fraud rule wants separate days. */
export function recordCacheProbe(
  key: string,
  probe: { prompt: number; cached: number; cacheWrite?: number },
): void {
  const entry: VerdictEntry = cache.get(key) ?? { key, since: today() };
  const prior = entry.cacheProbe?.history ?? [];
  if (prior.some((h) => h.day === today())) return;
  entry.cacheProbe = {
    history: [...prior, { day: today(), ...probe }].slice(-CACHE_HISTORY),
    at: new Date().toISOString(),
  };
  cache.set(key, entry);
  persist();
}

export function getCacheProbe(key: string): CacheProbeEvidence | undefined {
  return cache.get(key)?.cacheProbe;
}
export const PREFIX_PROBE_TTL_DAYS = 7;

/** Lanes holding a system prompt probe, for the prefix clustering. */
export function prefixProbeEntries(): VerdictEntry[] {
  return [...cache.values()].filter((e) => e.prefixProbe !== undefined);
}

/** Every cached entry, for callers that map channels back to their lane keys. */
export function verdictEntries(): VerdictEntry[] {
  return [...cache.values()];
}

export function markAuthDisabled(key: string, channel: string): void {
  const entry: VerdictEntry = cache.get(key) ?? { key, since: today() };
  entry.authDisabled = { channel, at: new Date().toISOString() };
  cache.set(key, entry);
  persist();
}

/** Keys whose channel the sync set to status 2 for an authenticity fail. */
export function authDisabledKeys(channel: string): string[] {
  return [...cache.values()]
    .filter((e) => e.authDisabled?.channel === channel)
    .map((e) => e.key);
}

export function clearAuthDisabled(key: string): void {
  const entry = cache.get(key);
  if (!entry?.authDisabled) return;
  delete entry.authDisabled;
  entry.authDisabledClearedAt = new Date().toISOString();
  cache.set(key, entry);
  persist();
}

export const REASONING_FAIL_REASON = "no-visible-reasoning";

/** A reasoning fail is evidence about one probe, so a later probe that shows
 *  the lane thinking withdraws it instead of waiting out the fail's day. */
export function clearReasoningFail(key: string): void {
  const entry = cache.get(key);
  if (
    entry?.authenticity !== "fail" ||
    entry.authenticityReason !== REASONING_FAIL_REASON
  )
    return;
  entry.authenticity = "pass";
  entry.verifiedAt = new Date().toISOString();
  delete entry.authenticityReason;
  delete entry.authFailedAt;
  cache.set(key, entry);
  persist();
}

export function isReasoningFresh(key: string): boolean {
  const at = cache.get(key)?.reasoning?.at;
  return (
    !!at && Date.now() - Date.parse(at) < REASONING_TTL_HOURS * 60 * 60 * 1000
  );
}

export const USAGE_CHECK_TTL_DAYS = 7;

export function isUsageCheckDue(key: string): boolean {
  const at = cache.get(key)?.usageCheckedAt;
  return !at || Date.now() - Date.parse(at) > USAGE_CHECK_TTL_DAYS * DAY_MS;
}

export function recordUsageCheck(key: string): void {
  const entry: VerdictEntry = cache.get(key) ?? { key, since: today() };
  entry.usageCheckedAt = new Date().toISOString();
  cache.set(key, entry);
  persist();
}

export const storedTokenizerDelta = (
  entry: VerdictEntry | undefined,
): number | undefined =>
  entry?.tokenizerText === TOKEN_TEXT_VERSION
    ? entry.tokenizerDelta
    : undefined;

export function recordTokenizerDelta(key: string, delta: number): void {
  const entry: VerdictEntry = cache.get(key) ?? { key, since: today() };
  const prior = storedTokenizerDelta(entry);
  // A moved delta is a new backend: its reasoning was never measured either
  // (a7:4664 glm-5.3 kept a stale "visible" from the old backend and served
  // with no reasoning at all).
  if (prior !== undefined && prior !== delta) {
    delete entry.passStreak;
    delete entry.reasoning;
  }
  entry.tokenizerDelta = delta;
  entry.tokenizerText = TOKEN_TEXT_VERSION;
  cache.set(key, entry);
  persist();
}

export function setAuthenticityVerdict(
  key: string,
  verdict: AuthenticityVerdict,
  reason: string,
): void {
  const prior = cache.get(key);
  // A pass cannot overturn a fail that is still inside its day; once the fail
  // has aged out, the probe that produced this pass is the retest.
  const applied = !(verdict === "pass" && isAuthenticityFailFresh(prior));
  pendingHistory.push({
    key,
    at: new Date().toISOString(),
    verdict,
    reason,
    prior: prior?.authenticity ?? null,
    priorReason: prior?.authenticityReason ?? "",
    applied,
  });
  if (!applied) return;
  const entry: VerdictEntry = prior ?? { key, since: today() };
  entry.authenticity = verdict;
  entry.authenticityReason = reason;
  if (verdict === "fail") {
    // A second fail inside the same block is the same strike.
    const strikes = isAuthenticityFailFresh(prior)
      ? authFailStrikes(prior)
      : authFailStrikes(prior) + 1;
    entry.since = today();
    entry.authFailedAt = new Date().toISOString();
    entry.authFailStrikes = strikes;
    delete entry.verifiedAt;
    delete entry.passStreak;
    if (
      strikes === AUTH_FAIL_PERMANENT_STRIKES &&
      authFailStrikes(prior) < strikes
    )
      consola.warn(
        t("CORE.TESTER.AUTHENTICITY_PERMANENT", { key, strikes, reason }),
      );
  } else {
    entry.passStreak =
      prior?.authenticity === "pass" ? (prior.passStreak ?? 1) + 1 : 1;
    entry.verifiedAt = new Date().toISOString();
    delete entry.authFailedAt;
    delete entry.authFailStrikes;
  }
  cache.set(key, entry);
  persist();
}
