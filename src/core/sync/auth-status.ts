import type { ApplyError, Channel, SyncDiff } from "@core/types";
import { t } from "@server/i18n";
import { consola } from "consola";
import {
  sanitizeGroupName,
  spliceGroupLabel,
} from "@core/catalog/constants/patterns";
import {
  authDisabledKeys,
  clearAuthDisabled,
  getVerdict,
  markAuthDisabled,
  isAuthenticityFailFresh,
  verdictEntries,
  type VerdictEntry,
} from "@core/testing/verdict-cache";

export const STATUS_AUTH_DISABLED = 2;

// The gateway's scheduled test re-enables a status 3 channel on its own once it
// answers again, whatever the sync learned about it, so a lane failing
// authenticity that this run keeps (a filtered run deletes nothing, an a7 lane
// the walk did not reach is kept) goes to status 2, which only the sync undoes.

/** Exposed name plus its upstream id, the two names a lane key may carry. */
function laneModels(channel: Channel): string[] {
  const exposed = channel.models.split(",")[0]?.trim();
  if (!exposed) return [];
  const upstream = mappingOf(channel)[exposed];
  return typeof upstream === "string" && upstream !== exposed
    ? [exposed, upstream]
    : [exposed];
}

export interface LaneKeyIndex {
  byProvider: Map<string, VerdictEntry[]>;
}

export function buildLaneKeyIndex(): LaneKeyIndex {
  const byProvider = new Map<string, VerdictEntry[]>();
  for (const e of verdictEntries()) {
    const cut = Math.min(
      ...["/", ":"].map((c) => e.key.indexOf(c)).filter((i) => i > 0),
    );
    if (!Number.isFinite(cut)) continue;
    const provider = e.key.slice(0, cut);
    const list = byProvider.get(provider) ?? [];
    list.push(e);
    byProvider.set(provider, list);
  }
  return { byProvider };
}

/** Verdict keys of the lane a channel sells, matched the way the runner names them. */
export function laneKeysOf(
  channel: Channel,
  index: LaneKeyIndex,
  groupMapping: Record<string, string>,
): string[] {
  const tag = channel.tag;
  if (!tag) return [];
  const models = new Set(laneModels(channel).map((m) => m.toLowerCase()));
  if (models.size === 0) return [];
  const out: string[] = [];
  for (const e of index.byProvider.get(tag) ?? []) {
    const cut = e.key.lastIndexOf("|");
    if (cut < 0 || !models.has(e.key.slice(cut + 1).toLowerCase())) continue;
    const lane = e.key.slice(0, cut);
    if (lane.startsWith(`${tag}:`)) {
      // Marketplace merchant lane `<provider>:<merchant>|<model>`: the channel
      // group ends with the merchant id, then the exposed model (as reverify reads it).
      if (merchantOf(channel) === lane.slice(tag.length + 1)) out.push(e.key);
      continue;
    }
    // Relay lane `<provider>/<group>/<maker>|<model>`.
    const parts = lane.split("/");
    if (parts.length < 3) continue;
    const group = parts.slice(1, -1).join("/");
    const base = sanitizeGroupName(
      `${spliceGroupLabel(group, tag, groupMapping)}-${tag}`,
    );
    if (new RegExp(`^${escapeRegExp(base)}(-\\d+)?-`).test(channel.name))
      out.push(e.key);
  }
  return out;
}

export function freshAuthFailKey(
  channel: Channel,
  index: LaneKeyIndex,
  groupMapping: Record<string, string>,
): string | undefined {
  return laneKeysOf(channel, index, groupMapping).find((k) =>
    isAuthenticityFailFresh(getVerdict(k)),
  );
}

function merchantOf(channel: Channel): string | undefined {
  const exposed = channel.models.split(",")[0]?.trim().toLowerCase();
  if (!exposed) return undefined;
  const suffix = `-${sanitizeGroupName(exposed)}`;
  if (!channel.group.endsWith(suffix)) return undefined;
  return /(\d+)$/.exec(channel.group.slice(0, -suffix.length))?.[1];
}

/** Keys that hold the sync's own status 2 marker for this channel. */
export const syncAuthDisabledKeys = (channel: Channel): string[] =>
  authDisabledKeys(channel.name);

function mappingOf(channel: Channel): Record<string, unknown> {
  if (!channel.model_mapping) return {};
  try {
    const parsed: unknown = JSON.parse(channel.model_mapping);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? Object.fromEntries(Object.entries(parsed))
      : {};
  } catch {
    return {};
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Stamps the markers of the status changes that applied, so a restore knows the 2 is the sync's. */
export function recordAuthStatus(diff: SyncDiff, errors: ApplyError[]): void {
  const failed = new Set(
    errors.filter((e) => e.phase === "channels").map((e) => e.key),
  );
  for (const d of diff.authStatus?.disable ?? []) {
    if (failed.has(d.channel)) continue;
    markAuthDisabled(d.key, d.channel);
    consola.warn(
      t("CORE.SYNC.AUTH_DISABLED", { channel: d.channel, key: d.key }),
    );
  }
  for (const r of diff.authStatus?.restore ?? []) {
    if (failed.has(r.channel)) continue;
    for (const k of r.keys) clearAuthDisabled(k);
    consola.info(t("CORE.SYNC.AUTH_RESTORED", { channel: r.channel }));
  }
  // A full run deletes a failed lane and recreates it at 1 once it passes, which
  // leaves its marker behind, and a stale marker would let a later 2 set by hand
  // pass for the sync's own and be restored.
  for (const op of diff.channels) {
    if (op.type === "update" || failed.has(op.key)) continue;
    for (const k of authDisabledKeys(op.key)) clearAuthDisabled(k);
  }
}
