import { matchesAnyPattern } from "@core/catalog/constants/patterns";
import type { ProviderConfig } from "@core/validations/config";

const MAX_ABOVE_1X = 1.05;

// Subscriptions buy quota at a discount, so a paid lane sold near its cost loses
// money on every subscriber who uses it.
export const MIN_MARGIN = 2.05;

export interface LaneMargin {
  /** Real USD paid for one upstream-labelled USD (yuan relays ~0.137, USD 1). */
  costFactor?: number;
  minMargin?: number | Record<string, number>;
  /** Sell at the floor even above list instead of dropping the lane. */
  aboveList?: boolean;
}

/** Lowest sell price, in the same unit as `cost`, that clears the provider's
 *  minimum margin; undefined when its real cost per labelled unit is unknown. */
export function marginFloor(
  cost: number,
  margin: LaneMargin | undefined,
  model: string,
): number | undefined {
  if (margin?.costFactor === undefined) return undefined;
  return (
    cost *
    margin.costFactor *
    resolvePerModel(margin.minMargin, model, MIN_MARGIN)
  );
}

/**
 * THE universal priceAdjustment rule. Every path that prices an offer goes
 * through this; cost and ceiling must share a unit (group-ratio space, plain
 * ratio space, or USD).
 *
 * adj > 0: retail sits `adj` of the way from cost to the canonical ceiling
 *   (adj=1 -> exactly 1x). Cap-safe by construction: raising adj approaches
 *   the ceiling, it never crosses it and never drops the lane.
 *   Cost at/above ceiling (no discount to profit on): cost * 1.05, the ONLY
 *   case retail exceeds 1x.
 * adj <= 0: plain multiplier cost * (1 + adj) (yuan convention: the labeled
 *   "USD" cost is really yuan, so selling below it still profits in USD).
 * Unknown ceiling (<= 0): multiplier fallback; the 1x-cap post-pass still guards.
 */
export function applyPriceAdjustment(
  cost: number,
  adj: number,
  ceiling: number,
): number {
  if (adj <= 0 || ceiling <= 0) return cost * (1 + adj);
  if (cost >= ceiling) return cost * MAX_ABOVE_1X;
  return cost + (ceiling - cost) * adj;
}

export interface ResolvedAdjustment {
  value: number;
  /** True when the value came from a per-model GLOB key (this exact model, via its
   *  exposed or pre-mapping name), NOT from a vendor / modelType / "default" /
   *  fallback. A per-model explicit POSITIVE adj is a deliberate cost+markup that
   *  is allowed to price ABOVE canonical (applyMarkupOverride / cap-exempt). */
  perModel: boolean;
}

/** First-match: glob → vendor → modelType → "default". With modelMapping, original (pre-mapping) names also checked. */
export function resolvePriceAdjustmentDetailed(opts: {
  adj: ProviderConfig["priceAdjustment"];
  model: string;
  vendor: string;
  modelType: string;
  fallback: number;
  modelMapping?: Record<string, string>;
}): ResolvedAdjustment {
  if (opts.adj === undefined) return { value: opts.fallback, perModel: false };
  if (typeof opts.adj === "number") return { value: opts.adj, perModel: false };

  const adj = opts.adj;
  const keys = Object.keys(adj);

  const match = keys.find((k) => matchesAnyPattern(opts.model, [k]));
  if (match) return { value: adj[match]!, perModel: true };

  if (opts.modelMapping) {
    for (const [original, mapped] of Object.entries(opts.modelMapping)) {
      if (mapped === opts.model) {
        const origMatch = keys.find((k) => matchesAnyPattern(original, [k]));
        if (origMatch) return { value: adj[origMatch]!, perModel: true };
      }
    }
  }

  const fallbackKeyed =
    adj[opts.vendor.toLowerCase()] ?? adj[opts.modelType] ?? adj["default"];
  if (fallbackKeyed !== undefined)
    return { value: fallbackKeyed, perModel: false };
  return { value: opts.fallback, perModel: false };
}

export function resolvePriceAdjustment(opts: {
  adj: ProviderConfig["priceAdjustment"];
  model: string;
  vendor: string;
  modelType: string;
  fallback: number;
  modelMapping?: Record<string, string>;
}): number {
  return resolvePriceAdjustmentDetailed(opts).value;
}

/**
 * Cost + explicit markup, cap-EXEMPT. Used only when a per-model positive
 * priceAdjustment is set: the operator is deliberately pricing this one model at
 * cost * (1 + adj) regardless of canonical (e.g. a paid lane whose only market
 * comparison is below the target markup). Returns undefined when the adj is not a
 * per-model positive override, so the caller falls back to applyPriceAdjustment.
 */
export function applyMarkupOverride(
  cost: number,
  resolved: ResolvedAdjustment,
): number | undefined {
  if (!resolved.perModel || resolved.value <= 0) return undefined;
  return cost * (1 + resolved.value);
}

// Scalar applies to every model; a record is glob-keyed, first match wins, with
// "default" as the catch-all. Generic because the same shape carries numbers
// (profitMultiple, maxSellFraction) and booleans (forceUpstreamStream).
export function resolvePerModel(
  value: number | Record<string, number> | undefined,
  model: string,
  fallback: number,
): number;
export function resolvePerModel(
  value: boolean | Record<string, boolean> | undefined,
  model: string,
  fallback: boolean,
): boolean;
export function resolvePerModel(
  value: number | boolean | Record<string, number | boolean> | undefined,
  model: string,
  fallback: number | boolean,
): number | boolean {
  if (value === undefined) return fallback;
  if (typeof value === "number" || typeof value === "boolean") return value;
  const hit = Object.entries(value).find(([glob]) =>
    matchesAnyPattern(model, [glob]),
  );
  return hit?.[1] ?? value["default"] ?? fallback;
}
