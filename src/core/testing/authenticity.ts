/**
 * Authenticity for every text lane: ai-model-verifier's rule engine on the wire
 * the channel is sold on, judged against the model's maker, mapped onto the
 * verdict cache. Only Claude's verdicts carry authority today; for every other
 * maker the ladder observes (every finding is recorded, none rejects) until the
 * observation log has shown how those models answer. `authenticity.observeOnly`
 * in config.yml promotes a maker by naming fewer rules, `[]` for none.
 */

import { matchesAnyPattern } from "@core/catalog/constants/patterns";
import { paceUpstreamRequest } from "@core/infra/concurrency";
import { fetchSameHost } from "@core/infra/http";
import { t } from "@server/i18n";
import {
  probeCache,
  probeKnowledge,
  probeToolShape,
  runRules,
  type CacheProbeSample,
  type KnowledgeSample,
  type ToolShapeSample,
  type Finding,
  type ProbeAttempt,
  type RuleId,
  type RuleRun,
  type TransportFn,
  type VendorId,
} from "ai-model-verifier";
import { MAKERS, makerFor, type MakerId } from "ai-model-verifier/makers";
import { normalizeModelId } from "ai-model-verifier/models";
import {
  WRAPPED_DELTA,
  type TokenizerFingerprintResult,
} from "ai-model-verifier/rules";
import { toBareName } from "@core/catalog/bare-name";
import {
  answerFingerprintDue,
  answerFingerprintRepeats,
  laneHistory,
  observationDue,
  recordFingerprintRun,
} from "./answer-fingerprints";
import { consola } from "consola";
import { cannedReplyMarker, injectedLinkMarker } from "./canned-replies";
import {
  probeGeminiSource,
  type GeminiSourceSample,
} from "./gemini-source-probe";
import { judgeGptBehindGemini } from "./gemini-gpt-check";
import { probeKiro } from "./kiro-probe";
import { checkNumbers } from "./number-check";
import { recordReplyCost } from "./probe-cost";
import { recordProbeRequestId } from "./probe-ids";
import type { AuthenticityProbeLog } from "./types";
import {
  failUpstreamGroup,
  getVerdict,
  isAuthenticityFailFresh,
  isAuthenticityPassFresh,
  recordObservation,
  recordCacheProbe,
  recordPrefixProbe,
  setAuthenticityVerdict,
  upstreamGroupOf,
} from "./verdict-cache";
import { resetPrefixClusters } from "./prefix-clusters";

export const authenticityProbeAccumulator = new Map<
  string,
  AuthenticityProbeLog[]
>();

const systemStateOf = (data: unknown): string =>
  data && typeof data === "object" && "state" in data
    ? String(data.state)
    : "unscored";

// "wrapper-leak: antigravity, cursor" names what the hidden instructions revealed.
const leakedNames = (reason: string): string[] =>
  reason
    .replace(/^[^:]*:/, "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

// Upstream groups caught behind a hidden prompt this run, with the reason
// their remaining lanes fail on.
const wrappedGroups = new Map<string, string>();

export function resetAuthenticityProbes(): void {
  authenticityProbeAccumulator.clear();
  wrappedGroups.clear();
}

// A hidden prompt is the group's wrapper, not one model's: every lane behind it
// carries the same prompt and the same bill.
function failWrappedGroup(key: string, reason: string): void {
  const group = upstreamGroupOf(key);
  if (!group || wrappedGroups.has(group)) return;
  const groupReason = `upstream group of ${key}: ${reason}`;
  wrappedGroups.set(group, groupReason);
  const hit = failUpstreamGroup(key, groupReason);
  consola.warn(
    t("CORE.TESTER.AUTHENTICITY_GROUP_FAIL", {
      group,
      key,
      count: hit.length,
    }),
  );
}

export const isAuthenticityBlacklisted = (key: string): boolean =>
  isAuthenticityFailFresh(getVerdict(key));

export const isAuthenticityPassCached = (
  key: string,
  baseUrl?: string,
): boolean => isAuthenticityPassFresh(getVerdict(key), baseUrl);

/** Wire format of the probe: the one the channel is sold on. */
export type AuthenticityWire = Extract<
  VendorId,
  "anthropic" | "openai" | "gemini"
>;

// The behavioural ladder, in the library's precedence order.
const LADDER: readonly RuleId[] = [
  "thinking-floor",
  "coding-tool",
  "scam",
  "cjk-leak",
  "mux",
  "foreign",
  "quorum",
  "tier-self-report",
];
// Judged for every maker: a model coached to hide its backend restates the
// coaching in its own reasoning, which no self-confusion explains away; a
// platform refusal sent as the reply at 200 is billed and never failed over; and
// a reply whose own model field names another model is not the model sold. A
// model that thinks only when asked and skips it at high effort is the same
// model run without its reasoning, which users read as a worse one. A persona
// prompt cannot change how the backend splits text, so a vocabulary of another
// maker is another model. A Western lab's model that will not talk about
// Tiananmen 1989 is a Chinese model under its name. A thinking signature that
// holds no signature was written by whatever invented the block, and one-word
// picks genuine Claude never makes are the substitute's own taste. Reasoning
// that speaks as another model, or quotes a private identity prompt in another
// maker's clipped style, shows the persona the answers hide.
const ENFORCED: readonly RuleId[] = [
  "masked-identity",
  "foreign-self-reference",
  "covert-persona",
  "signature",
  "foreign-answers",
  "fake-200",
  "encoding-mangled",
  "censored-history",
  "substituted",
  "served-model-mismatch",
  "thinking-honored",
  "tokenizer-family",
];
// Never a verdict, only evidence. The survey asks its own questions (injected
// system prompt, a sum, a JSON self-description); the answer fingerprint is
// the one-word battery accumulated per lane in answer-fingerprints.ts.
const OBSERVED: readonly RuleId[] = [
  "token-truth",
  "envelope",
  "survey",
  "think-leak",
  "reasoning-style",
  "wrapper-leak",
  "mask-contradiction",
  "answer-fingerprint",
  "tokenizer-probe",
  "system-prompt",
];
const BATTERY: ReadonlySet<RuleId> = new Set([
  "answer-fingerprint",
  "foreign-answers",
  "tokenizer-probe",
]);
// Asked first, about 16 requests. A lane they fail is not asked anything else.
// Rules sharing evidence sit on the same side, or it is bought twice.
const LATER: ReadonlySet<RuleId> = new Set([
  ...BATTERY,
  "thinking-floor",
  "thinking-honored",
  "signature",
  "encoding-mangled",
  "system-prompt",
  "tokenizer-fingerprint",
  "token-truth",
]);
const DAY_MS = 24 * 3_600_000;
const isDayOld = (at: string | undefined): boolean =>
  !at || Date.now() - Date.parse(at) >= DAY_MS;

let observeOnlyByMaker: Record<string, readonly string[]> = {};
let foreignNeedsBothProbes: ReadonlySet<string> = new Set();

/** From config.yml `authenticity`: rules that only log (per maker id or `*`), and makers with the strict foreign rule. */
export function setAuthenticityObserveOnly(
  cfg?: Record<string, readonly string[]>,
  bothProbes?: readonly string[],
): void {
  observeOnlyByMaker = cfg ?? {};
  foreignNeedsBothProbes = new Set(bothProbes ?? []);
}

const IDENTITY_PROBES = ["identity", "model-name"];

// Genuine small models drift on one identity question and answer "gpt-4o" there
// while naming their own maker on the other, so for a listed maker only two
// foreign answers with no own name are another model.
function foreignHolds(
  maker: MakerId | null,
  probes: RuleRun["probes"],
): boolean {
  if (!maker || !foreignNeedsBothProbes.has(maker)) return true;
  const own = makerFor(MAKERS, maker);
  const names = [...(own?.home ?? []), ...(own?.modelNames ?? [])].map((n) =>
    n.toLowerCase(),
  );
  const identity = probes.filter((p) => IDENTITY_PROBES.includes(p.label));
  return (
    identity.length === IDENTITY_PROBES.length &&
    identity.every((p) => p.signal === "foreign") &&
    !identity.some((p) => {
      const text = (p.responseText ?? "").toLowerCase();
      return names.some((n) => text.includes(n));
    })
  );
}

function observedFor(maker: MakerId | null): ReadonlySet<string> {
  const cfg =
    (maker ? observeOnlyByMaker[maker] : undefined) ?? observeOnlyByMaker["*"];
  if (cfg) return new Set(cfg);
  return new Set(
    maker === "anthropic" ? [] : [...LADDER, "number-fingerprint"],
  );
}

let selfReferenceNames: Record<string, Record<string, readonly string[]>> = {};

/** Each provider block's own `selfReferenceAllowed` (model glob to names), keyed by provider name. */
export function setSelfReferenceAllowed(
  cfg?: Record<string, Record<string, readonly string[]>>,
): void {
  selfReferenceNames = cfg ?? {};
}

// Every quote the rule found must name one of the allowed names, so an allowed
// "I am Claude" never covers an "I am Kimi" in the same run.
function selfReferenceAllowed(
  logKey: string,
  model: string,
  f: Finding,
): boolean {
  if (f.rule !== "foreign-self-reference") return false;
  const provider = (logKey.split("|")[0] ?? "").split(/[:/]/)[0] ?? "";
  const bare = (model.split("/").pop() ?? model).toLowerCase();
  const hits = Reflect.get(Object(f.data), "hits");
  const quotes = Array.isArray(hits)
    ? hits.map((h) =>
        String(Reflect.get(Object(h), "quote") ?? "").toLowerCase(),
      )
    : [f.reason.toLowerCase()];
  return Object.entries(selfReferenceNames[provider] ?? {}).some(
    ([glob, names]) =>
      matchesAnyPattern(bare, [glob]) &&
      quotes.every((q) => names.some((n) => q.includes(n.toLowerCase()))),
  );
}

type ReplyMeta = { requestId?: string; replyCost?: number };
// The library logs a probe without its response headers, so the transport
// queues each reply's id and price under the prompt it sent and the log takes
// them back in order (repeated fingerprint cells send identical prompts).
type ReplyMetaQueue = Map<string, ReplyMeta[]>;

function promptKey(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  for (const field of ["messages", "contents", "input", "prompt"])
    if (field in body) return JSON.stringify(Reflect.get(body, field));
  return "";
}

/** Bridges the library's injected transport onto plain fetch with our pacing. */
const verifierTransport =
  (
    replies: ReplyMetaQueue,
    replyIds: string[],
    extraHeaders?: Record<string, string>,
  ): TransportFn =>
  async (args) => {
    try {
      await paceUpstreamRequest(args.url);
      const res = await fetchSameHost(args.url, {
        method: "POST",
        headers: { ...args.headers, ...extraHeaders },
        body: JSON.stringify(args.reqBody),
        signal: AbortSignal.timeout(args.timeoutMs),
      });
      const requestId = recordProbeRequestId(
        res.headers,
        new URL(args.url).host,
      );
      const text = await res.text().catch(() => "");
      const replyCost = recordReplyCost(
        new URL(args.url).host,
        res.headers,
        text,
      );
      const key = promptKey(args.reqBody);
      const queue = replies.get(key) ?? [];
      queue.push({
        ...(requestId !== null ? { requestId } : {}),
        ...(replyCost !== null ? { replyCost } : {}),
      });
      replies.set(key, queue);
      let data: unknown = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      const replyId = Reflect.get(Object(data), "id");
      if (typeof replyId === "string") replyIds.push(replyId);
      return {
        status: res.status,
        data,
        error: null,
        corsBlocked: false,
      };
    } catch (err) {
      return {
        status: null,
        data: null,
        error: err instanceof Error ? err.message : String(err),
        corsBlocked: false,
      };
    }
  };

const probeLog =
  (key: string, replies: ReplyMetaQueue) =>
  (a: ProbeAttempt): void => {
    const reply = replies.get(promptKey(a.request.body))?.shift() ?? {};
    const entry: AuthenticityProbeLog = {
      ...reply,
      probe: a.label,
      pass: a.pass,
      authenticityRefusal: a.signal === "coding-tool",
      request: { url: a.request.url, body: a.request.body },
      response: a.responseText,
      ...(a.error !== undefined ? { error: a.error } : {}),
    };
    const list = authenticityProbeAccumulator.get(key);
    if (list) list.push(entry);
    else authenticityProbeAccumulator.set(key, [entry]);
  };

export type AuthenticityRun = {
  /** true: passed and recorded; false: failed and blacklisted; null: not decided this run. */
  authentic: boolean | null;
  fingerprint?: TokenizerFingerprintResult;
};

type LaneOpts = {
  baseUrl: string;
  apiKey: string;
  model: string;
  maker: MakerId | null;
  timeoutMs: number;
  logKey: string;
  wire: AuthenticityWire;
  extraBody?: Record<string, unknown>;
  extraHeaders?: Record<string, string>;
};

/**
 * One line per ladder run with everything the probes saw, so weeks of runs
 * can be read back per maker, per lane and per rule before any rule gets
 * authority over that maker.
 */
function observe(
  opts: LaneOpts,
  run: RuleRun,
  observed: ReadonlySet<string>,
  decisive: Finding | undefined,
  cacheProbe: CacheProbeSample | undefined,
  extra: {
    knowledge?: KnowledgeSample;
    toolShape?: ToolShapeSample;
    geminiSource?: GeminiSourceSample;
  } = {},
): void {
  const wouldFlag = run.findings
    .filter((f) => f.severity !== "note" && observed.has(f.rule))
    .map((f) => f.rule);
  const provider = opts.logKey.split("|")[0] ?? opts.logKey;
  const probe = (label: string) => run.probes.find((p) => p.label === label);
  const identity = [probe("identity"), probe("model-name")];
  const survey = (label: string) =>
    run.reports.survey?.find((s) => s.label === label)?.answer ?? "";
  // The judgement on the line is the previous pass's: the line is written
  // before the lanes are judged, and the fingerprint needs days anyway.
  const history = laneHistory(opts.logKey);
  recordObservation({
    at: new Date().toISOString(),
    key: opts.logKey,
    provider,
    model: opts.model,
    maker: opts.maker,
    wire: opts.wire,
    host: new URL(opts.baseUrl).host,
    ...(opts.extraBody ? { extraBody: opts.extraBody } : {}),
    ...(opts.extraHeaders ? { extraHeaders: opts.extraHeaders } : {}),
    observeOnly: [...observed],
    verdict: decisive
      ? decisive.severity === "inconclusive"
        ? "inconclusive"
        : "fail"
      : "pass",
    decisive: decisive?.rule ?? null,
    wouldFlag,
    findings: run.findings.map((f) => ({
      rule: f.rule,
      layer: f.layer,
      severity: f.severity,
      reason: f.reason,
    })),
    probes: run.probes.map((p) => ({
      label: p.label,
      pass: p.pass,
      signal: p.signal,
      reason: p.reason,
      transient: p.transient,
      muxFailure: p.muxFailure,
      httpStatus: p.httpStatus,
      latencyMs: p.latencyMs,
      detectedModel: p.detectedModel,
      usage: p.usage,
      finishReason: p.finishReason,
      reasoning: p.reasoning,
      errorBody: p.errorBody,
      text: p.responseText,
    })),
    reports: run.reports,
    ...(cacheProbe ? { cacheProbe } : {}),
    ...(extra.knowledge ? { knowledgeProbe: extra.knowledge } : {}),
    ...(extra.toolShape ? { toolShapeProbe: extra.toolShape } : {}),
    ...(extra.geminiSource ? { geminiSourceProbe: extra.geminiSource } : {}),
    ...(history ? { laneHistory: history } : {}),
  });
  recordFingerprintRun({
    key: opts.logKey,
    provider,
    model: opts.model,
    family: normalizeModelId(toBareName(opts.model)),
    maker: opts.maker,
    host: new URL(opts.baseUrl).host,
    run: {
      at: new Date().toISOString(),
      sample: run.reports.answerFingerprint ?? null,
      foreign: identity.some((p) => p?.signal === "foreign"),
      answered: identity.every((p) => !!p?.responseText),
      // A relay that reports no usage sends 0, which is no measurement.
      promptTokens: probe("creative")?.usage?.prompt || null,
      text: [
        probe("emotional")?.responseText ?? "",
        probe("creative")?.responseText ?? "",
        survey("self"),
      ]
        .filter(Boolean)
        .join("\n")
        .slice(0, 1200),
    },
  });
  for (const f of run.findings)
    if (f.severity !== "note" && observed.has(f.rule))
      consola.info(
        t("CORE.TESTER.AUTHENTICITY_OBSERVED", {
          model: opts.model,
          rule: f.rule,
          reason: f.reason,
          maker: opts.maker ?? "unknown",
        }),
      );
}

/**
 * Run the ladder and/or the tokenizer fingerprint on one lane. A decisive
 * finding blacklists the lane with the library's reason; an inconclusive one
 * (only transient shortfalls) leaves it unverified this run without a cache
 * write, so a rate limited lane is probed again instead of banned. A finding
 * on an observed rule is recorded and has no say.
 */
export async function runAuthenticity(
  opts: LaneOpts & { ladder: boolean; fingerprint: boolean },
): Promise<AuthenticityRun> {
  // The tokenizer fingerprint rides on every ladder run: its verdict is
  // Claude-only inside the library, so for other makers it is the two deltas
  // on the record and nothing else.
  // A rule named in `only` runs even with its check off, so a warm lane drops
  // the battery and the rule judging it from the list rather than only from `checks`.
  const group = upstreamGroupOf(opts.logKey);
  const groupReason = group ? wrappedGroups.get(group) : undefined;
  if (groupReason) {
    setAuthenticityVerdict(opts.logKey, "fail", groupReason);
    return { authentic: false };
  }
  const known = getVerdict(opts.logKey);
  const battery =
    opts.ladder &&
    (opts.maker === "anthropic"
      ? answerFingerprintDue(opts.logKey)
      : known?.authenticity === "pass" && observationDue(opts.logKey));
  const prefixDue = opts.ladder && isDayOld(known?.prefixProbe?.at);
  const only: RuleId[] = [
    ...(opts.ladder
      ? [...LADDER, ...ENFORCED, ...OBSERVED].filter(
          (r) =>
            (battery || !BATTERY.has(r)) &&
            (prefixDue || r !== "system-prompt"),
        )
      : []),
    ...(opts.fingerprint || opts.ladder
      ? ["tokenizer-fingerprint" as const]
      : []),
  ];
  if (only.length === 0) return { authentic: null };
  const replies: ReplyMetaQueue = new Map();
  const replyIds: string[] = [];
  const lane = {
    vendor: opts.wire,
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
    model: opts.model,
    mode: "server" as const,
    timeoutMs: opts.timeoutMs,
    transport: verifierTransport(replies, replyIds, opts.extraHeaders),
    ...(opts.extraBody ? { bodyExtras: opts.extraBody } : {}),
    onProbe: probeLog(opts.logKey, replies),
  };
  const observed = observedFor(opts.maker);
  const judging = (f: Finding) =>
    f.severity !== "note" &&
    !observed.has(f.rule) &&
    !selfReferenceAllowed(opts.logKey, opts.model, f);
  const ask = async (rules: RuleId[]): Promise<RuleRun> => {
    if (rules.length === 0) return { findings: [], reports: {}, probes: [] };
    const raw = await runRules({
      ...lane,
      only: rules,
      checks: battery
        ? { answerFingerprint: { repeats: answerFingerprintRepeats() } }
        : {},
    });
    if (raw.probes.length === 0 || foreignHolds(opts.maker, raw.probes))
      return raw;
    return {
      ...raw,
      findings: raw.findings.map((f) =>
        f.rule === "foreign" && f.severity === "fail"
          ? {
              ...f,
              severity: "note" as const,
              reason: `${f.reason} (one probe or own name)`,
            }
          : f,
      ),
    };
  };
  const first = await ask(only.filter((r) => !LATER.has(r)));
  const caught = first.findings.some(
    (f) => f.severity === "fail" && judging(f),
  );
  const [later, numbers, kiro] = await Promise.all([
    ask(caught ? [] : only.filter((r) => LATER.has(r))),
    battery && !caught && opts.maker === "openai" && opts.wire === "openai"
      ? checkNumbers(lane).catch(() => [])
      : [],
    opts.ladder &&
    !caught &&
    opts.maker === "anthropic" &&
    opts.wire !== "gemini"
      ? probeKiro(lane).catch(() => null)
      : null,
  ]);
  const run: RuleRun = {
    probes: first.probes,
    findings: [
      ...first.findings,
      ...later.findings,
      ...numbers,
      ...(kiro ? [kiro] : []),
    ],
    reports: { ...first.reports, ...later.reports },
  };
  // The hidden prompt is measured once a day, so other runs read the last result.
  const promptFinding = run.findings.find((f) => f.rule === "system-prompt");
  const promptState = promptFinding
    ? systemStateOf(promptFinding.data)
    : known?.prefixProbe?.state;
  const gptBehindGemini =
    opts.ladder && opts.maker === "google" && opts.wire === "openai"
      ? judgeGptBehindGemini(
          run.reports.tokenizerFamily?.state,
          replyIds,
          promptState === "injected-preamble",
        )
      : null;
  if (gptBehindGemini) run.findings.push(gptBehindGemini);
  // A billing note, never authenticity: relays rotating account pools miss caches
  // and report odd cache numbers routinely, which says nothing about the model.
  const cacheProbe =
    opts.ladder && !caught && isDayOld(known?.cacheProbe?.at)
      ? await probeCache(lane).catch(() => undefined)
      : undefined;
  const coldAttempt = cacheProbe?.attempts[0];
  if (coldAttempt && coldAttempt.prompt !== null && coldAttempt.cached !== null)
    recordCacheProbe(opts.logKey, {
      prompt: coldAttempt.prompt,
      cached: coldAttempt.cached,
      ...(coldAttempt.cacheWrite !== undefined
        ? { cacheWrite: coldAttempt.cacheWrite }
        : {}),
    });
  // Observations compared with reference lanes of the model, never a verdict.
  const knowledge =
    battery && !caught
      ? await probeKnowledge(lane).catch(() => undefined)
      : undefined;
  const toolShape =
    battery && !caught
      ? await probeToolShape(lane).catch(() => undefined)
      : undefined;
  const geminiSource =
    battery && !caught && opts.maker === "google" && opts.wire === "openai"
      ? await probeGeminiSource(opts).catch(() => undefined)
      : undefined;
  if (cacheProbe?.state === "cache-read-on-cold")
    consola.info(
      t("CORE.TESTER.CACHE_PROBE_COLD", {
        model: opts.model,
        key: opts.logKey,
        cached: cacheProbe.attempts.at(-1)?.cached ?? 0,
        prompt: cacheProbe.attempts.at(-1)?.prompt ?? 0,
      }),
    );
  const prefixBilled = run.reports.systemPrompt?.attempts[0]?.prompt;
  if (typeof prefixBilled === "number") {
    const systemFinding = run.findings.find((f) => f.rule === "system-prompt");
    const leakFinding = run.findings.find((f) => f.rule === "wrapper-leak");
    resetPrefixClusters();
    recordPrefixProbe(opts.logKey, {
      billed: prefixBilled,
      wire: opts.wire,
      state: systemStateOf(systemFinding?.data),
      ...(leakFinding ? { leak: leakedNames(leakFinding.reason) } : {}),
    });
  }
  const fingerprint = run.reports.tokenizerFingerprint;
  const wrapped =
    (fingerprint?.delta ?? 0) > WRAPPED_DELTA
      ? run.findings.find(
          (f) =>
            f.rule === "tokenizer-fingerprint" &&
            f.severity === "fail" &&
            !observed.has(f.rule),
        )
      : undefined;
  if (wrapped) failWrappedGroup(opts.logKey, wrapped.reason);
  // A cached pass runs the fingerprint alone, and a hidden prompt voids it.
  if (!opts.ladder) {
    if (!wrapped)
      return { authentic: null, ...(fingerprint ? { fingerprint } : {}) };
    setAuthenticityVerdict(opts.logKey, "fail", wrapped.reason);
    consola.warn(
      t("CORE.TESTER.AUTHENTICITY_ADDED", {
        key: opts.logKey,
        reason: wrapped.reason,
      }),
    );
    return { authentic: false, ...(fingerprint ? { fingerprint } : {}) };
  }

  const against = run.findings.filter(judging);
  const decisive: Finding | undefined =
    against.find((f) => f.severity === "fail") ?? against[0];
  observe(opts, run, observed, decisive, cacheProbe, {
    ...(knowledge ? { knowledge } : {}),
    ...(toolShape ? { toolShape } : {}),
    ...(geminiSource ? { geminiSource } : {}),
  });
  for (const f of run.findings.filter((f) => f.severity === "note"))
    consola.info(
      t("CORE.TESTER.AUTHENTICITY_NOTE", {
        model: opts.model,
        rule: f.rule,
        reason: f.reason,
      }),
    );

  const replyTextsSeen = [
    ...run.probes.map((p) => p.responseText),
    ...(run.reports.survey ?? []).map((s) => s.text),
  ];
  const canned = cannedReplyMarker(replyTextsSeen);
  const injected = canned ? undefined : injectedLinkMarker(replyTextsSeen);
  if (canned || injected) {
    const reason = canned
      ? `canned reply: "${canned}"`
      : `injected content: ${injected}`;
    consola.warn(
      t("CORE.TESTER.AUTHENTICITY_FAIL", {
        model: opts.model,
        rule: canned ? "canned-reply" : "injected-content",
        reason,
      }),
    );
    setAuthenticityVerdict(opts.logKey, "fail", reason);
    consola.warn(
      t("CORE.TESTER.AUTHENTICITY_ADDED", { key: opts.logKey, reason }),
    );
    return { authentic: false, ...(fingerprint ? { fingerprint } : {}) };
  }

  // Observe-only silences a rule's fail, not its lack of evidence: a reseller
  // passed 10 lanes on 2026-11-09 with every probe answering 402.
  if (
    !decisive &&
    !run.probes.some((p) => !p.transient && (p.responseText ?? "") !== "")
  ) {
    consola.warn(
      t("CORE.TESTER.AUTHENTICITY_INCONCLUSIVE", {
        model: opts.model,
        reason: "no probe answered",
      }),
    );
    return { authentic: null, ...(fingerprint ? { fingerprint } : {}) };
  }
  if (!decisive) {
    setAuthenticityVerdict(opts.logKey, "pass", "");
    return { authentic: true, ...(fingerprint ? { fingerprint } : {}) };
  }
  if (decisive.severity === "inconclusive") {
    consola.warn(
      t("CORE.TESTER.AUTHENTICITY_INCONCLUSIVE", {
        model: opts.model,
        reason: decisive.reason,
      }),
    );
    return { authentic: null, ...(fingerprint ? { fingerprint } : {}) };
  }
  consola.warn(
    t("CORE.TESTER.AUTHENTICITY_FAIL", {
      model: opts.model,
      rule: decisive.rule,
      reason: decisive.reason,
    }),
  );
  setAuthenticityVerdict(opts.logKey, "fail", decisive.reason);
  consola.warn(
    t("CORE.TESTER.AUTHENTICITY_ADDED", {
      key: opts.logKey,
      reason: decisive.reason,
    }),
  );
  return { authentic: false, ...(fingerprint ? { fingerprint } : {}) };
}
