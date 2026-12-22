import { CHANNEL_TYPES } from "@core/catalog/constants/channel-types";
import { MIN_MARGIN, resolvePerModel } from "@core/pricing";
import { inferModelType } from "@core/catalog/constants/inference";
import { sanitizeGroupName } from "@core/catalog/constants/patterns";
import type { RuntimeConfig } from "@core/config";
import type {
  OfferModel,
  ProviderResult,
  ProviderRunContext,
  UpstreamOffer,
} from "@core/pricing/offers";
import { resolveMedianPricing } from "@core/pricing/resolver";
import { resolveCanonicalByVote } from "@core/pricing/vote";
import { testAndFilterModels } from "@core/testing/runner";
import {
  channelsWithAuthenticityFail,
  channelsWithPermanentAuthFails,
  clearTestFail,
} from "@core/testing/verdict-cache";
import { evictLaneKey, laneKeyStats } from "@core/infra/lane-keys";
import { parseDisableReason } from "@core/vendors/newapi/disable-reason";
import type { MergedGroup, ProviderReport } from "@core/types";
import type { A7ProviderConfig } from "@core/validations/config";
import { inferVendorFromModelName } from "@core/catalog/constants/vendor-matchers";
import { NewApiClient } from "@core/vendors/newapi/client";
import { recordRelayProbeCostRun } from "@core/vendors/shared/cost-tracker";
import { consola } from "consola";
import pLimit from "p-limit";
import { t } from "@server/i18n";
import {
  DEFAULT_MAX_SELL_FRACTION,
  DEFAULT_PROFIT_MULTIPLE,
  fetchListingsByModel,
  fetchA7Quota,
  fetchMarketplaceModelNames,
  resolveMarketplaceModels,
  selectMerchants,
  supplierSlug,
  usdPerMillion,
  type Listing,
} from "./marketplace";
import {
  channelLane,
  cleanupStaleLaneTokens,
  ensureLaneTokens,
  ensurePins,
  laneNameFromChannel,
  laneTokenName,
  wireModel,
  type MerchantLane,
} from "./pins";

// new-api stores price as a ratio, not USD: ratio 1 is $2 per 1M tokens.
const USD_PER_M_PER_RATIO = 2;
// Share of the walk's lanes that may lose their key to a 429 before the run
// counts as failed rather than partial.
const THROTTLE_FAIL_RATIO = 0.2;
// The full run's Job is killed at 3 hours and its apply takes a few minutes, so
// no model starts after this; one not reached keeps its lanes and tokens, exactly
// like a model the marketplace could not describe this run.
const WALK_BUDGET_MS = 150 * 60_000;
const REPLACEMENT_BATCH = 4;
const A7_MODEL_PARALLEL = 3;

interface ModelCandidates {
  model: string;
  candidates: Listing[];
  wanted: number;
  canonicalListUsd?: number;
}

// Vote on the mapped (canonical) name: the marketplace spelling
// (claude-opus-4-6) may miss the sources that know claude-opus-4.6.
function canonicalVote(
  model: string,
  config: RuntimeConfig,
  ctx: ProviderRunContext,
): { modelRatio: number; completionRatio?: number } | undefined {
  const exposedName = (config.modelMapping?.[model] ?? model).toLowerCase();
  const cluster = resolveCanonicalByVote(
    exposedName,
    ctx.pricingSources,
    ctx.reverseMapping,
  ).cluster;
  if (cluster) return cluster;
  // Same fallback as compute's sticker: a failed vote left this undefined, so
  // the sell ceiling never applied and a merchant repricing itself to 32x list
  // sailed through at cost x profitMultiple.
  const hit = resolveMedianPricing(
    exposedName,
    ctx.pricingSources,
    ctx.reverseMapping,
  );
  return hit
    ? { modelRatio: hit.modelRatio, completionRatio: hit.completionRatio }
    : undefined;
}

function canonicalListUsdFor(
  model: string,
  config: RuntimeConfig,
  ctx: ProviderRunContext,
): number | undefined {
  const cluster = canonicalVote(model, config, ctx);
  return cluster
    ? cluster.modelRatio * USD_PER_M_PER_RATIO * (cluster.completionRatio ?? 1)
    : undefined;
}

// Retail multiple for one lane. minSellFraction is a floor, not a merchant
// cut: a lane whose cost x profitMultiple lands under list x minSellFraction
// sells at the floor (the cheap merchant stays, the margin grows). The sell
// ceiling still wins.
function laneMultiple(
  provider: A7ProviderConfig,
  model: string,
  channelId: number,
  outputUsd: number,
  canonicalListUsd: number | undefined,
): number {
  const profitMultiple = resolvePerModel(
    provider.profitMultiple,
    model,
    DEFAULT_PROFIT_MULTIPLE,
  );
  const minSell = resolvePerModel(provider.minSellFraction, model, 0);
  if (minSell <= 0 || canonicalListUsd === undefined || outputUsd <= 0)
    return profitMultiple;
  const maxSell = resolvePerModel(
    provider.maxSellFraction,
    model,
    DEFAULT_MAX_SELL_FRACTION,
  );
  const floor = (canonicalListUsd * minSell) / outputUsd;
  const ceiling = (canonicalListUsd * maxSell) / outputUsd;
  const multiple = Math.min(
    Math.max(profitMultiple, floor),
    Math.max(ceiling, profitMultiple),
  );
  if (multiple !== profitMultiple)
    consola.info(
      `[${provider.name}] floor ${model} -> ${channelId}: ${profitMultiple}x -> ${multiple.toFixed(2)}x (${minSell} of list $${canonicalListUsd.toFixed(2)}/M out)`,
    );
  return multiple;
}

// Live lanes this run did not re-select keep serving at whatever ratio they
// were created with; recompute them from the current listing so a multiplier
// or floor change reaches every lane, not only the top N.
function sweepLiveLanes(
  provider: A7ProviderConfig,
  config: RuntimeConfig,
  ctx: ProviderRunContext,
  byModel: Map<string, Listing[]>,
): MergedGroup[] {
  const out: MergedGroup[] = [];
  const marketByExposed = new Map<string, string>();
  for (const model of byModel.keys())
    marketByExposed.set(
      (config.modelMapping?.[model] ?? model).toLowerCase(),
      model,
    );
  for (const ch of ctx.liveChannels ?? []) {
    if (ch.tag !== provider.name || !ch.group) continue;
    const lane = channelLane(ch);
    const market = lane ? marketByExposed.get(lane.exposed) : undefined;
    if (!lane || !market) continue;
    const listing = byModel
      .get(market)
      ?.find((l) => l.channel_id === lane.channelId);
    if (!listing) {
      // Merchant gone from the listings but the lane is live (the gateway
      // re-enables lanes on its own retest); no cost to price from, so hold
      // the floor until the full run culls it.
      const minSell = resolvePerModel(provider.minSellFraction, market, 0);
      if (minSell > 0)
        out.push({
          name: ch.group,
          ratio: minSell,
          description: `${market} via ${provider.name} merchant #${lane.channelId} (unlisted, floor)`,
          provider: provider.name,
        });
      continue;
    }
    const cluster = canonicalVote(market, config, ctx);
    if (!cluster || cluster.modelRatio <= 0) continue;
    // The emitted path resolves offer.groupRatio through cost / sticker in
    // compute; here that is done directly. The sticker is the canonical list,
    // so the final ratio is the fraction of list and the floor/ceiling clamp
    // applies to it as-is.
    const listUsd =
      cluster.modelRatio * USD_PER_M_PER_RATIO * (cluster.completionRatio ?? 1);
    const multiple = laneMultiple(
      provider,
      market,
      listing.channel_id,
      usdPerMillion(listing.output_price_micros),
      listUsd,
    );
    const laneInputRatio =
      usdPerMillion(listing.input_price_micros) / USD_PER_M_PER_RATIO;
    const minSell = resolvePerModel(provider.minSellFraction, market, 0);
    const maxSell = resolvePerModel(
      provider.maxSellFraction,
      market,
      DEFAULT_MAX_SELL_FRACTION,
    );
    const outputFloor =
      listUsd > 0
        ? (usdPerMillion(listing.output_price_micros) * MIN_MARGIN) / listUsd
        : 0;
    const floor = Math.max(minSell, outputFloor);
    const ratio = Math.min(
      Math.max((multiple * laneInputRatio) / cluster.modelRatio, floor),
      Math.max(maxSell, floor),
    );
    out.push({
      name: ch.group,
      ratio: Math.round(ratio * 10000) / 10000,
      description: `${market} via ${provider.name} merchant #${listing.channel_id}`,
      provider: provider.name,
    });
  }
  return out;
}

function collectCandidates(
  provider: A7ProviderConfig,
  config: RuntimeConfig,
  ctx: ProviderRunContext,
  byModel: Map<string, Listing[]>,
): { models: ModelCandidates[]; skippedModels: string[] } {
  const models: ModelCandidates[] = [];
  const skippedModels: string[] = [];
  // A merchant swaps its whole backend, not one model: its permanent fails on
  // other models condemn every listing it has.
  const condemned = provider.blockSellerAfterFails
    ? channelsWithPermanentAuthFails(
        provider.name,
        provider.blockSellerAfterFails,
      )
    : new Set<string>();
  if (condemned.size > 0)
    consola.info(
      t("CORE.A7.SELLERS_BLOCKED", {
        provider: provider.name,
        count: condemned.size,
        fails: provider.blockSellerAfterFails ?? 0,
      }),
    );

  // Every key of byModel already passed the blacklist, enabled and --models
  // cuts in resolveMarketplaceModels.
  for (const [model, rows] of byModel) {
    // Cap cut: reject a merchant whose cost * profitMultiple breaches 1x list.
    // The vote's modelRatio is the input price in ratio units; USD list output.
    const canonicalListUsd = canonicalListUsdFor(model, config, ctx);

    const wanted = resolvePerModel(provider.hostsPerModel, model, 1);
    const candidates = selectMerchants(
      model,
      rows,
      provider,
      canonicalListUsd,
      config.blacklist,
    ).filter((l) => !condemned.has(String(l.channel_id)));
    if (candidates.length === 0) {
      skippedModels.push(model);
      continue;
    }
    models.push({ model, candidates, wanted, canonicalListUsd });
  }
  // Two marketplace names mapped to one published model (a lapsed promo name
  // beside the live one) list the same merchants; a merchant kept under both
  // would emit one channel name twice. First model wins the merchant.
  const seen = new Map<string, Set<number>>();
  for (const mc of models) {
    const exposed = (config.modelMapping?.[mc.model] ?? mc.model).toLowerCase();
    let taken = seen.get(exposed);
    if (!taken) seen.set(exposed, (taken = new Set()));
    mc.candidates = mc.candidates.filter((l) => {
      if (taken.has(l.channel_id)) return false;
      taken.add(l.channel_id);
      return true;
    });
  }
  return {
    models: models.filter((mc) => mc.candidates.length > 0),
    skippedModels,
  };
}

export async function processA7Provider(
  provider: A7ProviderConfig,
  config: RuntimeConfig,
  ctx: ProviderRunContext,
): Promise<ProviderResult> {
  const costFrom = Math.floor(Date.now() / 1000);
  const result = await walkA7Provider(provider, config, ctx);
  if (!ctx.dryRun)
    await recordRelayProbeCostRun(
      provider.name,
      "run",
      new NewApiClient(provider, provider.name).ctx,
      costFrom,
    );
  return result;
}

async function walkA7Provider(
  provider: A7ProviderConfig,
  config: RuntimeConfig,
  ctx: ProviderRunContext,
): Promise<ProviderResult> {
  const name = provider.name;
  const report: ProviderReport = {
    name,
    success: false,
    groups: 0,
    models: 0,
    tokens: { created: 0, existing: 0, deleted: 0 },
  };
  const offers: UpstreamOffer[] = [];
  let extraGroups: MergedGroup[] = [];
  const dryRun = ctx.dryRun ?? false;

  try {
    // An empty wallet fails every probe with a quota answer, and the walk would
    // then delete every lane and its pinned token. The lanes are fine; wait for
    // the top-up instead.
    const quota = dryRun ? null : await fetchA7Quota(provider);
    if (quota !== null && quota <= 0) {
      report.deletesWithheld = true;
      report.error = t("CORE.ERROR.WALLET_EMPTY_SKIPPED", { name });
      consola.warn(`[${name}] ${report.error}`);
      return {
        report,
        offers,
        endpointMetadata: { endpointPaths: new Map() },
        extraGroups,
      };
    }
    const marketNames = await fetchMarketplaceModelNames(provider);
    const wantedModels = marketNames
      ? resolveMarketplaceModels(provider, config, marketNames)
      : [];
    const { byModel, failed: unreachable } =
      wantedModels.length > 0
        ? await fetchListingsByModel(provider, wantedModels)
        : { byModel: new Map<string, Listing[]>(), failed: [] };
    if (byModel.size === 0) {
      report.error = "marketplace returned no listings";
      return {
        report,
        offers,
        endpointMetadata: { endpointPaths: new Map() },
        extraGroups,
      };
    }
    // A model the marketplace could not describe this run is unknown, not
    // empty: its lanes and tokens are kept as they are until a run can see it.
    const unverifiedMarket = new Set(unreachable);
    report.unverifiedModels = unreachable.map((m) =>
      (config.modelMapping?.[m] ?? m).toLowerCase(),
    );
    if (unreachable.length > 0)
      consola.warn(
        `[${name}] ${unreachable.length} model(s) unreachable at the marketplace this run, their lanes are kept: ${unreachable.join(", ")}`,
      );

    const { models, skippedModels } = collectCandidates(
      provider,
      config,
      ctx,
      byModel,
    );
    const candidateTotal = models.reduce((n, m) => n + m.candidates.length, 0);
    consola.info(
      `[${name}] ${models.length} model(s), ${candidateTotal} candidate merchant(s), ${skippedModels.length} model(s) without a qualifying merchant`,
    );
    if (models.length === 0) {
      report.error = "no model had a merchant meeting the price/health rules";
      return {
        report,
        offers,
        endpointMetadata: { endpointPaths: new Map() },
        extraGroups,
      };
    }

    const skipCleanup =
      (config.modelFilter?.length ?? 0) > 0 ||
      (config.modelTypeFilter?.length ?? 0) > 0;

    // A lane the gateway switched off serves nothing until its own retest
    // revives it: a passing probe holds it but does not count toward `wanted`.
    // Keyed by merchant and exposed name, since the market may list a model
    // under two spellings.
    const offLanes = new Set<string>();
    const laneKey = (channelId: number, exposed: string) =>
      `${channelId}|${exposed.toLowerCase()}`;
    if (!dryRun) {
      const marketByExposed = new Map<string, string>();
      for (const model of byModel.keys())
        marketByExposed.set(
          (config.modelMapping?.[model] ?? model).toLowerCase(),
          model,
        );
      for (const ch of ctx.liveChannels ?? []) {
        if (ch.tag !== name || ch.status === 1 || !ch.group) continue;
        const lane = channelLane(ch);
        if (!lane) continue;
        offLanes.add(laneKey(lane.channelId, lane.exposed));
        if (ch.status !== 3) continue;
        // A credential fault means the cached key stopped working; drop it so
        // this walk reveals it afresh.
        const reason = parseDisableReason(ch.other_info);
        if (!reason.credential) continue;
        const laneName = laneNameFromChannel(ch, marketByExposed);
        if (laneName && evictLaneKey(name, { name: laneName }, "gateway"))
          consola.info(
            `[${name}] cached key for ${laneName} evicted: gateway disabled it (${reason.reason.slice(0, 80)})`,
          );
      }
    }

    // Bare base: the test runner and new-api channel types append /v1/... themselves.
    const baseUrl = provider.baseUrl.replace(/\/$/, "");
    const keptLanes: MerchantLane[] = [];
    const probedLanes: MerchantLane[] = [];
    let pinsCreated = 0;
    let pinsRepinned = 0;
    let throttled = 0;

    const loopStart = Date.now();
    const elapsed = () => `${Math.round((Date.now() - loopStart) / 1000)}s`;
    const deferredAt: number[] = [];
    const walkModel = async (
      mc: (typeof models)[number],
      modelIdx: number,
    ): Promise<void> => {
      if (Date.now() - loopStart >= WALK_BUDGET_MS) {
        deferredAt.push(modelIdx);
        return;
      }
      const modelStart = Date.now();
      // Walk the cheap-sorted candidates until `wanted` merchants pass their
      // probe: a faker/dead pick is REPLACED by the next candidate instead of
      // shrinking the lane set (opus-5 hit zero lanes that way: the cheapest 6
      // were all blacklisted fakers, and nothing behind them was ever tried).
      // Cached verdicts (a fresh pass, a fail inside TEST_FAIL_TTL_HOURS, an
      // authenticity fail) skip without an upstream request, so the walk only
      // pays for merchants nobody has probed lately.
      consola.info(
        `[${name}] ${modelIdx}/${models.length} ${mc.model}: ${mc.candidates.length} candidate(s), want ${mc.wanted} (${elapsed()} in)`,
      );
      const kept: {
        lane: MerchantLane;
        key: string;
        rateLimited: boolean;
        noThink: boolean;
      }[] = [];
      // A channel that failed one model fails its others twice as often, so it goes last.
      const suspect = channelsWithAuthenticityFail(name);
      const candidates = [
        ...mc.candidates.filter((l) => !suspect.has(String(l.channel_id))),
        ...mc.candidates.filter((l) => suspect.has(String(l.channel_id))),
      ];
      let serving = 0;
      let idx = 0;
      let probed = 0;
      let round = 0;
      while (serving < mc.wanted && idx < candidates.length) {
        // Replacements go out in batches: one at a time waits ~4 min each behind the gate.
        const short = mc.wanted - serving;
        const want =
          round++ === 0 ? short : Math.max(short * 2, REPLACEMENT_BATCH);
        const take = Math.min(want, candidates.length - idx);
        const batch: MerchantLane[] = candidates
          .slice(idx, idx + take)
          .map((listing) => ({ model: mc.model, listing }));
        idx += take;
        consola.info(
          `[${name}] ${mc.model}: keying ${batch.length} lane(s) (${batch.map((l) => l.listing.channel_id).join(", ")})`,
        );
        const keyStart = Date.now();
        const tokens = await ensureLaneTokens(provider, batch, { dryRun });
        consola.info(
          `[${name}] ${mc.model}: keyed ${tokens.size}/${batch.length} in ${Math.round((Date.now() - keyStart) / 1000)}s, pinning`,
        );
        const pinStart = Date.now();
        const pins = await ensurePins(provider, batch, tokens, dryRun);
        pinsCreated += pins.created;
        pinsRepinned += pins.repinned;
        throttled += pins.throttled;

        const probes: { lane: MerchantLane; key: string }[] = [];
        for (const lane of batch) {
          const token = tokens.get(laneTokenName(lane));
          // A missing key is a7 refusing the reveal (rate limit), never a
          // merchant verdict.
          if (!token) {
            throttled++;
            continue;
          }
          // No pin = the probe would hit smart routing (an arbitrary merchant
          // at an arbitrary price), not this lane's merchant. Never keep it.
          if (!pins.pinned.has(laneTokenName(lane))) continue;
          probes.push({ lane, key: token.key });
        }
        probed += probes.length;
        probedLanes.push(...probes.map((p) => p.lane));
        consola.info(
          `[${name}] ${mc.model}: pinned ${pins.pinned.size} in ${Math.round((Date.now() - pinStart) / 1000)}s (${pins.throttled} throttled), probing ${probes.length} lane(s)`,
        );
        // Probes run through the per-upstream gate; one lane per call, so
        // awaiting them in sequence made a 170-lane night take an hour.
        const probeLane = (lane: MerchantLane, key: string) =>
          testAndFilterModels({
            usageTruth: provider.usageTruth ?? false,
            allModels: [wireModel(lane)],
            baseUrl,
            apiKey: key,
            channelType: CHANNEL_TYPES.OPENAI,
            // Per-merchant label: the verdict cache is keyed provider|model,
            // so a shared label would reuse one merchant's probe result (and
            // authenticity blacklist) for every merchant of the model.
            providerLabel: `${name}:${lane.listing.channel_id}`,
            testableModelTypes: new Set(["text"]),
            acceptRateLimited: provider.acceptRateLimited,
          });
        const rejectedStatus = (
          verdict: Awaited<ReturnType<typeof probeLane>>,
          model: string,
        ) => {
          const status = verdict.details?.find(
            (d) => d.model === model,
          )?.httpStatus;
          return status === 401 || status === 403;
        };
        const verdicts = await Promise.all(
          probes.map(async (probe) => {
            let verdict = await probeLane(probe.lane, probe.key);
            let key = probe.key;
            const laneName = laneTokenName(probe.lane);
            const token = tokens.get(laneName);
            // A 401 on a cached key is the cache being stale, not the merchant:
            // drop the key and the fail it just recorded, reveal, probe again.
            if (
              token?.cached &&
              verdict.workingModels.length === 0 &&
              rejectedStatus(verdict, wireModel(probe.lane))
            ) {
              evictLaneKey(name, { name: laneName }, "probe");
              clearTestFail(
                `${name}:${probe.lane.listing.channel_id}|${wireModel(probe.lane)}`,
              );
              consola.warn(
                `[${name}] cached key for ${laneName} evicted: probe answered ${verdict.details?.[0]?.httpStatus}`,
              );
              const fresh = await ensureLaneTokens(provider, [probe.lane], {
                dryRun,
                forceReveal: new Set([laneName]),
              });
              const reKeyed = fresh.get(laneName);
              if (reKeyed) {
                key = reKeyed.key;
                probed++;
                verdict = await probeLane(probe.lane, key);
              }
            }
            if (
              verdict.workingModels.length === 0 &&
              rejectedStatus(verdict, wireModel(probe.lane))
            )
              laneKeyStats(name).rejected++;
            return { probe: { lane: probe.lane, key }, verdict };
          }),
        );
        for (const { probe, verdict } of verdicts) {
          if (verdict.workingModels.length === 0) continue;
          if (serving >= mc.wanted) continue;
          kept.push({
            lane: probe.lane,
            key: probe.key,
            rateLimited: verdict.rateLimitedModels.includes(
              wireModel(probe.lane),
            ),
            noThink:
              verdict.details?.find((d) => d.model === wireModel(probe.lane))
                ?.noThink === true,
          });
          const exposed =
            config.modelMapping?.[probe.lane.model] ?? probe.lane.model;
          if (!offLanes.has(laneKey(probe.lane.listing.channel_id, exposed)))
            serving++;
        }
        const held = kept.length - serving;
        consola.info(
          `[${name}] ${mc.model}: kept ${serving}/${mc.wanted}${held > 0 ? ` (+${held} held, gateway disabled)` : ""}, probed ${probed}, ${candidates.length - idx} candidate(s) left`,
        );
      }
      consola.info(
        `[${name}] ${mc.model} done: ${kept.length} lane(s) in ${Math.round((Date.now() - modelStart) / 1000)}s, ${models.length - modelIdx} model(s) left`,
      );
      if (kept.length === 0) return;
      keptLanes.push(...kept.map((k) => k.lane));

      // Cheapest KEPT lane per model gets the plain channel; the rest are
      // failover duplicates so capAbove1x does not delete them as pricier copies.
      const cheapestMicros = Math.min(
        ...kept.map((k) => k.lane.listing.input_price_micros),
      );
      for (const k of kept)
        offers.push(
          buildLaneOffer(
            provider,
            config,
            baseUrl,
            k.lane,
            k.key,
            k.rateLimited,
            k.noThink,
            k.lane.listing.input_price_micros === cheapestMicros,
            mc.canonicalListUsd,
          ),
        );
    };
    // Models walk side by side; every probe still passes the per-upstream gate,
    // so the load on a7 stays capped while one slow merchant no longer idles the rest.
    const walkLimit = pLimit(A7_MODEL_PARALLEL);
    await Promise.all(
      models.map((mc, i) => walkLimit(() => walkModel(mc, i + 1))),
    );
    if (deferredAt.length > 0) {
      const deferred = deferredAt
        .sort((a, b) => a - b)
        .map((i) => models[i - 1]!.model);
      for (const m of deferred) {
        unverifiedMarket.add(m);
        (report.unverifiedModels ??= []).push(
          (config.modelMapping?.[m] ?? m).toLowerCase(),
        );
      }
      consola.warn(
        t("CORE.A7.WALK_BUDGET", {
          provider: name,
          elapsed: elapsed(),
          count: deferred.length,
          models: deferred.join(", "),
        }),
      );
    }

    consola.info(`[${name}] pins: +${pinsCreated} ~${pinsRepinned}`);
    const keys = laneKeyStats(name);
    report.laneKeys = { ...keys };
    consola.info(
      `[${name}] keys: ${keys.cached} cached, ${keys.revealed} revealed, ${keys.evictedProbe} evicted (probe), ${keys.evictedGateway} evicted (gateway), ${keys.rejected} rejected`,
    );
    extraGroups = sweepLiveLanes(provider, config, ctx, byModel);
    report.groups = offers.length;
    report.models = new Set(keptLanes.map((l) => l.model)).size;
    // A throttled full run must not delete: every skipped lane is absent from
    // desired, so apply would remove healthy channels and their tokens. The
    // provider drops out of the delete set and the stale-token cleanup is
    // withheld; a handful of lanes losing their key is ordinary a7 pacing, so
    // only a walk that lost most of them is reported as a failed run.
    if (throttled > 0 && !skipCleanup && !dryRun) {
      report.deletesWithheld = true;
      report.error = `a7 throttled: ${throttled} lane(s) skipped on key reveal or pin (429); deletes and token cleanup withheld`;
      consola.warn(`[${name}] ${report.error}`);
      report.success =
        keptLanes.length > 0 &&
        throttled <= (keptLanes.length + throttled) * THROTTLE_FAIL_RATIO;
      return {
        report,
        offers,
        endpointMetadata: { endpointPaths: new Map() },
        extraGroups,
      };
    }
    if (!dryRun && !skipCleanup)
      await cleanupStaleLaneTokens(
        provider,
        keptLanes,
        probedLanes,
        unverifiedMarket,
      );
    report.success = true;
  } catch (err) {
    report.error = err instanceof Error ? err.message : String(err);
  }

  return {
    report,
    offers,
    endpointMetadata: { endpointPaths: new Map() },
    extraGroups,
  };
}

function buildLaneOffer(
  provider: A7ProviderConfig,
  config: RuntimeConfig,
  baseUrl: string,
  lane: MerchantLane,
  apiKey: string,
  rateLimited: boolean,
  noThink: boolean,
  isCheapest: boolean,
  canonicalListUsd?: number,
): UpstreamOffer {
  const name = provider.name;
  const input = usdPerMillion(lane.listing.input_price_micros);
  const output = usdPerMillion(lane.listing.output_price_micros);
  const upstreamRatio = input / USD_PER_M_PER_RATIO;
  const model: OfferModel = {
    exposed: (config.modelMapping?.[lane.model] ?? lane.model).toLowerCase(),
    upstream: wireModel(lane),
    modelType: inferModelType(lane.model),
    upstreamRatio,
    upstreamCompletionRatio: input > 0 ? output / input : 1,
    ...(rateLimited ? { rateLimited: true } : {}),
    ...(noThink ? { noThink: true } : {}),
    ...(isCheapest ? {} : { failoverDuplicate: true }),
  };

  // Same shape as openrouter's per-host lanes: bake profitMultiple into
  // groupRatio and resolve adj to 0, so retail = upstreamRatio *
  // profitMultiple per lane WITHOUT the markup-override path. A per-model
  // positive adj would make this lane own the shared model sticker
  // (ModelRatio), which for a multi-source model (other providers also serve
  // kimi-k3) collapses everyone's sticker to a7's cheapest merchant cost.
  const multiple = laneMultiple(
    provider,
    lane.model,
    lane.listing.channel_id,
    output,
    canonicalListUsd,
  );

  const slug = supplierSlug(lane.listing.supplier_name);
  const laneId = slug
    ? `${slug}-${lane.listing.channel_id}`
    : `${lane.listing.channel_id}`;
  const vendor = inferVendorFromModelName(lane.model) ?? "unknown";
  return {
    provider: name,
    providerKind: "a7",
    group: `${vendor}-${laneId}`,
    sanitizedBase: sanitizeGroupName(`${name}-${laneId}`),
    vendor,
    channelType: CHANNEL_TYPES.OPENAI,
    baseUrl,
    apiKey,
    groupRatio: multiple,
    channelRemark: [
      `${lane.model} via ${name} merchant ${lane.listing.supplier_name} (#${lane.listing.channel_id})`,
      lane.listing.channel_name,
      lane.listing.description,
      lane.listing.smart_routing_labels?.join("/"),
    ]
      .filter(Boolean)
      .join(" | "),
    models: [model],
    priceAdjustment: { default: 0 },
    defaultAdjustment: 0,
  };
}
