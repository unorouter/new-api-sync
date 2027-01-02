import { CHANNEL_TYPES } from "@core/catalog/constants/channel-types";
import { matchesAnyPattern } from "@core/catalog/constants/patterns";
import {
  inferModelType,
  isTestableModel,
} from "@core/catalog/constants/inference";
import { logTestSummary } from "@core/catalog/test-log";
import { throwIfRunAborted } from "@core/infra/abort";
import { getConcurrencyGate } from "@core/infra/concurrency";
import { TIMEOUTS, type ModelType } from "@core/types";
import { t } from "@server/i18n";
import { timingSnapshot } from "@core/infra/timing";
import { consola } from "consola";
import { pruneOldReports, reportsDir } from "@core/infra/paths";
import { writeFileSync } from "fs";
import { join } from "path";
import {
  authenticityProbeAccumulator,
  isAuthenticityBlacklisted,
  isAuthenticityPassCached,
  resetAuthenticityProbes,
  runAuthenticity,
} from "./authenticity";
import {
  AUTHENTICITY_FAIL_TTL_HOURS,
  REASONING_FAIL_REASON,
  clearReasoningFail,
  getVerdict,
  isAuthenticityPassFresh,
  isTestFailFresh,
  isReasoningFresh,
  isMediaFresh,
  isTestPassFresh,
  recordMedia,
  recordReasoning,
  recordTestVerdict,
  recordTokenizerDelta,
  storedTokenizerDelta,
  isUsageCheckDue,
  recordObservation,
  recordUsageCheck,
  saveVerdictCache,
  setAuthenticityVerdict,
} from "./verdict-cache";
import { prefixDecisionFor } from "./prefix-clusters";
import { cacheFraudFor } from "./cache-fraud";
import {
  mergeProbeBody,
  testReasoningRequest,
  testRequest,
  type ReasoningProbe,
  testStreamRequest,
  testToolCallRequest,
  withRetry,
  type RetryPolicy,
} from "./execution";
import {
  getAudioTestConfig,
  getEmbeddingTestConfig,
  getImageTestConfig,
  getMediaConfig,
  getRequestConfig,
  getStreamRequestConfig,
  getToolCallConfig,
  getVideoTestConfig,
} from "./request-configs";
import type {
  ModelRequestOpts,
  ModelTestDetail,
  ModelTestLog,
  OpenRouterEndpointsLog,
  PricingGateLog,
  ProviderCostEntry,
  TestExchange,
  TestReport,
} from "./types";
import type { ApplyReport, ProviderReport, SyncDiff } from "@core/types";
import { cannedReplyMarker, replyTexts } from "./canned-replies";
import { redactExchange, redactUrl } from "./redact";
import { makerForModel } from "ai-model-verifier/makers";
import { modelsMatch } from "ai-model-verifier/models";
import { fingerprintDrifted, mustAlwaysThink } from "ai-model-verifier/rules";
import { probeUsageTruth } from "./usage-truth";

let testReport: TestReport = {
  timestamp: new Date().toISOString(),
  providers: {},
  modelTests: [],
};
const passingByKey = new Map<string, ModelTestLog>();
const passKey = (provider: string, model: string) => `${provider}|${model}`;

// Dry-run gate: when set, testAndFilterModels treats every testable model as
// working and sends no upstream requests (no cost). runProviderPipeline sets
// it for the duration of one pipeline run.
let dryRunMode = false;
export function setDryRunMode(on: boolean): void {
  dryRunMode = on;
}

// Reset module-level state per run so the server doesn't leak run N's cache into N+1.
export function resetTestState(): void {
  testReport = {
    timestamp: new Date().toISOString(),
    providers: {},
    modelTests: [],
  };
  passingByKey.clear();
  dryRunMode = false;
  resetAuthenticityProbes();
}

function redactedReport(): TestReport {
  const pg = testReport.pricingGate;
  const oe = testReport.openrouterEndpoints;
  return {
    timestamp: testReport.timestamp,
    providers: testReport.providers,
    summary: testReport.summary,
    modelTests: testReport.modelTests.map((e) => ({
      ...e,
      http: redactExchange(e.http),
      stream: e.stream ? redactExchange(e.stream) : null,
      toolCall: e.toolCall ? redactExchange(e.toolCall) : null,
      authenticityProbes: e.authenticityProbes?.map((p) => ({
        ...p,
        request: { ...p.request, url: redactUrl(p.request.url) },
      })),
    })),
    pricingGate: pg && pg.length > 0 ? pg : undefined,
    openrouterEndpoints: oe && oe.length > 0 ? oe : undefined,
  };
}

function addTestResult(entry: ModelTestLog): void {
  const key = passKey(entry.provider, entry.model);
  entry.authenticityProbes = authenticityProbeAccumulator.get(key);
  testReport.modelTests.push(entry);
  if (entry.http.pass) passingByKey.set(key, entry);
}

function ensureProviderEntry(provider: string): ProviderCostEntry {
  let entry = testReport.providers[provider];
  if (!entry) testReport.providers[provider] = entry = {};
  return entry;
}

export function recordProviderCost(provider: string, testCost: number): void {
  ensureProviderEntry(provider).testCost = testCost;
}

export function recordRunSummary(input: {
  providerReports: ProviderReport[];
  apply: ApplyReport;
  diff: SyncDiff;
  elapsedMs: number;
  success: boolean;
}): void {
  for (const r of input.providerReports) {
    const entry = ensureProviderEntry(r.name);
    entry.success = r.success;
    if (r.error) entry.error = r.error;
    entry.groups = r.groups;
    entry.models = r.models;
    entry.tokens = r.tokens;
  }

  const channelTagByName = new Map<string, string>();
  for (const op of input.diff.channels) {
    const channel = op.type === "delete" ? op.existing : op.value;
    if (channel.tag) channelTagByName.set(channel.name, channel.tag);
  }
  const ops: Array<["created" | "updated" | "deleted", string[]]> = [
    ["created", input.apply.channels.created],
    ["updated", input.apply.channels.updated],
    ["deleted", input.apply.channels.deleted],
  ];
  for (const [op, keys] of ops) {
    for (const key of keys) {
      const tag = channelTagByName.get(key);
      if (!tag) continue;
      const entry = ensureProviderEntry(tag);
      if (!entry.channels)
        entry.channels = { created: [], updated: [], deleted: [] };
      entry.channels[op].push(key);
    }
  }

  testReport.summary = {
    providers: {
      passed: input.providerReports.filter((p) => p.success).length,
      total: input.providerReports.length,
    },
    channels: input.apply.channels,
    models: input.apply.models,
    options: input.apply.options,
    elapsedSeconds: +(input.elapsedMs / 1000).toFixed(2),
    timing: timingSnapshot(),
    success: input.success,
    errors: input.apply.errors.length > 0 ? input.apply.errors : undefined,
  };
}

export function recordPricingGate(entry: PricingGateLog): void {
  if (!testReport.pricingGate) testReport.pricingGate = [];
  if (testReport.pricingGate.some((e) => e.exposed === entry.exposed)) return;
  testReport.pricingGate.push(entry);
}

export function recordOpenRouterEndpointsForModel(
  entry: OpenRouterEndpointsLog,
): void {
  if (!testReport.openrouterEndpoints) testReport.openrouterEndpoints = [];
  if (testReport.openrouterEndpoints.some((e) => e.id === entry.id)) return;
  testReport.openrouterEndpoints.push(entry);
}

export function writeTestReport(): string | null {
  saveVerdictCache();
  if (testReport.modelTests.length === 0) return null;
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(reportsDir(), `${ts}-model-tests.json`);
  writeFileSync(path, JSON.stringify(redactedReport(), null, 2));
  pruneOldReports();
  consola.info(t("CORE.TESTER.REPORT_WRITTEN", { path }));
  return path;
}

// Rate limits / upstream outages / network errors are NOT evidence the model can't
// call tools; only a definitive 4xx or a completed-but-toolless response is.
function isTransientToolFailure(r: TestExchange): boolean {
  return r.status === undefined || r.status === 429 || r.status >= 500;
}

// The model name a response claims, when the upstream echoes one. Gemini's
// native reply names it in modelVersion: resold Gemini groups answered part of
// their Carbon and Argon traffic as 3.1-flash-lite there, invisible to `model`.
function servedModel(r: TestExchange | null): string | null {
  const data = r?.response;
  if (!data || typeof data !== "object") return null;
  const d = data as { model?: unknown; modelVersion?: unknown };
  for (const m of [d.model, d.modelVersion])
    if (typeof m === "string" && m.length > 0) return m;
  return null;
}

// Dots and dashes are interchangeable across relays (claude-opus-4.8 vs
// claude-opus-4-8) and dated ids are the same model as their base
// (claude-haiku-4-5-20251001), so compare on the shared prefix.

export interface ModelCapabilityHint {
  supportsTools?: boolean;
  isReasoning?: boolean;
  supportsVision?: boolean;
  supportsVideo?: boolean;
}

const HTTP_CONFIG_BY_TYPE = {
  image: getImageTestConfig,
  video: getVideoTestConfig,
  embedding: getEmbeddingTestConfig,
  audio: getAudioTestConfig,
  text: getRequestConfig,
} as const;

// prettier-ignore
let reasoningRequired: Record<string, string[]> = {};

/** From config.yml `authenticity.requireReasoning`. */
let reasoningWhitelist: string[] = [];

let nothinkModels: string[] = [];

let providerNothink: Record<string, string[]> = {};

/** Each provider block's own `nothinkModels`, keyed by provider name. */
export function setProviderNothink(cfg?: Record<string, string[]>): void {
  providerNothink = cfg ?? {};
}

export function isNothinkModel(provider: string, model: string): boolean {
  return matchesAnyPattern(model, [
    ...nothinkModels,
    ...(providerNothink[provider] ?? []),
  ]);
}

let mediaProbeExclude: string[] | undefined;

/** From config.yml `mediaProbe`; absent, no lane is asked. */
export function setMediaProbe(cfg?: { exclude?: string[] }): void {
  mediaProbeExclude = cfg && (cfg.exclude ?? []);
}

export function setReasoningRequired(
  cfg?: Record<string, string[]>,
  whitelist?: string[],
  nothink?: string[],
): void {
  reasoningRequired = cfg ?? {};
  reasoningWhitelist = whitelist ?? [];
  nothinkModels = nothink ?? [];
}

// prefix is the lane label (a7:2846, si, relay/group/vendor); an entry names it as
// provider/merchant and may narrow to a model glob.
function reasoningWhitelisted(prefix: string, model: string): boolean {
  const [provider, merchant] = prefix.split(/[:/]/);
  return reasoningWhitelist.some((entry) => {
    const [p, m, glob] = entry.split("/");
    return (
      p === provider &&
      m === merchant &&
      (!glob || matchesAnyPattern(model, [glob]))
    );
  });
}

export interface ProbeOverride {
  models: string[];
  providers?: string[];
  timeoutMs?: number;
  body?: Record<string, unknown>;
}

/** From config.yml `probeOverrides`. */
let probeOverrides: ProbeOverride[] = [];

export function setProbeOverrides(rules?: ProbeOverride[]): void {
  probeOverrides = rules ?? [];
}

// Every matching rule applies in order, a later timeout or body key wins.
function probeOverrideFor(
  prefix: string,
  model: string,
): { timeoutMs?: number; body?: Record<string, unknown> } {
  const provider = prefix.split(/[:/]/)[0] ?? "";
  const bare = (model.split("/").pop() ?? model).toLowerCase();
  let timeoutMs: number | undefined;
  let body: Record<string, unknown> | undefined;
  for (const rule of probeOverrides) {
    if (rule.providers && !rule.providers.includes(provider)) continue;
    if (!matchesAnyPattern(bare, rule.models)) continue;
    if (rule.timeoutMs) timeoutMs = rule.timeoutMs;
    if (rule.body) body = { ...body, ...rule.body };
  }
  return { timeoutMs, body };
}

const REASONING_PROMPT =
  "Is 1001 prime? Think it through step by step, then answer.";
// Real glm-5.3 thinks about 1500 characters on this prompt; a7:5367 sent 30
// and passed while "> 0" was the bar.
const MIN_REASONING_CHARS = 100;
// A second, unrelated question: real reasoning differs with the prompt, a placeholder
// pasted into the reasoning field does not. An a7 neon seller sent the same coding-agent
// sentence as "thinking" on every request, 0 reasoning tokens over 2,888 (2026-12-02).
const CANNED_CHECK_PROMPT =
  "A train leaves at 9:40 and arrives at 13:15. How long is the trip? Think it through step by step, then answer.";
const CANNED_REASONING_REASON = "canned-reasoning";
const sameReasoning = (a: string, b: string): boolean => {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  return norm(a).length >= MIN_REASONING_CHARS && norm(a) === norm(b);
};

const mkDetail = (
  model: string,
  channelType: number,
  success: boolean,
  streamSuccess: boolean | null,
  toolCallSuccess: boolean | null,
  toolParallel: boolean | null,
  authenticityProbed: boolean,
  httpStatus?: number,
  errorText?: string,
): ModelTestDetail => ({
  model,
  success,
  streamSuccess,
  toolCallSuccess,
  toolParallel,
  authenticityProbed,
  channelType,
  ...(httpStatus !== undefined && { httpStatus }),
  ...(errorText && { errorText }),
});

const exchangeErrorText = (r: TestExchange): string =>
  (typeof r.response === "string"
    ? r.response
    : JSON.stringify(r.response ?? r.error ?? "")
  ).slice(0, 300);

// Balance-type answers: the caller's own wallet at that upstream is empty, which
// says nothing about whether the lane works.
const BALANCE_ERROR_RE =
  /可用额度不足|余额不足|额度不足|insufficient[_ ](user_)?(quota|balance|credit)|no credits available|out of credits|credit balance is too low/i;
export const isBalanceError = (d: ModelTestDetail): boolean =>
  !d.success && d.errorText !== undefined && BALANCE_ERROR_RE.test(d.errorText);

/** A probe the upstream answered with 429 or 5xx: the market was busy, the lane is not dead. */
export const isTransientProbeFailure = (d: ModelTestDetail): boolean =>
  !d.success &&
  d.httpStatus !== undefined &&
  (d.httpStatus === 429 || d.httpStatus >= 500);

// Rate limits, gateway errors and timeouts clear within hours; a 4xx, a wrong
// model or a substitution does not.
function isTransientStatus(status: number | undefined): boolean {
  return status === undefined || status === 429 || status >= 500;
}

async function testModels(opts: {
  baseUrl: string;
  apiKey: string;
  /** Per-model credential, for upstreams that mint one key per model. */
  apiKeyFor?: (model: string) => string | undefined;
  models: string[];
  channelType: number;
  useResponsesAPI?: boolean;
  concurrency?: number;
  timeoutMs?: number;
  logPrefix?: string;
  modelEndpoints?: Map<string, string[]>;
  retryPolicy?: RetryPolicy<TestExchange>;
  acceptRateLimited?: boolean | ((model: string) => boolean);
  // Set only for a hand-verified first party whose upstream persona trips
  // the probe; see skipAuthenticity in validations/config.ts.
  skipAuthenticity?: boolean;
  capabilities?: Map<string, ModelCapabilityHint>;
  extraBody?: Record<string, unknown>;
  extraHeaders?: Record<string, string>;
  familyOf?: (model: string) => string;
  usageTruth?: boolean;
}): Promise<{
  workingModels: string[];
  rateLimitedModels: string[];
  details: ModelTestDetail[];
}> {
  const useResponsesAPI = opts.useResponsesAPI ?? false;
  const familyOf = opts.familyOf ?? ((model: string) => model);
  // A lane's pin (body) and bid (headers) ride on every probe, so the probes
  // reach the provider the lane is priced on.
  const withExtraBody = <
    C extends { body: unknown; headers: Record<string, string> },
  >(
    cfg: C,
  ): C => ({
    ...cfg,
    ...(opts.extraBody
      ? { body: mergeProbeBody(cfg.body, opts.extraBody) }
      : {}),
    ...(opts.extraHeaders
      ? { headers: { ...cfg.headers, ...opts.extraHeaders } }
      : {}),
  });
  const timeoutMs = opts.timeoutMs ?? TIMEOUTS.MODEL_TEST_MS;
  const prefix = opts.logPrefix ?? "unknown";
  const gate = getConcurrencyGate();
  void opts.concurrency;

  const results: ModelTestDetail[] = await Promise.all(
    opts.models.map((model) =>
      gate.run(opts.baseUrl, async () => {
        throwIfRunAborted();
        const ep = passingByKey.get(passKey(prefix, model));
        if (ep)
          return mkDetail(
            model,
            opts.channelType,
            true,
            ep.stream?.pass ?? null,
            ep.toolCall?.pass ?? null,
            ep.toolCall?.toolParallel ?? null,
            false,
          );

        const blacklistKey = `${prefix}|${model}`;
        const apiKey = opts.apiKeyFor?.(model) ?? opts.apiKey;
        const maker = makerForModel(familyOf(model));
        const isAnthropic = maker === "anthropic";
        // Keyed on the MODEL, not the channel type: a7/openrouter test claude
        // over OpenAI-compat, and a blacklisted faker re-probed on every run
        // eventually passes once (fake identities are nondeterministic) and
        // wins a channel. Blacklisted stays blacklisted until hand-pruned.
        // A recorded fail is final for every model: the floor and substitution
        // checks write one for gemini/kimi/glm too, and a lane that beat them
        // once on a lucky probe must not come back (a7 2418 did).
        // A reasoning fail is re-measured, never replayed: the lane may think
        // on the next probe, and the probe itself is cached for a day.
        if (
          !opts.skipAuthenticity &&
          isAuthenticityBlacklisted(blacklistKey) &&
          getVerdict(blacklistKey)?.authenticityReason !== REASONING_FAIL_REASON
        ) {
          const http: TestExchange = {
            pass: false,
            request: { url: "", headers: {}, body: null },
            response: null,
            responseHeaders: {},
            error: t("CORE.TESTER.ERR_AUTHENTICITY_BLACKLISTED"),
          };
          addTestResult({
            provider: prefix,
            model,
            cost: null,
            http,
            stream: null,
            toolCall: null,
            authentic: false,
          });
          return mkDetail(
            model,
            opts.channelType,
            false,
            null,
            null,
            null,
            false,
          );
        }

        const reqOpts: ModelRequestOpts = {
          baseUrl: opts.baseUrl,
          apiKey,
          model,
          channelType: opts.channelType,
          useResponsesAPI,
        };
        const modelType = inferModelType(model, undefined, opts.modelEndpoints);
        const isText = modelType === "text";
        // The override body rides on the functional probes and the authenticity
        // ladder; the reasoning probe sets its own effort.
        const override = probeOverrideFor(prefix, model);
        const laneTimeoutMs = override.timeoutMs ?? timeoutMs;
        const withProbeBody = <
          C extends { body: unknown; headers: Record<string, string> },
        >(
          cfg: C,
        ): C => {
          const merged = withExtraBody(cfg);
          return override.body
            ? { ...merged, body: mergeProbeBody(merged.body, override.body) }
            : merged;
        };

        // Verdict reuse (logs/verdict-cache.json): a pair with a recorded pass is
        // not re-probed; force a retest by deleting its entry. Text pairs
        // additionally require a FRESH authenticity pass (verifiedAt inside
        // AUTHENTICITY_PASS_TTL_HOURS), so a merchant that swaps its backend after
        // the probe is re-checked within hours instead of never. Text pairs without a
        // definitive tool verdict fall through so the tool probe can complete them.
        const identityChecked = isText && !opts.skipAuthenticity;
        const cached = getVerdict(blacklistKey);
        // A fail the reasoning rule caused is measured again, not replayed.
        if (
          isTestFailFresh(cached) &&
          cached?.authenticityReason !== REASONING_FAIL_REASON
        ) {
          addTestResult({
            provider: prefix,
            model,
            cost: null,
            http: {
              pass: false,
              request: { url: "", headers: {}, body: null },
              response: null,
              responseHeaders: {},
              error: t("CORE.TESTER.ERR_FAIL_CACHED", {
                at: cached?.failedAt ?? "",
              }),
            },
            stream: null,
            toolCall: null,
            authentic: null,
          });
          return mkDetail(
            model,
            opts.channelType,
            false,
            null,
            null,
            null,
            false,
            cached?.failStatus,
          );
        }
        // Visible reasoning is evidence, so it is refreshed daily even while the
        // functional pass is still cached.
        const reasoningGlobs =
          reasoningRequired[prefix.split(/[:/]/)[0] ?? ""] ?? [];
        const bareModel = (model.split("/").pop() ?? model).toLowerCase();
        const mustReason =
          matchesAnyPattern(bareModel, reasoningGlobs) &&
          !reasoningWhitelisted(prefix, bareModel);
        let cannedReasoning = false;
        const probeReasoning = async (): Promise<boolean | null> => {
          if (!isText || opts.channelType === CHANNEL_TYPES.ANTHROPIC)
            return null;
          // Only a lane seen thinking is taken from the cache: on a marketplace
          // one probe that reached a non-thinking seller replayed as a fresh
          // fail every run for a day (si glm-5.2, 2026-11-19).
          const known = getVerdict(blacklistKey)?.reasoning;
          if (
            isReasoningFresh(blacklistKey) &&
            known &&
            (known.visible || known.withEffort === true)
          )
            return true;
          let ask: (
            effort: boolean,
            prompt?: string,
          ) => Promise<ReasoningProbe>;
          let callerSetEffort = false;
          if (opts.channelType === CHANNEL_TYPES.GEMINI) {
            // Native wire: thoughts are only returned when asked for, which is
            // what the gateway sends when a client requests reasoning.
            ask = (effort, prompt = REASONING_PROMPT) =>
              testReasoningRequest(
                {
                  url: `${reqOpts.baseUrl}/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${reqOpts.apiKey}`,
                  headers: { "Content-Type": "application/json" },
                  body: {
                    contents: [{ role: "user", parts: [{ text: prompt }] }],
                    generationConfig: {
                      maxOutputTokens: 2000,
                      ...(effort && {
                        thinkingConfig: { includeThoughts: true },
                      }),
                    },
                  },
                  completionMarker: "",
                },
                laneTimeoutMs,
              );
          } else {
            const base = getStreamRequestConfig(reqOpts);
            if (!base) return null;
            const cfg = withExtraBody(base);
            const body = { ...(cfg.body as Record<string, unknown>) };
            callerSetEffort = body.reasoning_effort !== undefined;
            ask = (effort, prompt = REASONING_PROMPT) =>
              testReasoningRequest(
                {
                  ...cfg,
                  body: {
                    ...body,
                    messages: [{ role: "user", content: prompt }],
                    max_tokens: 2000,
                    stream: true,
                    stream_options: { include_usage: true },
                    ...(effort && { reasoning_effort: "high" }),
                  },
                },
                laneTimeoutMs,
              );
          }
          const probe = await ask(false);
          if (probe.status !== 200) {
            consola.info(
              `[${prefix}] ${model}: ${t("CORE.TESTER.REASONING_UNMEASURED", { status: probe.status ?? "-" })}`,
            );
            return null;
          }
          const visible = probe.reasoningChars >= MIN_REASONING_CHARS;
          if (visible) {
            const other = await ask(false, CANNED_CHECK_PROMPT);
            if (
              other.status === 200 &&
              sameReasoning(probe.reasoningText, other.reasoningText)
            ) {
              cannedReasoning = true;
              recordReasoning(blacklistKey, {
                visible: false,
                chars: probe.reasoningChars,
                tokens: probe.reasoningTokens,
                withEffort: false,
              });
              consola.warn(
                `[${prefix}] ${model}: ${t("CORE.TESTER.REASONING_CANNED", { chars: probe.reasoningChars })}`,
              );
              return false;
            }
          }
          // Whether an explicit effort unlocks it tells which lanes need the
          // caller to ask for reasoning; only the plain answer is judged.
          let withEffort: boolean | undefined;
          if (!visible && !callerSetEffort) {
            const second = await ask(true);
            // A retry that never answered says nothing about the lane; si's Argon
            // took 89 s on the plain ask and thought fine once effort was set.
            if (second.status !== 200) {
              consola.info(
                `[${prefix}] ${model}: ${t("CORE.TESTER.REASONING_UNMEASURED", { status: second.status ?? "-" })}`,
              );
              return null;
            }
            withEffort = second.reasoningChars >= MIN_REASONING_CHARS;
          }
          recordReasoning(blacklistKey, {
            visible,
            chars: probe.reasoningChars,
            tokens: probe.reasoningTokens,
            ...(withEffort !== undefined && { withEffort }),
          });
          const key = visible
            ? "CORE.TESTER.REASONING_VISIBLE"
            : withEffort
              ? "CORE.TESTER.REASONING_EFFORT_ONLY"
              : "CORE.TESTER.REASONING_NONE";
          consola.info(
            `[${prefix}] ${model}: ${t(key, { chars: probe.reasoningChars, tokens: probe.reasoningTokens ?? "?" })}`,
          );
          return visible || withEffort === true;
        };
        // A required thinker that answers without visible reasoning is treated
        // like a substituted model: an authenticity fail that expires.
        // The lane must be able to think: on a plain request or when asked.
        const failsReasoning = (thinks: boolean | null): boolean => {
          if (cannedReasoning) {
            setAuthenticityVerdict(
              blacklistKey,
              "fail",
              CANNED_REASONING_REASON,
            );
            return true;
          }
          if (thinks === true) clearReasoningFail(blacklistKey);
          if (!mustReason || thinks !== false) return false;
          consola.warn(
            `[${prefix}] ${model}: ${t("CORE.TESTER.REASONING_REQUIRED_FAIL", { hours: AUTHENTICITY_FAIL_TTL_HOURS })}`,
          );
          setAuthenticityVerdict(blacklistKey, "fail", REASONING_FAIL_REASON);
          return true;
        };
        // Read from the cached measurement, not this run's probe: an unmeasured
        // probe (a 429) must not rename the lane back and break pins.
        const withNoThink = (detail: ModelTestDetail): ModelTestDetail => {
          const known = getVerdict(blacklistKey)?.reasoning;
          const noThink =
            isNothinkModel(prefix.split(/[:/]/)[0] ?? "", bareModel) &&
            known !== undefined &&
            !known.visible &&
            known.withEffort === false;
          // Cached too, for the same reason: one unmeasured run must not flip the name.
          const lanePrefix = prefixDecisionFor(blacklistKey);
          if (lanePrefix.hardFail) {
            setAuthenticityVerdict(blacklistKey, "fail", lanePrefix.hardFail);
            consola.warn(
              t("CORE.TESTER.AUTHENTICITY_ADDED", {
                key: blacklistKey,
                reason: lanePrefix.hardFail,
              }),
            );
          }
          if (lanePrefix.reason)
            recordObservation({
              at: new Date().toISOString(),
              key: blacklistKey,
              model,
              kind: "prefix",
              marked: lanePrefix.prefixTokens !== undefined,
              measured: lanePrefix.measured,
              reason: lanePrefix.reason,
            });
          const prefixTokens = lanePrefix.prefixTokens;
          const cacheFraud = cacheFraudFor(blacklistKey);
          return {
            ...detail,
            ...(lanePrefix.hardFail
              ? { success: false, streamSuccess: detail.streamSuccess && false }
              : {}),
            ...(noThink ? { noThink } : {}),
            ...(prefixTokens !== undefined ? { prefixTokens } : {}),
            ...(cacheFraud ? { cacheFraud } : {}),
          };
        };
        const probeMedia = async (): Promise<
          Pick<ModelTestDetail, "visionSuccess" | "videoSuccess">
        > => {
          const hint = opts.capabilities?.get(model);
          if (
            !isText ||
            !mediaProbeExclude ||
            matchesAnyPattern(prefix.split(/[:/]/)[0] ?? "", mediaProbeExclude)
          )
            return {};
          for (const kind of ["vision", "video"] as const) {
            if (
              !(kind === "vision" ? hint?.supportsVision : hint?.supportsVideo)
            )
              continue;
            if (isMediaFresh(blacklistKey, kind)) continue;
            const base = getMediaConfig(reqOpts, kind);
            if (!base) continue;
            const cfg = withProbeBody(base);
            const unclear = (r: TestExchange) =>
              isTransientToolFailure(r) ||
              [401, 402, 403].includes(r.status ?? 0) ||
              (r.status === 200 && !base.answered(r.response));
            // Asked twice before a lane counts as blind: a model can misname a color.
            const result = await withRetry(
              () => testRequest(cfg, laneTimeoutMs),
              (r) => r.pass,
              { attempts: 2, shouldRetry: (r) => r.status === 200 },
            );
            const seen = result.pass || (unclear(result) ? undefined : false);
            recordMedia(blacklistKey, kind, seen);
            consola.info(
              `[${prefix}] ${model}: ${t("CORE.TESTER.MEDIA_PROBE", { kind, result: seen === undefined ? "?" : seen ? "ok" : "blind", status: result.status ?? "-" })}`,
            );
          }
          const media = getVerdict(blacklistKey)?.media;
          return {
            ...(media?.vision?.seen !== undefined && {
              visionSuccess: media.vision.seen,
            }),
            ...(media?.video?.seen !== undefined && {
              videoSuccess: media.video.seen,
            }),
          };
        };
        // "Cannot call tools" is asked again once the pass itself runs out.
        const cachedTool =
          cached &&
          cached.toolCallSuccess != null &&
          (cached.toolCallSuccess || isTestPassFresh(cached))
            ? {
                pass: cached.toolCallSuccess,
                parallel: cached.toolParallel ?? null,
              }
            : null;
        if (
          cached &&
          isTestPassFresh(cached) &&
          (!isText || cachedTool) &&
          (!identityChecked || isAuthenticityPassFresh(cached, opts.baseUrl))
        ) {
          const reasoningFailed = failsReasoning(await probeReasoning());
          const media = reasoningFailed ? {} : await probeMedia();
          return withNoThink({
            ...mkDetail(
              model,
              opts.channelType,
              !reasoningFailed,
              cached.streamSuccess ?? null,
              cachedTool?.pass ?? null,
              cachedTool ? cachedTool.parallel : null,
              false,
            ),
            ...media,
          });
        }

        const streamBase = isText ? getStreamRequestConfig(reqOpts) : null;
        const streamConfig = streamBase && withProbeBody(streamBase);
        const toolBase =
          isText && !cachedTool
            ? getToolCallConfig(reqOpts, opts.capabilities?.get(model))
            : null;
        const toolCfg = toolBase && withProbeBody(toolBase);
        const retry = (fn: () => Promise<TestExchange>) =>
          withRetry(fn, (r) => r.pass, {
            shouldRetry: (r) => r.status === 200 || isTransientToolFailure(r),
            ...opts.retryPolicy,
          });
        // A definitive tool fail is paid generation; only transients are worth re-buying.
        const retryTool = (fn: () => Promise<TestExchange>) =>
          withRetry(fn, (r) => r.pass, {
            ...opts.retryPolicy,
            shouldRetry: isTransientToolFailure,
          });
        const [httpResult, streamResult, toolResult] = await Promise.all([
          retry(() =>
            testRequest(
              withProbeBody(HTTP_CONFIG_BY_TYPE[modelType](reqOpts)),
              laneTimeoutMs,
            ),
          ),
          streamConfig
            ? retry(() => testStreamRequest(streamConfig, laneTimeoutMs))
            : null,
          toolCfg
            ? retryTool(() => testToolCallRequest(toolCfg, laneTimeoutMs))
            : null,
        ]);
        // A relay that answers a cheaper model than the one billed for passes
        // every behavioural probe: the reply IS a real Claude, just not the one
        // asked for. Only the echoed model name catches it (one "hyper" model served
        // opus-4-6 for both opus-4-8 and opus-4-7).
        // Both replies count: one relay echoed the requested id on the plain call
        // and the real one (gpt-oss-20b for gpt-5-mini) only on the stream.
        const served =
          [
            servedModel(httpResult),
            servedModel(streamResult),
            servedModel(toolResult),
          ].find((s): s is string => s !== null && !modelsMatch(model, s)) ??
          null;
        const substituted = served !== null;
        if (substituted) {
          consola.warn(
            `[${prefix}] ${model}: ${t("CORE.TESTER.ERR_MODEL_SUBSTITUTED", { got: served })}`,
          );
          setAuthenticityVerdict(blacklistKey, "fail", `substituted:${served}`);
        }

        // A provider notice served as the answer passes every status check.
        const canned = httpResult.pass
          ? cannedReplyMarker(replyTexts(httpResult.response))
          : undefined;
        if (canned) {
          consola.warn(
            `[${prefix}] ${model}: ${t("CORE.TESTER.ERR_CANNED_REPLY", { marker: canned })}`,
          );
          setAuthenticityVerdict(
            blacklistKey,
            "fail",
            `canned reply: "${canned}"`,
          );
        }

        // The thinking floor sits in the ladder, where the maker's observe
        // gate decides whether it judges.
        const rejected = substituted || canned !== undefined;

        const success = httpResult.pass && !rejected;
        const streamSuccess =
          streamResult === null ? null : streamResult.pass && !rejected;
        const toolCallSuccess: boolean | null = cachedTool
          ? cachedTool.pass
          : toolResult === null
            ? null
            : toolResult.pass
              ? true
              : isTransientToolFailure(toolResult)
                ? null
                : false;
        const toolParallel: boolean | null = cachedTool
          ? cachedTool.parallel
          : toolResult?.pass
            ? (toolResult.toolParallel ?? false)
            : null;

        // Probe over the wire the channel is sold on: a7 merchants that only
        // speak OpenAI chat answer /v1/messages with 400/403/404 and could
        // never verify. The tokenizer fingerprint is measured on every probe:
        // the billed input-token delta for a fixed text is deterministic per
        // lane, so a delta that moved since the last probe means the backend
        // changed and the cached authenticity pass is void this run. It names
        // no tier on its own. A cached pass means the generative ladder was
        // already paid for; it is trusted until it expires or the delta moves.
        let authentic = true;
        let unclear = false;
        // No clear answer keeps a lane that proved itself before and leaves a new
        // one for the next run; only evidence against it is a fail.
        const settle = (a: boolean | null) => {
          unclear = a === null;
          authentic = a ?? cached?.authenticity === "pass";
        };
        if (identityChecked && httpResult.pass) {
          const lane = {
            baseUrl: opts.baseUrl,
            apiKey,
            model,
            maker,
            timeoutMs: laneTimeoutMs,
            logKey: blacklistKey,
            wire:
              opts.channelType === CHANNEL_TYPES.ANTHROPIC
                ? ("anthropic" as const)
                : opts.channelType === CHANNEL_TYPES.GEMINI
                  ? ("gemini" as const)
                  : ("openai" as const),
            ...(opts.extraBody || override.body
              ? { extraBody: { ...opts.extraBody, ...override.body } }
              : {}),
            ...(opts.extraHeaders ? { extraHeaders: opts.extraHeaders } : {}),
          };
          const cachedPass = isAuthenticityPassCached(
            blacklistKey,
            opts.baseUrl,
          );
          // The tokenizer fingerprint is Claude's; other makers get the ladder only.
          const first = await runAuthenticity({
            ...lane,
            ladder: !cachedPass && !rejected,
            fingerprint: isAnthropic,
          });
          const fp = first.fingerprint;
          let drift = false;
          if (fp && fp.state === "measured" && fp.delta !== null) {
            const prior = storedTokenizerDelta(cached);
            drift = fingerprintDrifted(prior, fp);
            if (drift)
              consola.warn(
                `[${prefix}] ${model}: ${t("CORE.TESTER.TOKENIZER_DRIFT", { from: prior ?? 0, to: fp.delta })}`,
              );
            recordTokenizerDelta(blacklistKey, fp.delta);
          }
          if (cachedPass && drift && !rejected)
            settle(
              (
                await runAuthenticity({
                  ...lane,
                  ladder: true,
                  fingerprint: false,
                })
              ).authentic,
            );
          else if (!cachedPass || first.authentic === false)
            settle(first.authentic);

          if (
            opts.usageTruth &&
            authentic &&
            !rejected &&
            lane.wire === "openai" &&
            isUsageCheckDue(blacklistKey)
          ) {
            const usage = await probeUsageTruth(lane);
            if (usage.verdict !== "inconclusive")
              recordUsageCheck(blacklistKey);
            if (usage.verdict === "fail") {
              consola.warn(`[${prefix}] ${model}: ${usage.reason}`);
              setAuthenticityVerdict(blacklistKey, "fail", usage.reason);
              authentic = false;
            }
          }
        }

        if (success && authentic && failsReasoning(await probeReasoning()))
          authentic = false;

        const finalSuccess = success && authentic;
        const finalStream =
          streamSuccess === null ? null : streamSuccess && authentic;

        recordTestVerdict({
          key: blacklistKey,
          success: finalSuccess,
          streamSuccess: finalStream,
          toolCallSuccess,
          toolParallel,
          toolFresh: cachedTool === null,
          transientFail: success
            ? unclear
            : isTransientStatus(httpResult.status),
          failStatus: httpResult.status,
        });

        addTestResult({
          provider: prefix,
          model,
          cost: null,
          http: httpResult,
          stream: streamResult,
          toolCall: toolResult,
          authentic: identityChecked ? authentic : null,
        });

        const toLog = (r: TestExchange | null, pass: boolean) =>
          r === null
            ? undefined
            : {
                pass,
                status: r.status,
                latencyMs: r.latencyMs,
                error: r.error,
                body: r.response,
              };
        logTestSummary({
          prefix,
          model,
          modelType,
          http: toLog(httpResult, finalSuccess)!,
          stream: toLog(streamResult, finalStream === true),
          tool: toLog(toolResult, toolCallSuccess === true),
        });

        const media = finalSuccess ? await probeMedia() : {};
        return withNoThink({
          ...mkDetail(
            model,
            opts.channelType,
            finalSuccess,
            finalStream,
            toolCallSuccess,
            toolParallel,
            identityChecked && (success || streamSuccess === true),
            httpResult.status,
            finalSuccess ? undefined : exchangeErrorText(httpResult),
          ),
          ...media,
        });
      }),
    ),
  );

  const reallyPassed = (r: (typeof results)[number]) =>
    r.success || r.streamSuccess === true;
  const acceptsTransient = (model: string) =>
    typeof opts.acceptRateLimited === "function"
      ? opts.acceptRateLimited(model)
      : opts.acceptRateLimited === true;
  // Transient upstream statuses that mean "try again later", not "broken": rate
  // limits (429) + gateway/timeout 5xx + the 405 upstream_error a reverse relay
  // returns when the pool is momentarily drained.
  const TRANSIENT_STATUS = new Set([
    405, 408, 425, 429, 500, 502, 503, 504, 520, 522, 524,
  ]);
  // A throttled lane is never identity-checked, and the gateway's auto-test
  // enables it as soon as the upstream clears: for Claude that let a ChatGPT
  // merchant go live under a fable label (a7 3999). Only a lane that already
  // proved itself may ride a transient status in; a maker under observation
  // has nothing to prove yet.
  const acceptedTransient = (r: (typeof results)[number]) =>
    r.httpStatus != null &&
    TRANSIENT_STATUS.has(r.httpStatus) &&
    !reallyPassed(r) &&
    acceptsTransient(r.model) &&
    ((makerForModel(familyOf(r.model)) !== "anthropic" &&
      !mustAlwaysThink(r.model)) ||
      opts.skipAuthenticity === true ||
      isAuthenticityPassCached(passKey(prefix, r.model), opts.baseUrl));

  return {
    workingModels: results
      .filter((r) => reallyPassed(r) || acceptedTransient(r))
      .map((r) => r.model),
    // Models kept ONLY because of a transient status (throttle / gateway blip,
    // not a real pass). Channels for these are emitted disabled so new-api's
    // auto-test enables them once the upstream clears, instead of serving a
    // guaranteed-failing request.
    rateLimitedModels: results.filter(acceptedTransient).map((r) => r.model),
    details: results,
  };
}

// Authenticity-screen Claude models the pricing gate dropped without testing.
// The kiro detector only runs inside testModels, so a fake-Claude upstream that
// loses the cheapest-bucket vote ships unchecked. Probe identity only (no
// http/stream/tool, no offer) so a kiro group is blacklisted regardless of
// price rank. Returns models that failed the screen.
export async function screenDroppedClaudeAuthenticity(opts: {
  baseUrl: string;
  apiKey: string;
  models: string[];
  channelType: number;
  prefix: string;
  timeoutMs?: number;
}): Promise<string[]> {
  if (opts.channelType !== CHANNEL_TYPES.ANTHROPIC || !opts.apiKey) return [];
  const claude = opts.models.filter((m) => makerForModel(m) === "anthropic");
  if (claude.length === 0) return [];
  const timeoutMs = opts.timeoutMs ?? TIMEOUTS.MODEL_TEST_MS;
  const gate = getConcurrencyGate();
  const failed = await Promise.all(
    claude.map((model) =>
      gate.run(opts.baseUrl, async (): Promise<string | null> => {
        throwIfRunAborted();
        const key = passKey(opts.prefix, model);
        if (passingByKey.has(key)) return null;
        const blacklistKey = `${opts.prefix}|${model}`;
        if (isAuthenticityBlacklisted(blacklistKey)) return model;
        if (isAuthenticityPassCached(blacklistKey, opts.baseUrl)) return null;
        const run = await runAuthenticity({
          baseUrl: opts.baseUrl,
          apiKey: opts.apiKey,
          model,
          maker: "anthropic",
          timeoutMs,
          logKey: blacklistKey,
          wire: "anthropic",
          ladder: true,
          fingerprint: false,
        });
        if (run.authentic !== false) return null;
        const http: TestExchange = {
          pass: false,
          request: { url: "", headers: {}, body: null },
          response: null,
          responseHeaders: {},
          error: t("CORE.TESTER.ERR_AUTHENTICITY_BLACKLISTED"),
        };
        addTestResult({
          provider: opts.prefix,
          model,
          cost: null,
          http,
          stream: null,
          toolCall: null,
          authentic: false,
        });
        return model;
      }),
    ),
  );
  return failed.filter((m): m is string => m !== null);
}

export async function testAndFilterModels(opts: {
  allModels: string[];
  baseUrl: string;
  apiKey: string;
  apiKeyFor?: (model: string) => string | undefined;
  channelType: number;
  providerLabel: string;
  testableModelTypes: Set<ModelType>;
  modelEndpoints?: Map<string, string[]>;
  useResponsesAPI?: boolean;
  timeoutMs?: number;
  retryPolicy?: RetryPolicy<TestExchange>;
  acceptRateLimited?: boolean | ((model: string) => boolean);
  skipAuthenticity?: boolean;
  capabilities?: Map<string, ModelCapabilityHint>;
  /** Merged into every probe body: a marketplace seller pin (`provider`). */
  extraBody?: Record<string, unknown>;
  /** Sent on every probe: a marketplace bid (`x-max-input-price`). */
  extraHeaders?: Record<string, string>;
  /** Probe id to model family, for ids that carry a routing prefix
   *  (`<pool>/claude-opus-5`); the maker is read off the family. */
  familyOf?: (model: string) => string;
  /** Marketplace lanes: once a week bill a long prompt against the lane's own
   *  short prompt count and fail a lane that bills it several times over. */
  usageTruth?: boolean;
}): Promise<{
  workingModels: string[];
  rateLimitedModels: string[];
  testedCount: number;
  details?: ModelTestDetail[];
}> {
  const provider = opts.providerLabel;
  // Dry-run: no upstream requests. Every model is reported working so pricing +
  // diff compute against the full candidate set.
  if (dryRunMode) {
    return {
      workingModels: opts.allModels,
      rateLimitedModels: [],
      testedCount: 0,
      details: undefined,
    };
  }
  const testableModels = opts.allModels.filter((m) => {
    const mt = inferModelType(m, undefined, opts.modelEndpoints);
    if (mt !== "text" && opts.testableModelTypes.has(mt)) return true;
    return isTestableModel(m, undefined, opts.modelEndpoints);
  });
  const nonTestableModels = opts.allModels.filter(
    (m) => !testableModels.includes(m),
  );

  let testedWorkingModels: string[] = [];
  let rateLimitedModels: string[] = [];
  let details: ModelTestDetail[] | undefined;

  if (opts.testableModelTypes.size === 0) {
    testedWorkingModels = testableModels;
    consola.info(
      t("CORE.TESTER.MODELS_TESTING_SKIPPED", {
        provider,
        count: testableModels.length,
      }),
    );
  } else if ((opts.apiKey || opts.apiKeyFor) && testableModels.length > 0) {
    const testResult = await testModels({
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
      apiKeyFor: opts.apiKeyFor,
      models: testableModels,
      channelType: opts.channelType,
      useResponsesAPI: opts.useResponsesAPI,
      timeoutMs: opts.timeoutMs,
      modelEndpoints: opts.modelEndpoints,
      logPrefix: provider,
      retryPolicy: opts.retryPolicy,
      acceptRateLimited: opts.acceptRateLimited,
      capabilities: opts.capabilities,
      skipAuthenticity: opts.skipAuthenticity,
      extraBody: opts.extraBody,
      extraHeaders: opts.extraHeaders,
      familyOf: opts.familyOf,
      usageTruth: opts.usageTruth,
    });
    testedWorkingModels = testResult.workingModels;
    rateLimitedModels = testResult.rateLimitedModels;
    details = testResult.details;

    const failed = testResult.details.filter(
      (d) =>
        !d.success || d.streamSuccess === false || d.toolCallSuccess === false,
    );
    if (failed.length > 0) {
      const g = (v: boolean | null) =>
        v === false ? "x" : v === null ? "." : "v";
      const labeled = failed
        .map(
          (d) =>
            `${d.model} ${d.success ? "v" : "x"}H ${g(d.streamSuccess)}S ${g(d.toolCallSuccess)}T`,
        )
        .join(", ");
      consola.info(
        t("CORE.TESTER.PROVIDER_FAILED", { provider, models: labeled }),
      );
    }
  }

  return {
    workingModels: [...testedWorkingModels, ...nonTestableModels],
    rateLimitedModels,
    testedCount: testableModels.length,
    details,
  };
}
