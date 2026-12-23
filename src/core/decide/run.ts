import {
  findBlacklistMatch,
  isRoutingOnlyAlias,
  matchesAnyPattern,
  parseModelList,
} from "@core/catalog/constants/patterns";
import { getEnabledModelGlobs, type RuntimeConfig } from "@core/config";
import { MIN_MARGIN } from "@core/pricing/index";
import type { Channel } from "@core/types";
import { authDisabledKeys, getVerdict } from "@core/testing/verdict-cache";
import type { AnyProviderConfig } from "@core/validations/config";
import { t } from "@server/i18n";
import { consola } from "consola";
import { type LaneFacts, matches, type Rule } from "./rules";

const LIVE = 1;
const OFF_BY_HAND = 2;

export interface LaneDecision {
  lane: string;
  provider: string;
  status: number;
  sell: boolean;
  /** The rule that decided, or what else holds the lane off. */
  because?: string;
  reason?: string;
  margin: number;
  marginFrom: string;
}

export interface DecideReport {
  lanes: LaneDecision[];
  /** Live, although a rule says not to sell it. */
  liveAgainstRule: LaneDecision[];
  /** Switched off for good with nothing on record that says why. */
  offWithoutReason: LaneDecision[];
  /** Rules for a provider that is no longer configured. */
  orphanRules: Rule[];
  rulesWithoutReason: number;
}

function mappingOf(channel: Channel): Record<string, unknown> {
  if (!channel.model_mapping) return {};
  try {
    const parsed: unknown = JSON.parse(channel.model_mapping);
    return parsed && typeof parsed === "object" ? { ...parsed } : {};
  } catch {
    return {};
  }
}

/** Each vendor adaptor filters on its own spelling of a model. */
function filterNames(
  type: AnyProviderConfig["type"],
  published: string[],
  upstream: string[],
): string[] {
  if (type === "ih" || type === "si") return published;
  if (type !== "a7") return upstream;
  // An alias seller is part of the id: "model@s1c2".
  return [...published, ...upstream.map((m) => m.replace(/@s\d+c\d+$/, ""))];
}

export function factsOf(
  channel: Channel,
  provider: AnyProviderConfig,
): LaneFacts {
  const published = parseModelList(channel.models).filter(
    (m) => !isRoutingOnlyAlias(m),
  );
  const mapping = mappingOf(channel);
  const upstream = published.map((m) => {
    const target = mapping[m];
    return typeof target === "string" ? target : m;
  });
  const remark = channel.remark ?? "";
  const suffix = `-${provider.name}`;
  return {
    provider: provider.name,
    models: filterNames(provider.type, published, upstream),
    published,
    group: remark.endsWith(suffix) ? remark.slice(0, -suffix.length) : remark,
  };
}

function legacyBlocks(
  entry: string,
  lane: LaneFacts,
  provider: AnyProviderConfig,
): boolean {
  const allowed =
    "allowBlacklisted" in provider ? provider.allowBlacklisted : undefined;
  const byModel = lane.models.some(
    (m) =>
      !(allowed?.length && matchesAnyPattern(m, allowed)) &&
      findBlacklistMatch(m, [entry], lane.provider) !== undefined,
  );
  if (byModel) return true;
  if (provider.type === "newapi")
    return findBlacklistMatch(lane.group, [entry], lane.provider) !== undefined;
  if (provider.type !== "a7") return false;
  const prefix = `${lane.provider}/`;
  if (!entry.toLowerCase().startsWith(prefix)) return false;
  const [seller, model] = entry.slice(prefix.length).split("/", 2);
  if (seller && /^\d+$/.test(seller))
    return (
      lane.group.includes(`(#${seller})`) &&
      (!model || lane.models.some((m) => matchesAnyPattern(m, [model])))
    );
  return findBlacklistMatch(lane.group, [entry], lane.provider) !== undefined;
}

/** What the test ledger or the gateway recorded when it switched the lane off. */
function recordedReason(channel: Channel): string | undefined {
  for (const key of authDisabledKeys(channel.name)) {
    const reason = getVerdict(key)?.authenticityReason;
    if (reason) return reason;
  }
  if (!channel.other_info) return undefined;
  try {
    const info: unknown = JSON.parse(channel.other_info);
    if (info && typeof info === "object" && "status_reason" in info)
      return String(info.status_reason) || undefined;
  } catch {
    return undefined;
  }
  return undefined;
}

function decideLane(
  channel: Channel,
  provider: AnyProviderConfig,
  rules: Rule[],
): LaneDecision {
  const lane = factsOf(channel, provider);
  const names = [...new Set([...lane.published, ...lane.models])];
  const verdict = rules.find(
    (r) =>
      r.block !== undefined &&
      (r.legacyBlock === undefined
        ? matches(r.match, lane, names)
        : legacyBlocks(r.legacyBlock, lane, provider)),
  );
  const margin = rules.find(
    (r) => r.margin !== undefined && matches(r.match, lane, lane.published),
  );
  const wanted = getEnabledModelGlobs(provider.enabledModels);
  // OpenRouter's enabledModels names paid ids only, its free models all pass.
  const freeOnOpenRouter =
    provider.type === "openrouter" &&
    lane.published.every((m) => m.endsWith(":free"));
  const unwanted =
    !verdict &&
    !freeOnOpenRouter &&
    Boolean(wanted?.length) &&
    !lane.models.some((m) => matchesAnyPattern(m, wanted ?? []));
  return {
    lane: channel.name,
    provider: provider.name,
    status: channel.status,
    sell: !verdict?.block && !unwanted,
    because: verdict?.label ?? (unwanted ? "enabledModels" : undefined),
    reason: verdict ? verdict.reason : recordedReason(channel),
    margin: margin?.margin ?? MIN_MARGIN,
    marginFrom: margin?.label ?? "default",
  };
}

export function decide(
  config: RuntimeConfig,
  channels: Channel[],
  rules: Rule[],
): DecideReport {
  const byName = new Map(config.providers.map((p) => [p.name, p]));
  const lanes = channels.flatMap((c) => {
    const provider = byName.get(c.tag ?? "");
    return provider ? [decideLane(c, provider, rules)] : [];
  });
  const names = new Set(config.providers.map((p) => p.name.toLowerCase()));
  return {
    lanes,
    liveAgainstRule: lanes.filter((l) => l.status === LIVE && !l.sell),
    offWithoutReason: lanes.filter(
      (l) => l.status === OFF_BY_HAND && l.sell && !l.reason,
    ),
    orphanRules: rules.filter((r) => {
      const entry = r.legacyBlock ?? "";
      const slash = entry.indexOf("/");
      return slash > 0 && !names.has(entry.slice(0, slash).toLowerCase());
    }),
    rulesWithoutReason: rules.filter((r) => r.block && !r.reason).length,
  };
}

function statusLabel(status: number): string {
  if (status === LIVE) return t("CORE.DECIDE.STATUS_LIVE");
  return status === OFF_BY_HAND
    ? t("CORE.DECIDE.STATUS_OFF")
    : t("CORE.DECIDE.STATUS_REST");
}

export function printDecideReport(report: DecideReport, why?: string): void {
  if (why !== undefined) {
    for (const l of report.lanes.filter((x) =>
      matchesAnyPattern(x.lane, [why]),
    ))
      consola.info(
        t(l.sell ? "CORE.DECIDE.WHY_SELL" : "CORE.DECIDE.WHY_BLOCK", {
          lane: l.lane,
          status: statusLabel(l.status),
          rule: l.because ?? "-",
          reason: l.reason ?? t("CORE.DECIDE.NO_REASON"),
          margin: l.margin,
          from: l.marginFrom,
        }),
      );
    return;
  }
  consola.info(
    t("CORE.DECIDE.SUMMARY", {
      lanes: report.lanes.length,
      live: report.lanes.filter((l) => l.status === LIVE).length,
      noReason: report.rulesWithoutReason,
    }),
  );
  consola.info(
    t("CORE.DECIDE.LIVE_AGAINST_RULE", { n: report.liveAgainstRule.length }),
  );
  for (const l of report.liveAgainstRule)
    consola.info(`  ${l.lane} | ${l.because} | ${l.reason ?? "-"}`);
  consola.info(
    t("CORE.DECIDE.OFF_WITHOUT_REASON", { n: report.offWithoutReason.length }),
  );
  for (const l of report.offWithoutReason) consola.debug(`  ${l.lane}`);
  consola.info(t("CORE.DECIDE.ORPHAN_RULES", { n: report.orphanRules.length }));
  for (const r of report.orphanRules) consola.debug(`  ${r.label}`);
}
