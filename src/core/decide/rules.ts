import { matchesAnyPattern } from "@core/catalog/constants/patterns";
import type { RuntimeConfig } from "@core/config";
import type { DecisionRule } from "@core/validations/config";
import YAML from "yaml";

export type RuleMatch = DecisionRule["match"];

export interface Rule {
  source: "rules" | "blacklist" | "minMargin" | "profitMultiple";
  /** As written in config, so a report line can be searched there. */
  label: string;
  match: RuleMatch;
  /** A blacklist entry keeps its own matcher: bare text is a substring there. */
  legacyBlock?: string;
  block?: boolean;
  margin?: number;
  reason?: string;
}

const describe = (match: RuleMatch): string =>
  Object.entries(match)
    .map(([key, value]) => `${key} ${value}`)
    .join(", ");

const scopeOf = (entry: string): string =>
  entry.includes("/") ? entry.slice(0, entry.indexOf("/")).toLowerCase() : "";

// A comment explains the entries below it, up to the next comment or another provider's entry.
export function blacklistReasons(configText: string): Map<string, string> {
  const reasons = new Map<string, string>();
  const list = YAML.parseDocument(configText).get("blacklist");
  if (!YAML.isSeq(list)) return reasons;
  let above: { text: string; scope: string } | undefined;
  for (const [i, item] of list.items.entries()) {
    if (!YAML.isScalar(item) || typeof item.value !== "string") continue;
    const scope = scopeOf(item.value);
    const comment =
      item.commentBefore ?? (i === 0 ? list.commentBefore : undefined);
    if (comment) above = { text: comment, scope };
    else if (above?.scope !== scope) above = undefined;
    const reason = item.comment ?? above?.text;
    if (reason) reasons.set(item.value, reason.replace(/\s+/g, " ").trim());
  }
  return reasons;
}

function marginRules(
  source: "minMargin" | "profitMultiple",
  provider: string,
  value: number | Record<string, number> | undefined,
): Rule[] {
  if (value === undefined) return [];
  const byModel = typeof value === "number" ? { default: value } : value;
  return Object.entries(byModel)
    .sort(([a], [b]) => Number(a === "default") - Number(b === "default"))
    .map(([model, margin]) => ({
      source,
      label: `${provider} ${source} ${model}`,
      match: model === "default" ? { provider } : { provider, model },
      margin,
    }));
}

/** Every "do not sell" and margin setting as one ordered list, first match wins. */
export function compileRules(
  config: RuntimeConfig,
  reasons: Map<string, string>,
): Rule[] {
  const own: Rule[] = (config.rules ?? []).map((r) => ({
    source: "rules",
    label: describe(r.match),
    ...r,
  }));
  const blocks: Rule[] = config.blacklist.map((entry) => ({
    source: "blacklist",
    label: entry,
    match: {},
    legacyBlock: entry,
    block: true,
    reason: reasons.get(entry),
  }));
  const margins = config.providers.flatMap((p) => [
    ...marginRules(
      "minMargin",
      p.name,
      "minMargin" in p ? p.minMargin : undefined,
    ),
    ...marginRules(
      "profitMultiple",
      p.name,
      "profitMultiple" in p ? p.profitMultiple : undefined,
    ),
  ]);
  return [...own, ...blocks, ...margins];
}

export interface LaneFacts {
  provider: string;
  /** Names the provider's filters see: upstream ids, or the published name on marketplaces. */
  models: string[];
  /** Names the lane is sold under. */
  published: string[];
  /** Upstream group, seller or pool label. */
  group: string;
}

export function matches(
  match: RuleMatch,
  lane: LaneFacts,
  names: string[],
): boolean {
  return (
    (match.provider === undefined ||
      matchesAnyPattern(lane.provider, [match.provider])) &&
    (match.group === undefined ||
      matchesAnyPattern(lane.group, [match.group])) &&
    (match.model === undefined ||
      names.some((m) => matchesAnyPattern(m, [match.model ?? ""])))
  );
}
