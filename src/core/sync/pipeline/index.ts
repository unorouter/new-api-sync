import { setGeminiSourceProbe } from "@core/testing/gemini-source-probe";
import { ownedChannels } from "@core/sync/ownership";
import {
  buildReverseMapping,
  isRoutingOnlyAlias,
  parseModelList,
} from "@core/catalog/constants/patterns";
import {
  fetchBasellmEntries,
  fetchOpenRouterDescriptions,
} from "@core/catalog/metadata";
import {
  getMetadataFromEnabledModels,
  getPricingGridFromEnabledModels,
  type RuntimeConfig,
} from "@core/config";
import { dataPolicyByTag, settingWithDataPolicy } from "@core/data-policy";
import { computePricedPlan } from "@core/pricing/compute";
import {
  cacheFraudJudgements,
  emitChannels,
  MIN_REASONING_REPLIES,
  type ReasoningTraffic,
} from "@core/pricing/emit";
import {
  setCacheFraudJudgements,
  setCacheFraudPolicy,
} from "@core/testing/cache-fraud";
import type { LaneMargin } from "@core/pricing/index";
import { fetchAllPricingSources } from "@core/pricing/resolver";
import { ConcurrencyGate, setConcurrencyGate } from "@core/infra/concurrency";
import {
  setAuthenticityObserveOnly,
  setSelfReferenceAllowed,
} from "@core/testing/authenticity";
import {
  setProbeOverrides,
  setProviderNothink,
  setMediaProbe,
  setReasoningRequired,
} from "@core/testing/runner";
import { setAnthropicReplyDenylist } from "@core/testing/request-configs";
import { setAnswerFingerprintOptions } from "@core/testing/answer-fingerprints";
import { setAuthenticityPassLifetimes } from "@core/testing/verdict-cache";
import { setPrefixPolicy } from "@core/testing/prefix-clusters";
import type {
  DesiredState,
  ManagedOptionMaps,
  ProviderReport,
  TargetSnapshot,
} from "@core/types";
import type {
  AIHordeProviderConfig,
  RunwareProviderConfig,
  ComfyUiProviderConfig,
} from "@core/validations/config";
import { buildAIHordeChannels } from "@core/vendors/aihorde-image/provider";
import { buildRunwareChannels } from "@core/vendors/runware-image/provider";
import { buildTypeSafeChannels } from "@core/vendors/typesafe/provider";
import { buildComfyUiChannels } from "@core/vendors/comfyui/provider";
import { realizedMarketplaceRatios } from "@core/pricing/realized-marketplace";
import { reasoningTraffic } from "@core/testing/reasoning-traffic";
import { t } from "@server/i18n";
import { consola } from "consola";
import { buildBaseline } from "./baseline";
import { resolveCanonicalRetail } from "./canonical";
import {
  buildDesiredModels,
  collectMediaEvidence,
  collectResponsesApiModels,
  type ToolEvidence,
} from "./desired-models";
import { parseJsonObject } from "@core/sync/option-store";
import { setDryRunMode } from "@core/testing/runner";
import { buildOptionMaps, buildSurvivingGroups } from "./option-maps";
import { runAllProviders } from "./providers";
import { timingMark } from "@core/infra/timing";

interface SnapshotPricing {
  modelRatio: Record<string, number>;
  modelPrice: Record<string, number>;
  completionRatio: Record<string, number>;
  modelQuotaType: Record<string, number>;
  billingExpr: Record<string, string>;
  billingMode: Record<string, string>;
}

function parseSnapshotPricing(snapshot?: TargetSnapshot): SnapshotPricing {
  const pick = <T>(
    key: string,
    is: (v: unknown) => v is T,
  ): Record<string, T> => {
    const out: Record<string, T> = {};
    for (const [k, v] of Object.entries(
      parseJsonObject(snapshot?.options[key]),
    ))
      if (is(v)) out[k] = v;
    return out;
  };
  const isNumber = (v: unknown): v is number => typeof v === "number";
  const isString = (v: unknown): v is string => typeof v === "string";
  return {
    modelRatio: pick("ModelRatio", isNumber),
    modelPrice: pick("ModelPrice", isNumber),
    completionRatio: pick("CompletionRatio", isNumber),
    modelQuotaType: pick("ModelQuotaType", isNumber),
    billingExpr: pick("billing_setting.billing_expr", isString),
    billingMode: pick("billing_setting.billing_mode", isString),
  };
}

// Restore a paid price the target already holds for an unpriced published model.
// Returns true if anything was restored, so the caller skips the free default.
// Only a PAID existing entry (ratio > 0, price > 0, or a tiered expr) restores;
// a stored ratio of 0 is a genuinely-free model and falls through to the default.
function restoreSnapshotPrice(
  modelName: string,
  optionMaps: Pick<
    ManagedOptionMaps,
    | "modelRatio"
    | "modelPrice"
    | "completionRatio"
    | "modelQuotaType"
    | "billingExpr"
    | "billingMode"
  >,
  snap: SnapshotPricing,
): boolean {
  const expr = snap.billingExpr[modelName];
  if (expr !== undefined && expr.trim() !== "") {
    optionMaps.billingExpr[modelName] = expr;
    if (snap.billingMode[modelName] !== undefined)
      optionMaps.billingMode[modelName] = snap.billingMode[modelName]!;
    if (snap.completionRatio[modelName] !== undefined)
      optionMaps.completionRatio[modelName] = snap.completionRatio[modelName]!;
    return true;
  }
  const price = snap.modelPrice[modelName];
  if (price !== undefined && price > 0) {
    optionMaps.modelPrice[modelName] = price;
    if (snap.modelQuotaType[modelName] !== undefined)
      optionMaps.modelQuotaType[modelName] = snap.modelQuotaType[modelName]!;
    return true;
  }
  const ratio = snap.modelRatio[modelName];
  if (ratio !== undefined && ratio > 0) {
    optionMaps.modelRatio[modelName] = ratio;
    optionMaps.completionRatio[modelName] =
      snap.completionRatio[modelName] ?? 1;
    return true;
  }
  return false;
}

// Only a provider that actually reported its catalog may have channels deleted.
// A failed discovery yields zero offers, which the diff cannot tell apart from
// "serves nothing", so a transient stall would delete every lane the provider
// owns: a 10s logfare response against a 15s timeout wiped all 15 of its
// channels, 5 of them healthy and serving.
function buildManagedProviders(
  config: RuntimeConfig,
  reports: ProviderReport[],
  targetSnapshot?: TargetSnapshot,
): Set<string> {
  const failed = new Set(
    reports.filter((r) => !r.success || r.deletesWithheld).map((r) => r.name),
  );
  const managed = new Set(
    config.providers.map((p) => p.name).filter((n) => !failed.has(n)),
  );
  // A tag left by a provider since removed from the config is ours on the fork,
  // so a full run retires its lanes. On stock an admin tags their own channels.
  if (targetSnapshot && !targetSnapshot.vanilla && !config.onlyProviders) {
    for (const channel of targetSnapshot.channels) {
      if (channel.tag && !failed.has(channel.tag)) managed.add(channel.tag);
    }
  }
  return managed;
}

export async function runProviderPipeline(
  config: RuntimeConfig,
  targetSnapshot?: TargetSnapshot,
  opts?: { dryRun?: boolean },
): Promise<{ desired: DesiredState; providerReports: ProviderReport[] }> {
  setDryRunMode(opts?.dryRun ?? false);
  try {
    return await buildDesiredState(config, targetSnapshot, opts);
  } finally {
    setDryRunMode(false);
  }
}

async function buildDesiredState(
  config: RuntimeConfig,
  targetSnapshot?: TargetSnapshot,
  opts?: { dryRun?: boolean },
): Promise<{ desired: DesiredState; providerReports: ProviderReport[] }> {
  const overrides = new Map<string, number>();
  const rpmOverrides = new Map<string, number>();
  const autoTestIntervalByProvider = new Map<string, number>();
  const autoTestIntervalMaxByProvider = new Map<string, number>();
  const headerOverrideByProvider = new Map<string, string>();
  const forceUpstreamStreamByProvider = new Map<
    string,
    boolean | Record<string, boolean>
  >();
  const channelLimitsByProvider = new Map<
    string,
    { maxConcurrency?: number; maxRps?: number }
  >();
  const upstreamCostMarkupByProvider = new Map<
    string,
    number | Record<string, number>
  >();
  const marginByProvider = new Map<string, LaneMargin>();
  const marginExemptProviders = new Set<string>();
  for (const p of config.providers) {
    if (p.marginExempt) marginExemptProviders.add(p.name);
    if ("baseUrl" in p && p.baseUrl && p.perUpstreamConcurrency)
      overrides.set(p.baseUrl, p.perUpstreamConcurrency);
    if ("baseUrl" in p && p.baseUrl && p.perUpstreamRpm)
      rpmOverrides.set(p.baseUrl, p.perUpstreamRpm);
    if ("autoTestIntervalMinutes" in p && p.autoTestIntervalMinutes)
      autoTestIntervalByProvider.set(p.name, p.autoTestIntervalMinutes);
    if ("autoTestIntervalMaxMinutes" in p && p.autoTestIntervalMaxMinutes)
      autoTestIntervalMaxByProvider.set(p.name, p.autoTestIntervalMaxMinutes);
    if (
      "headerOverride" in p &&
      p.headerOverride &&
      Object.keys(p.headerOverride).length > 0
    )
      headerOverrideByProvider.set(p.name, JSON.stringify(p.headerOverride));
    if ("forceUpstreamStream" in p && p.forceUpstreamStream !== undefined)
      forceUpstreamStreamByProvider.set(p.name, p.forceUpstreamStream);
    if ("channelLimits" in p && p.channelLimits)
      channelLimitsByProvider.set(p.name, p.channelLimits);
    if ("upstreamCostMarkup" in p && p.upstreamCostMarkup !== undefined)
      upstreamCostMarkupByProvider.set(p.name, p.upstreamCostMarkup);
    if ("costFactor" in p || "minMargin" in p)
      marginByProvider.set(p.name, {
        costFactor: p.costFactor,
        minMargin: p.minMargin,
        aboveList: p.marginAboveList,
      });
  }
  setConcurrencyGate(
    new ConcurrencyGate({
      globalLimit: config.globalConcurrency,
      perUpstreamLimit: config.perUpstreamConcurrency,
      overrides,
      rpmOverrides,
    }),
  );
  setAuthenticityPassLifetimes(config.providers);
  setAuthenticityObserveOnly(
    config.authenticity?.observeOnly,
    config.authenticity?.foreignNeedsBothProbes,
  );
  setGeminiSourceProbe(config.authenticity?.geminiSourceProbe);
  setSelfReferenceAllowed(
    Object.fromEntries(
      config.providers.flatMap((p) =>
        p.selfReferenceAllowed ? [[p.name, p.selfReferenceAllowed]] : [],
      ),
    ),
  );
  setProviderNothink(
    Object.fromEntries(
      config.providers.flatMap((p) =>
        p.nothinkModels ? [[p.name, p.nothinkModels]] : [],
      ),
    ),
  );
  setReasoningRequired(
    config.authenticity?.requireReasoning,
    config.authenticity?.reasoningWhitelist,
    config.authenticity?.nothinkModels,
  );
  setMediaProbe(config.mediaProbe);
  setProbeOverrides(config.probeOverrides);
  setAnthropicReplyDenylist(config.authenticity?.anthropicReplyDenylist);
  setAnswerFingerprintOptions(config.authenticity?.answerFingerprint);
  setPrefixPolicy(config.authenticity?.prefix);
  setCacheFraudPolicy(config.authenticity?.cacheFraud);

  const managedProviders = new Set(config.providers.map((p) => p.name));
  const baseline = await buildBaseline({
    config,
    targetSnapshot,
    managedProviders,
  });

  const [basellmEntries, openRouterDescriptions] = await Promise.all([
    fetchBasellmEntries(),
    fetchOpenRouterDescriptions(),
  ]);
  const pricingSources = await fetchAllPricingSources(basellmEntries, config);
  timingMark("pricing-sources");
  const reverseMapping = buildReverseMapping(config.modelMapping);

  const {
    reports: providerReports,
    offers: allOffers,
    extraGroups,
    originalEndpointsByName,
    normalizedEndpointsByName,
    aggregatedEndpointPaths,
  } = await runAllProviders(config, {
    pricingSources,
    reverseMapping,
    dryRun: opts?.dryRun,
    liveChannels: targetSnapshot?.channels,
  });

  const canonical = resolveCanonicalRetail({
    allOffers,
    baseline,
    pricingSources,
    reverseMapping,
  });

  const plan = computePricedPlan({
    offers: allOffers,
    baseline,
    canonical,
    pricingSources,
    reverseMapping,
    modelMapping: config.modelMapping,
    modelAlias: config.modelAlias,
    maxDiscount: config.maxDiscount,
    systemPrompt: config.systemPrompt,
    channelParamOverride: config.channelParamOverride,
    autoTestIntervalByProvider,
    forceUpstreamStreamByProvider,
    channelLimitsByProvider,
    upstreamCostMarkupByProvider,
    marginByProvider,
    marginExemptProviders,
    costlierSideKinds: new Set(config.pricing?.costlierSideTypes ?? []),
    context1mAlias: config.context1mAlias,
    requireCostFactor: config.requireCostFactor,
    autoTestIntervalMaxByProvider,
    headerOverrideByProvider,
  });

  for (const drop of plan.drops)
    consola.info(
      t("CORE.PRICING.DROP", {
        model: drop.model,
        channel: drop.channel,
        reason: drop.reason,
        detail: drop.detail ? ` ${drop.detail}` : "",
      }),
    );

  let traffic = new Map<string, ReasoningTraffic>();
  if (targetSnapshot)
    try {
      traffic = await reasoningTraffic(config, targetSnapshot.channels);
      for (const [lane, seen] of traffic)
        if (seen.replies >= MIN_REASONING_REPLIES && seen.thinking === 0)
          consola.info(
            t("CORE.NOTHINK.FROM_TRAFFIC", { lane, replies: seen.replies }),
          );
    } catch (err) {
      consola.warn(
        t("CORE.NOTHINK.TRAFFIC_SKIPPED", {
          reason: err instanceof Error ? err.message : String(err),
        }),
      );
    }

  const { mergedGroups, mergedModels, channels } = emitChannels({
    plan,
    baseline,
    noAutoBan: config.noAutoBan,
    reasoningTraffic: traffic,
  });
  // Names are final only after emit adds the -nothink and -prefix suffixes.
  const judged = cacheFraudJudgements(plan.tiers);
  setCacheFraudJudgements(judged.fraud, judged.clean);
  // A live lane the run did not re-select keeps serving at its old ratio, and
  // cheapest-first routing would prefer it over the repriced ones.
  const emittedGroups = new Set(mergedGroups.map((g) => g.name));
  for (const g of extraGroups)
    if (!emittedGroups.has(g.name)) mergedGroups.push(g);

  for (const provider of config.providers) {
    if (provider.type !== "comfyui") continue;
    const result = buildComfyUiChannels(provider);
    providerReports.push(result.report);
    if (!result.report.success) {
      consola.warn(
        `comfyui provider ${provider.name} failed: ${result.report.error ?? ""}`,
      );
      continue;
    }
    channels.push(...result.channels);
    for (const channel of result.channels)
      mergedGroups.push({
        name: channel.group,
        ratio: 1,
        description: `ComfyUI via ${provider.name}`,
        provider: channel.tag ?? provider.name,
      });
  }

  for (const provider of config.providers) {
    if (provider.type !== "aihorde") continue;
    const result = buildAIHordeChannels(provider);
    providerReports.push(result.report);
    if (!result.report.success) {
      consola.warn(
        `aihorde provider ${provider.name} failed: ${result.report.error ?? ""}`,
      );
      continue;
    }
    channels.push(...result.channels);
    for (const channel of result.channels)
      mergedGroups.push({
        name: channel.group,
        ratio: 1,
        description: `AI Horde via ${provider.name}`,
        provider: channel.tag ?? provider.name,
      });
  }

  for (const provider of config.providers) {
    if (provider.type !== "runware") continue;
    const result = buildRunwareChannels(provider);
    providerReports.push(result.report);
    if (!result.report.success) {
      consola.warn(
        `runware provider ${provider.name} failed: ${result.report.error ?? ""}`,
      );
      continue;
    }
    channels.push(...result.channels);
    for (const channel of result.channels)
      mergedGroups.push({
        name: channel.group,
        ratio: 1,
        description: `Runware via ${provider.name}`,
        provider: channel.tag ?? provider.name,
      });
  }

  for (const provider of config.providers) {
    if (provider.type !== "typesafe") continue;
    const result = await buildTypeSafeChannels(
      provider,
      config,
      opts?.dryRun ?? false,
    );
    providerReports.push(result.report);
    if (!result.report.success) {
      consola.warn(
        `typesafe provider ${provider.name} failed: ${result.report.error ?? ""}`,
      );
      continue;
    }
    channels.push(...result.channels);
    for (const channel of result.channels)
      mergedGroups.push({
        name: channel.group,
        ratio: 1,
        description: `TypeSafe decisions via ${provider.name}`,
        provider: channel.tag ?? provider.name,
      });
  }

  const dataPolicies = dataPolicyByTag(config.providers);
  for (const channel of channels) {
    const policy = channel.tag ? dataPolicies.get(channel.tag) : undefined;
    if (policy)
      channel.setting = settingWithDataPolicy(channel.setting, policy);
  }

  const allPricingGrids: Record<string, Record<string, string | number>[]> = {};
  const allMetadata: Record<string, Record<string, unknown>> = {};
  // Provider-decoded resolution grids (ephone image models priced per resolution). Keyed by the
  // PUBLISHED name (m.exposed) which applyGridVariantSplit renamed to `{name}:grid`, so the grid
  // attaches to the `:grid` variant and the bare name keeps its per-token/per-call billing.
  // Seeded first so config `modelPricingGrid` overrides win on key collision.
  for (const offer of allOffers)
    for (const m of offer.models)
      if (m.gridRows?.length) allPricingGrids[m.exposed] = m.gridRows;
  // Provider-supplied per-model metadata (e.g. Groq upstream max_completion_tokens).
  // Seeded first so config enabledModels overrides win on key collision.
  for (const offer of allOffers)
    for (const m of offer.models)
      if (m.metadata)
        allMetadata[m.upstream] = { ...allMetadata[m.upstream], ...m.metadata };
  // No pricing source knows a decisions model, so its context and release date
  // come from the block itself; without them the catalog sorts it last.
  for (const provider of config.providers) {
    if (provider.type !== "typesafe") continue;
    for (const [modelName, m] of Object.entries(provider.models)) {
      allMetadata[modelName] = {
        ...allMetadata[modelName],
        ...(m.contextWindow
          ? { contextWindow: m.contextWindow, maxInputTokens: m.contextWindow }
          : {}),
        ...(m.releaseDate
          ? { releaseDate: m.releaseDate, releaseTs: Date.parse(m.releaseDate) }
          : {}),
      };
    }
  }
  for (const provider of config.providers) {
    Object.assign(
      allPricingGrids,
      getPricingGridFromEnabledModels(provider.enabledModels),
    );
    Object.assign(
      allMetadata,
      getMetadataFromEnabledModels(provider.enabledModels),
    );
  }

  const optionMaps = buildOptionMaps(
    mergedGroups,
    mergedModels,
    config.modelMapping,
    allPricingGrids,
    config.rateLimit,
    targetSnapshot
      ? buildSurvivingGroups(
          targetSnapshot.vanilla
            ? ownedChannels(targetSnapshot.channels, config)
            : targetSnapshot.channels,
          targetSnapshot.options,
        )
      : undefined,
  );

  // Marketplace lanes priced on what the market really billed them, so a full run
  // does not reset the metadata tick's runtime price back to the order book guess.
  if (targetSnapshot) {
    try {
      const realized = await realizedMarketplaceRatios(
        config,
        targetSnapshot.channels,
      );
      for (const [group, r] of realized)
        if (group in optionMaps.groupRatio)
          optionMaps.groupRatio[group] = r.ratio;
    } catch (err) {
      consola.warn(
        t("CORE.REALIZED.SKIPPED", {
          reason: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  for (const provider of config.providers) {
    if (provider.type !== "comfyui") continue;
    const cfg = provider;
    for (const [modelName, tpl] of Object.entries(cfg.templates)) {
      const mapped = config.modelMapping?.[modelName] ?? modelName;
      optionMaps.modelPrice[mapped] = Math.round(tpl.price * 10000) / 10000;
      optionMaps.modelQuotaType[mapped] = 1;
    }
  }

  for (const provider of config.providers) {
    if (provider.type !== "aihorde") continue;
    const cfg = provider;
    for (const [modelName, m] of Object.entries(cfg.models)) {
      const mapped = config.modelMapping?.[modelName] ?? modelName;
      optionMaps.modelPrice[mapped] = Math.round(m.price * 10000) / 10000;
      optionMaps.modelQuotaType[mapped] = 1;
    }
  }

  for (const provider of config.providers) {
    if (provider.type !== "runware") continue;
    const cfg = provider;
    for (const [modelName, m] of Object.entries(cfg.models)) {
      const mapped = config.modelMapping?.[modelName] ?? modelName;
      optionMaps.modelPrice[mapped] = Math.round(m.price * 10000) / 10000;
      optionMaps.modelQuotaType[mapped] = 1;
    }
  }

  // Per-token sell price: new-api's ModelRatio is USD per million input tokens over 2,
  // CompletionRatio the output to input price ratio (0 when output is free).
  for (const provider of config.providers) {
    if (provider.type !== "typesafe") continue;
    const cfg = provider;
    for (const [modelName, m] of Object.entries(cfg.models)) {
      const mapped = config.modelMapping?.[modelName] ?? modelName;
      optionMaps.modelRatio[mapped] = m.inputPricePerM / 2;
      optionMaps.completionRatio[mapped] =
        m.inputPricePerM > 0 ? m.outputPricePerM / m.inputPricePerM : 0;
    }
  }

  // Safety net: every model a channel publishes MUST carry a price, or new-api
  // 400s it ("not priced by administrator"). A model can reach a channel yet
  // miss the option maps (out-of-scope partial sync, half-applied modelMapping
  // collapse, a dropped pipeline stage). Key by the EXACT published name
  // (channel.models is already the post-mapping exposed name); new-api looks up
  // the price by the published name, so the price must live under that same key.
  //
  // An unpriced published name that is a modelMapping ALIAS (exposed -> upstream)
  // inherits its upstream target's price: the alias and target are the same model
  // (e.g. minimax-m2.5-highspeed -> minimax-m2.5), so shipping the alias free
  // while the target is paid leaks the model. Only a name with no priced target
  // falls back to free (ratio 0) -- the genuinely-free-gateway default.
  const snapshotPricing = parseSnapshotPricing(targetSnapshot);
  const restoredFromSnapshot: string[] = [];
  const defaultedFree: string[] = [];
  for (const channel of channels) {
    for (const modelName of parseModelList(channel.models)) {
      if (isRoutingOnlyAlias(modelName)) continue;
      if (
        optionMaps.modelRatio[modelName] !== undefined ||
        optionMaps.modelPrice[modelName] !== undefined ||
        optionMaps.billingExpr[modelName] !== undefined ||
        optionMaps.modelQuotaType[modelName] !== undefined
      )
        continue;
      const target = config.modelMapping?.[modelName];
      if (
        target &&
        target !== modelName &&
        (optionMaps.modelRatio[target] !== undefined ||
          optionMaps.modelPrice[target] !== undefined ||
          optionMaps.billingExpr[target] !== undefined ||
          optionMaps.modelQuotaType[target] !== undefined)
      ) {
        if (optionMaps.modelRatio[target] !== undefined)
          optionMaps.modelRatio[modelName] = optionMaps.modelRatio[target];
        if (optionMaps.modelPrice[target] !== undefined)
          optionMaps.modelPrice[modelName] = optionMaps.modelPrice[target];
        if (optionMaps.billingExpr[target] !== undefined)
          optionMaps.billingExpr[modelName] = optionMaps.billingExpr[target];
        if (optionMaps.modelQuotaType[target] !== undefined)
          optionMaps.modelQuotaType[modelName] =
            optionMaps.modelQuotaType[target];
        optionMaps.completionRatio[modelName] =
          optionMaps.completionRatio[target] ?? 1;
        continue;
      }
      // A model that already carries a PAID price in the target keeps it. A
      // pricing-less publisher (e.g. a private declarative channel serving a
      // paid model name) recomputes nothing this run; defaulting it to ratio 0
      // would clobber the live paid ratio with $0 (the gemini-3.1-pro-preview
      // partial-sync regression). Free defaults stay reserved for names with no
      // existing paid price anywhere.
      if (restoreSnapshotPrice(modelName, optionMaps, snapshotPricing)) {
        restoredFromSnapshot.push(modelName);
        continue;
      }
      optionMaps.modelRatio[modelName] = 0;
      optionMaps.completionRatio[modelName] = 1;
      defaultedFree.push(modelName);
    }
  }
  // Make the safety-net visible: "restored" means a published model carried no
  // price this run but kept its live PAID ratio (e.g. a private channel serving
  // a paid model). "defaulted free" means it shipped at ratio 0. Either line on a
  // model you expect to be paid is the gemini-3.1-pro-preview $0 regression.
  if (restoredFromSnapshot.length > 0)
    consola.info(
      `[safety-net] kept live paid price for ${restoredFromSnapshot.length} unpriced published model(s): ${restoredFromSnapshot.sort().join(", ")}`,
    );
  if (defaultedFree.length > 0)
    consola.warn(
      `[safety-net] defaulted ${defaultedFree.length} unpriced published model(s) to FREE (ratio 0): ${defaultedFree.sort().join(", ")}`,
    );

  // Per published name across every serving channel: any verified-true wins;
  // definitive-false only when no channel passed; transients (null) carry no vote.
  const toolEvidence = new Map<string, ToolEvidence>();
  for (const tier of plan.tiers) {
    for (const d of tier.testDetails ?? []) {
      if (d.toolCallSuccess === null) continue;
      for (const name of tier.models) {
        if (isRoutingOnlyAlias(name)) continue;
        const cur = toolEvidence.get(name) ?? {
          supportsTools: false,
          supportsParallelTools: false,
        };
        if (d.toolCallSuccess) cur.supportsTools = true;
        if (d.toolParallel) cur.supportsParallelTools = true;
        toolEvidence.set(name, cur);
      }
    }
  }

  const mediaEvidence = collectMediaEvidence(
    targetSnapshot?.channels ?? [],
    channels,
  );

  const snapshotMetadata = new Map<string, Record<string, unknown>>();
  for (const m of targetSnapshot?.models ?? []) {
    const prior = parseJsonObject(m.metadata);
    if (Object.keys(prior).length > 0)
      snapshotMetadata.set(m.model_name, prior);
  }

  const models = buildDesiredModels({
    channels,
    originalEndpointsByName,
    normalizedEndpointsByName,
    endpointPaths: aggregatedEndpointPaths,
    reverseMapping,
    basellmEntries,
    openRouterDescriptions,
    modelMapping: config.modelMapping,
    metadataByUpstream: allMetadata,
    pricingSources,
    toolEvidence,
    mediaEvidence,
    snapshotMetadata,
    publishAliasBase: new Map(
      config.providers.flatMap((p) =>
        Object.entries("publishAs" in p ? (p.publishAs ?? {}) : {}).map(
          ([base, published]) => [published, base] as const,
        ),
      ),
    ),
  });

  const responsesApiModels = collectResponsesApiModels(
    channels,
    normalizedEndpointsByName,
    reverseMapping,
    config.modelMapping,
  );

  return {
    providerReports,
    desired: {
      channels,
      models,
      options: {
        ...optionMaps,
        defaultUseAutoGroup: true,
        responsesApiModels: [...new Set(responsesApiModels)],
      },
      managedProviders: buildManagedProviders(
        config,
        providerReports,
        targetSnapshot,
      ),
      unverifiedLanes: new Map(
        providerReports
          .filter((r) => r.unverifiedModels?.length)
          .map((r) => [r.name, new Set(r.unverifiedModels)] as const),
      ),
      mappingSources: new Set(Object.keys(config.modelMapping)),
    },
  };
}
