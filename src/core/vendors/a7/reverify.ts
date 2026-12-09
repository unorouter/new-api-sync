import { CHANNEL_TYPES } from "@core/catalog/constants/channel-types";
import { sanitizeGroupName } from "@core/catalog/constants/patterns";
import type { RuntimeConfig } from "@core/config";
import { isAuthenticityBlacklisted } from "@core/testing/authenticity";
import { testAndFilterModels } from "@core/testing/runner";
import {
  REASONING_FAIL_REASON,
  getVerdict,
  isAuthenticityPassFresh,
  markAuthDisabled,
} from "@core/testing/verdict-cache";
import type { Channel } from "@core/types";
import type { A7ProviderConfig } from "@core/validations/config";
import type { NewApiClient } from "@core/vendors/newapi/client";
import { makerForModel } from "ai-model-verifier/makers";
import { consola } from "consola";
import { t } from "@server/i18n";
import {
  fetchListingsByModel,
  fetchMarketplaceModelNames,
} from "./marketplace";
import { ensureLaneTokens, laneTokenName, type MerchantLane } from "./pins";

// Probe budget per cron tick: the metadata cron runs every 15 minutes, about
// 64 ticks a day, and ~300 live lanes on a 4 hour pass TTL fall due ~1800
// times a day. Lane keys are cached, so a7's reveal limit is untouched.
const REVERIFY_PER_TICK = 32;
const MANUALLY_DISABLED = 2;

export interface ReverifyResult {
  live: number;
  due: number;
  passed: number;
  disabled: number;
  inconclusive: number;
  /** Due lanes the tick had no time left to start; the next tick takes them. */
  deferred: number;
}

interface LiveLane {
  channel: Channel;
  lane: MerchantLane;
  key: string;
}

// A live lane is never re-selected, so the candidate path's pass TTL never
// reaches it: a7 383 served haiku under claude-opus-5 for two days on a verdict
// that had expired. Re-probe every live text lane whose pass is stale and
// disable the channel when the probe records a fail. Disabled means status 2
// (manual), which the sync preserves and the gateway's own retest ignores.
export async function reverifyLiveLanes(
  provider: A7ProviderConfig,
  config: RuntimeConfig,
  target: NewApiClient,
  channels: Channel[],
  /** No lane starts after this instant. */
  startBefore: number,
  /** Lanes still running at this instant are left behind unresolved. */
  finishBefore: number,
): Promise<ReverifyResult> {
  const result: ReverifyResult = {
    live: 0,
    due: 0,
    passed: 0,
    disabled: 0,
    inconclusive: 0,
    deferred: 0,
  };
  const live = channels.filter(
    (ch) => ch.tag === provider.name && ch.status === 1 && !!ch.group,
  );
  result.live = live.length;
  if (live.length === 0) return result;

  const marketNames = await fetchMarketplaceModelNames(provider);
  if (!marketNames) {
    consola.warn(`[${provider.name}] reverify: marketplace index unreachable`);
    return result;
  }
  const marketByExposed = new Map<string, string>();
  for (const model of marketNames)
    marketByExposed.set(
      (config.modelMapping?.[model] ?? model).toLowerCase(),
      model,
    );
  // Only the models the live lanes are sold under, never the snapshot.
  const liveMarkets = new Set<string>();
  for (const ch of live) {
    const market = marketByExposed.get(
      ch.models.split(",")[0]!.trim().toLowerCase(),
    );
    if (market) liveMarkets.add(market);
  }
  const { byModel } = await fetchListingsByModel(provider, [...liveMarkets]);

  const disableLane = async (
    ch: Channel,
    key: string,
    reason: string,
  ): Promise<void> => {
    const ok = await target.updateChannel({ ...ch, status: MANUALLY_DISABLED });
    if (ok) {
      result.disabled++;
      markAuthDisabled(key, ch.name);
    }
    consola.warn(
      t(ok ? "CORE.REVERIFY.DISABLED" : "CORE.REVERIFY.DISABLE_FAILED", {
        provider: provider.name,
        channel: ch.name,
        reason,
      }),
    );
  };

  const due: LiveLane[] = [];
  for (const ch of live) {
    const exposed = ch.models.split(",")[0]!.trim().toLowerCase();
    const market = marketByExposed.get(exposed);
    if (!market) continue;
    const suffix = `-${sanitizeGroupName(exposed)}`;
    if (!ch.group.endsWith(suffix)) continue;
    const id = /(\d+)$/.exec(ch.group.slice(0, -suffix.length))?.[1];
    const listing = id
      ? byModel.get(market)?.find((l) => l.channel_id === Number(id))
      : undefined;
    if (!listing) continue;
    const key = `${provider.name}:${listing.channel_id}|${market}`;
    const failReason = getVerdict(key)?.authenticityReason ?? "";
    if (
      isAuthenticityBlacklisted(key) &&
      failReason !== REASONING_FAIL_REASON
    ) {
      await disableLane(ch, key, failReason);
      continue;
    }
    if (isAuthenticityPassFresh(getVerdict(key), provider.baseUrl)) continue;
    due.push({ channel: ch, lane: { model: market, listing }, key });
  }
  result.due = due.length;
  if (due.length === 0) return result;

  // Claude first (its verdicts have authority), then oldest pass first, so a
  // lane never starves behind fresher ones.
  const rank = (l: LiveLane) =>
    makerForModel(l.lane.model) === "anthropic" ? 0 : 1;
  due.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (getVerdict(a.key)?.verifiedAt ?? "").localeCompare(
        getVerdict(b.key)?.verifiedAt ?? "",
      ),
  );
  const batch = due.slice(0, REVERIFY_PER_TICK);
  const tokens = await ensureLaneTokens(
    provider,
    batch.map((l) => l.lane),
    { dryRun: false },
  );
  const baseUrl = provider.baseUrl.replace(/\/$/, "");

  const verifyLane = async (item: LiveLane): Promise<void> => {
    const token = tokens.get(laneTokenName(item.lane));
    if (!token) {
      result.inconclusive++;
      return;
    }
    const verdict = await testAndFilterModels({
      usageTruth: provider.usageTruth ?? false,
      allModels: [item.lane.model],
      baseUrl,
      apiKey: token.key,
      channelType: CHANNEL_TYPES.OPENAI,
      providerLabel: `${provider.name}:${item.lane.listing.channel_id}`,
      testableModelTypes: new Set(["text"]),
      acceptRateLimited: provider.acceptRateLimited,
    });
    if (verdict.workingModels.includes(item.lane.model)) {
      result.passed++;
      return;
    }
    // A transient (503, cooldown, throttle) records no verdict and keeps the
    // lane; only a recorded fail pulls it.
    if (isAuthenticityBlacklisted(item.key))
      await disableLane(
        item.channel,
        item.key,
        getVerdict(item.key)?.authenticityReason ?? "",
      );
    else result.inconclusive++;
  };
  // As many workers as the gate lets through for this upstream, so a lane is
  // only taken off the queue when it can start: queued behind the gate, every
  // lane would pass the deadline check at once and the tick would overrun its Job.
  const slots =
    provider.reverifyConcurrency ??
    provider.perUpstreamConcurrency ??
    config.perUpstreamConcurrency;
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < batch.length; i = next++) {
      const item = batch[i];
      if (!item) continue;
      if (Date.now() >= startBefore) {
        result.deferred++;
        continue;
      }
      await verifyLane(item);
    }
  };
  const workers = Promise.all(
    Array.from({ length: Math.min(slots, batch.length) }, worker),
  );
  // A ladder cannot be cancelled (every call carries its own timeout) and one
  // lane can hang well past the Job deadline, which would also lose the flush.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cutoff = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, finishBefore - Date.now()));
  });
  await Promise.race([workers, cutoff]);
  clearTimeout(timer);
  return result;
}
