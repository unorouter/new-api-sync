import { matchesAnyPattern } from "@core/catalog/constants/patterns";
import type { Channel, MergedGroup, MergedModel } from "@core/types";
import { t } from "@server/i18n";
import type { BaselineInputs, PricedPlan, PricedTier } from "./types";

interface EmitArgs {
  plan: PricedPlan;
  baseline: BaselineInputs;
  noAutoBan?: string[];
  /** Real replies per lane, keyed by `laneBaseName` of the live channel. */
  reasoningTraffic?: ReadonlyMap<string, ReasoningTraffic>;
}

export interface ReasoningTraffic {
  replies: number;
  thinking: number;
}

interface EmitResult {
  channels: Channel[];
  mergedGroups: MergedGroup[];
  mergedModels: Map<string, MergedModel>;
}

export const NOTHINK_SUFFIX = "-nothink";
export const PREFIX_SUFFIX = "-prefix";
export const MIN_REASONING_REPLIES = 30;

/** The lane's name without its nothink and prefix suffixes. */
export function laneBaseName(name: string): string {
  let base = name;
  if (base.endsWith(PREFIX_SUFFIX)) base = base.slice(0, -PREFIX_SUFFIX.length);
  if (base.endsWith(NOTHINK_SUFFIX))
    base = base.slice(0, -NOTHINK_SUFFIX.length);
  return base;
}

// Enough real replies outweigh the probe both ways: a lane that thinks only when
// asked for an effort never thinks for callers who do not ask.
function servesNoThink(
  tier: PricedTier,
  traffic?: ReadonlyMap<string, ReasoningTraffic>,
): boolean {
  const seen = traffic?.get(laneBaseName(tier.channelName));
  if (seen && seen.replies >= MIN_REASONING_REPLIES) return seen.thinking === 0;
  if (tier.noThink) return true;
  return !!tier.testDetails?.length && tier.testDetails.every((d) => d.noThink);
}

/** Smallest measured prefix over the lane's models, when every model has one. */
export function lanePrefixTokens(tier: PricedTier): number | undefined {
  const details = tier.testDetails ?? [];
  const measured = details.flatMap((d) =>
    d.prefixTokens === undefined ? [] : [d.prefixTokens],
  );
  if (measured.length === 0 || measured.length < details.length)
    return undefined;
  return Math.min(...measured);
}

/** Channel name to the cache fraud reason of any of its models, plus the clean ones. */
export function cacheFraudJudgements(tiers: readonly PricedTier[]): {
  fraud: Map<string, string>;
  clean: Set<string>;
} {
  const fraud = new Map<string, string>();
  const clean = new Set<string>();
  for (const tier of tiers) {
    if (!tier.testDetails?.length) continue;
    const reason = tier.testDetails.find((d) => d.cacheFraud)?.cacheFraud;
    if (reason) fraud.set(tier.channelName, reason);
    else clean.add(tier.channelName);
  }
  return { fraud, clean };
}

export function emitChannels(args: EmitArgs): EmitResult {
  const liveTiers = args.plan.tiers.filter((tier) => tier.models.length > 0);
  for (const tier of liveTiers) {
    if (
      servesNoThink(tier, args.reasoningTraffic) &&
      !tier.channelName.endsWith(NOTHINK_SUFFIX)
    )
      tier.channelName += NOTHINK_SUFFIX;
    if (
      lanePrefixTokens(tier) !== undefined &&
      !tier.channelName.endsWith(PREFIX_SUFFIX)
    )
      tier.channelName += PREFIX_SUFFIX;
  }

  const seen = new Map<string, { source: "baseline" | "plan"; tag?: string }>();
  for (const ch of args.baseline.channels)
    seen.set(ch.name, { source: "baseline", tag: ch.tag });
  for (const tier of liveTiers) {
    const existing = seen.get(tier.channelName);
    if (existing) {
      throw new Error(
        t("ERROR.PRICING_CHANNEL_COLLISION", {
          name: tier.channelName,
          first:
            existing.source === "baseline"
              ? "baseline " + (existing.tag ?? "?")
              : "plan " + (existing.tag ?? "?"),
          second: tier.providerTag,
        }),
      );
    }
    seen.set(tier.channelName, { source: "plan", tag: tier.providerTag });
  }

  const channels: Channel[] = [];
  const mergedGroups: MergedGroup[] = [];
  const noAutoBan = args.noAutoBan ?? [];

  for (const tier of liveTiers) {
    mergedGroups.push({
      name: tier.channelName,
      ratio: tier.groupRatio,
      description: tier.groupDescription,
      provider: tier.providerTag,
    });

    channels.push({
      name: tier.channelName,
      type: tier.channelType,
      key: tier.apiKey,
      base_url: tier.baseUrl,
      models: tier.models.join(","),
      group: tier.channelName,
      priority: 0,
      weight: 1,
      status: tier.disabled ? 3 : 1,
      tag: tier.providerTag,
      remark: tier.channelRemark,
      model_mapping:
        tier.modelMapping && Object.keys(tier.modelMapping).length > 0
          ? JSON.stringify(tier.modelMapping)
          : undefined,
      setting: buildSettingJson(tier),
      param_override: tier.paramOverride,
      header_override: tier.headerOverride,
      ...(tier.models.some((m) => matchesAnyPattern(m, noAutoBan))
        ? { auto_ban: 0 }
        : {}),
    });
  }

  return { channels, mergedGroups, mergedModels: args.plan.modelRatios };
}

function buildSettingJson(tier: PricedTier): string | undefined {
  const setting: Record<string, unknown> = {};

  if (tier.testDetails && tier.testDetails.length > 0) {
    const summarize = (
      pick: (
        d: NonNullable<PricedTier["testDetails"]>[number],
      ) => boolean | null | undefined,
    ): boolean | undefined => {
      const results = tier
        .testDetails!.map(pick)
        .filter((v): v is boolean => v !== null && v !== undefined);
      return results.length > 0 ? results.every(Boolean) : undefined;
    };

    // Skipped probes stay absent (new-api: missing = unknown = routable); `?? false` banned every
    // reasoning model (tool probe skipped) from tools requests via the channel_cache capability gate.
    const capabilities: Record<string, boolean> = {};
    const toolCalling = summarize((d) => d.toolCallSuccess);
    if (toolCalling !== undefined) capabilities.tool_calling = toolCalling;
    const streaming = summarize((d) => d.streamSuccess);
    if (streaming !== undefined) capabilities.streaming = streaming;
    const http = summarize((d) => d.success);
    if (http !== undefined) capabilities.http = http;
    const vision = summarize((d) => d.visionSuccess);
    if (vision !== undefined) capabilities.vision = vision;
    const video = summarize((d) => d.videoSuccess);
    if (video !== undefined) capabilities.video = video;
    if (Object.keys(capabilities).length > 0)
      setting.capabilities = capabilities;
  }

  const prefixTokens = lanePrefixTokens(tier);
  if (prefixTokens !== undefined) setting.prefix_tokens = prefixTokens;
  if (tier.passThroughBody) setting.pass_through_body_enabled = true;
  if (tier.forceUpstreamStream) setting.force_upstream_stream = true;
  if (tier.channelLimits?.maxConcurrency)
    setting.max_concurrency = tier.channelLimits.maxConcurrency;
  if (tier.channelLimits?.maxRps) setting.max_rps = tier.channelLimits.maxRps;
  if (tier.upstreamCostMarkup)
    setting.upstream_cost_markup = tier.upstreamCostMarkup;

  if (tier.autoTestIntervalMinutes)
    setting.auto_test_interval_minutes = tier.autoTestIntervalMinutes;
  if (tier.autoTestIntervalMaxMinutes)
    setting.auto_test_interval_max_minutes = tier.autoTestIntervalMaxMinutes;

  if (tier.systemPrompt) {
    setting.system_prompt = tier.systemPrompt;
    if (tier.systemPromptOverride) setting.system_prompt_override = true;
  }

  return Object.keys(setting).length > 0 ? JSON.stringify(setting) : undefined;
}
