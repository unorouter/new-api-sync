import type { RuntimeConfig } from "@core/config";
import { discoverCatalog, type CatalogRow } from "@core/sync/catalog/discover";
import { sellPrice, type TargetState } from "@core/sync/catalog/run";
import type { Channel } from "@core/types";
import type { AnyProviderConfig } from "@core/validations/config";
import { t } from "@server/i18n";
import { consola } from "consola";
import type { LaneFacts } from "./rules";
import { type DecideReport, factsOf, type LaneDecision } from "./run";

const LIVE = 1;
const ROUNDING = 0.01;

export interface LanePrice extends LaneDecision {
  /** Sell price over real cost, on the side (input or output) that earns least. */
  earns: number;
}

export interface PriceReport {
  checked: LanePrice[];
  belowMargin: LanePrice[];
  /** Live lanes whose provider lists no price for their model and group. */
  noCost: string[];
  failed: { provider: string; error: string }[];
}

function pinnedHosts(channel: Channel): string[] {
  if (!channel.param_override) return [];
  try {
    const body: unknown = JSON.parse(channel.param_override);
    if (!body || typeof body !== "object" || !("provider" in body)) return [];
    const pin = body.provider;
    if (!pin || typeof pin !== "object" || !("only" in pin)) return [];
    return Array.isArray(pin.only) ? pin.only.map(String) : [];
  } catch {
    return [];
  }
}

function costRow(
  rows: CatalogRow[],
  channel: Channel,
  lane: LaneFacts,
): CatalogRow | undefined {
  const pins = pinnedHosts(channel);
  return rows.find(
    (r) =>
      lane.models.includes(r.upstreamModel) &&
      (r.hostTag === undefined
        ? r.upstreamGroup === lane.group
        : pins.includes(r.hostTag)),
  );
}

function earnedMultiple(
  sell: ReturnType<typeof sellPrice>,
  cost: CatalogRow["price"],
  costFactor: number,
): number | undefined {
  const sides: [number | undefined, number | undefined][] = [
    [sell?.perCall, cost.perCall],
    [sell?.inPerM, cost.inPerM],
    [sell?.outPerM, cost.outPerM],
  ];
  const multiples = sides.flatMap(([ours, theirs]) =>
    ours !== undefined && theirs ? [ours / (theirs * costFactor)] : [],
  );
  return multiples.length ? Math.min(...multiples) : undefined;
}

/** What every live paid lane earns at the provider's price right now. */
export async function checkPrices(
  config: RuntimeConfig,
  target: TargetState,
  report: DecideReport,
): Promise<PriceReport> {
  const decisions = new Map(report.lanes.map((l) => [l.lane, l]));
  const out: PriceReport = {
    checked: [],
    belowMargin: [],
    noCost: [],
    failed: [],
  };
  const check = async (
    provider: AnyProviderConfig,
    costFactor: number,
  ): Promise<void> => {
    const live = target.channels.filter(
      (c) => c.tag === provider.name && c.status === LIVE,
    );
    if (!live.length) return;
    const catalog = await discoverCatalog(provider, config);
    if (catalog.error) {
      out.failed.push({ provider: provider.name, error: catalog.error });
      return;
    }
    for (const channel of live) {
      const decision = decisions.get(channel.name);
      const lane = factsOf(channel, provider);
      const model = lane.published[0];
      if (!decision || !model || model.endsWith(":free")) continue;
      const cost = costRow(catalog.rows, channel, lane);
      const earns =
        cost &&
        earnedMultiple(
          sellPrice(target, channel, model),
          cost.price,
          costFactor,
        );
      if (earns === undefined) out.noCost.push(channel.name);
      else out.checked.push({ ...decision, earns });
    }
  };
  await Promise.all(
    config.providers.flatMap((p) =>
      "costFactor" in p && p.costFactor && !p.marginExempt
        ? [check(p, p.costFactor)]
        : [],
    ),
  );
  out.belowMargin = out.checked
    .filter((l) => l.earns < l.margin - ROUNDING)
    .sort((a, b) => a.earns - b.earns);
  return out;
}

export function printPriceReport(report: PriceReport): void {
  consola.info(
    t("CORE.DECIDE.PRICES_SUMMARY", {
      n: report.checked.length,
      below: report.belowMargin.length,
    }),
  );
  for (const l of report.belowMargin)
    consola.info(
      t("CORE.DECIDE.PRICES_LINE", {
        lane: l.lane,
        earns: l.earns.toFixed(2),
        margin: l.margin,
      }),
    );
  if (report.noCost.length)
    consola.info(
      t("CORE.DECIDE.PRICES_NO_COST", {
        n: report.noCost.length,
        lanes: report.noCost.join(", "),
      }),
    );
  for (const f of report.failed) consola.warn(`${f.provider}: ${f.error}`);
}
