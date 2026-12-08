// Hidden prefix per lane: the system prompt probe sends the same text everywhere,
// so a lane's billed input over its model's zero is what its provider prepends.
// An offset many independent providers share is an account line (a CLI's fixed
// instructions); one only a single seller adds is a wrapper suspect.

import type { VerdictStore } from "@core/infra/verdict-store";
import { t } from "@server/i18n";
import {
  isAuthenticityFailFresh,
  PREFIX_PROBE_TTL_DAYS,
  prefixProbeEntries,
  type VerdictEntry,
} from "./verdict-cache";

export interface PrefixPolicy {
  /** Offsets below this are probe noise, never a prefix. */
  noiseFloor: number;
  /** Width of a cluster and the allowed spread of one lane across probes. */
  stableTolerance: number;
  /** Independent providers an offset needs before it counts as an account line. */
  minProviders: number;
  /** Ceiling over the largest allowed cluster; above it the lane hard fails. */
  ceilingMargin: number;
  /** Providers whose lanes are the vendor's own billing (the model's zero). */
  referenceProviders: string[];
  /** Leaked wrapper names that are account lines. */
  signatures: string[];
  /** Allowed offsets per model or family, added to the learned clusters. */
  clusters: Record<string, number[]>;
  /** Ceiling per model or family, overriding the learned one. */
  ceilings: Record<string, number>;
  /** Largest prefix we pay for: a marked lane above it keeps "-prefix" with no deduction. */
  absorbMax: number;
}

let policy: PrefixPolicy = {
  noiseFloor: 25,
  stableTolerance: 10,
  minProviders: 3,
  ceilingMargin: 1000,
  referenceProviders: [],
  signatures: [],
  clusters: {},
  ceilings: {},
  absorbMax: 500,
};

export function setPrefixPolicy(p?: Partial<PrefixPolicy>): void {
  policy = {
    noiseFloor: p?.noiseFloor ?? 25,
    stableTolerance: p?.stableTolerance ?? 10,
    minProviders: p?.minProviders ?? 3,
    ceilingMargin: p?.ceilingMargin ?? 1000,
    referenceProviders: p?.referenceProviders ?? [],
    signatures: (p?.signatures ?? []).map((s) => s.toLowerCase()),
    clusters: p?.clusters ?? {},
    ceilings: p?.ceilings ?? {},
    absorbMax: p?.absorbMax ?? 500,
  };
  learned = null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export const modelOf = (key: string): string =>
  (key.split("|").at(-1) ?? key).toLowerCase().replace(/[._]/g, "-");
export const familyOf = (model: string): string => model.split("-")[0] ?? model;
const providerOf = (key: string): string => key.split(/[/:|]/)[0] ?? key;

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)] ?? 0;
};

interface Lane {
  key: string;
  provider: string;
  model: string;
  wire: string;
  billed: number;
  spread: number;
  days: number;
  entry: VerdictEntry;
}

export interface OffsetCluster {
  offset: number;
  providers: string[];
  lanes: number;
  allowed: boolean;
}

export interface ModelClusters {
  model: string;
  wire: string;
  zero: number;
  zeroFrom: "reference" | "common";
  clusters: OffsetCluster[];
  ceiling: number | null;
}

// Values sorted ascending into groups no wider than the tolerance.
function group<T>(items: T[], value: (x: T) => number): T[][] {
  const sorted = [...items].sort((a, b) => value(a) - value(b));
  const out: T[][] = [];
  for (const it of sorted) {
    const last = out.at(-1);
    const first = last?.[0];
    if (
      last &&
      first !== undefined &&
      value(it) - value(first) <= policy.stableTolerance
    )
      last.push(it);
    else out.push([it]);
  }
  return out;
}

const fresh = (e: VerdictEntry): boolean =>
  !!e.prefixProbe &&
  Date.now() - Date.parse(e.prefixProbe.at) < PREFIX_PROBE_TTL_DAYS * DAY_MS;

function lanesOf(entries: VerdictEntry[]): Lane[] {
  return entries.filter(fresh).flatMap((e) => {
    const p = e.prefixProbe;
    if (!p) return [];
    const billed = (p.history ?? []).map((h) => h.billed);
    if (billed.length === 0) return [];
    return [
      {
        key: e.key,
        provider: providerOf(e.key),
        model: modelOf(e.key),
        wire: p.wire,
        billed: median(billed),
        spread: Math.max(...billed) - Math.min(...billed),
        days: new Set((p.history ?? []).map((h) => h.day)).size,
        entry: e,
      },
    ];
  });
}

function clustersFor(
  lanes: Lane[],
  zeroOf: (l: Lane) => number,
  name: string,
): OffsetCluster[] {
  const override = policy.clusters[name] ?? [];
  const learnedClusters = group(lanes, (l) => l.billed - zeroOf(l)).map((g) => {
    const providers = [...new Set(g.map((l) => l.provider))];
    const offset = median(g.map((l) => l.billed - zeroOf(l)));
    return {
      offset,
      providers,
      lanes: g.length,
      allowed:
        offset >= policy.noiseFloor && providers.length >= policy.minProviders,
    };
  });
  for (const offset of override)
    if (
      !learnedClusters.some(
        (c) => Math.abs(c.offset - offset) <= policy.stableTolerance,
      )
    )
      learnedClusters.push({ offset, providers: [], lanes: 0, allowed: true });
    else
      for (const c of learnedClusters)
        if (Math.abs(c.offset - offset) <= policy.stableTolerance)
          c.allowed = true;
  return learnedClusters.sort((a, b) => a.offset - b.offset);
}

interface Learned {
  byModel: Map<string, ModelClusters>;
  zeros: Map<string, number>;
  family: Map<string, OffsetCluster[]>;
}

let learned: Learned | null = null;

export function resetPrefixClusters(): void {
  learned = null;
}

function learn(): Learned {
  if (learned) return learned;
  const lanes = lanesOf(prefixProbeEntries());
  const byModelLanes = new Map<string, Lane[]>();
  for (const l of lanes) {
    const k = `${l.model}|${l.wire}`;
    const list = byModelLanes.get(k) ?? [];
    list.push(l);
    byModelLanes.set(k, list);
  }
  const zeros = new Map<string, number>();
  const byModel = new Map<string, ModelClusters>();
  for (const list of byModelLanes.values()) {
    const first = list[0];
    if (!first) continue;
    const k = `${first.model}|${first.wire}`;
    const ref = list.filter((l) =>
      policy.referenceProviders.includes(l.provider),
    );
    let zero: number;
    let zeroFrom: ModelClusters["zeroFrom"];
    if (ref.length > 0) {
      zero = median(ref.map((l) => l.billed));
      zeroFrom = "reference";
    } else {
      const groups = group(list, (l) => l.billed);
      const common =
        groups.sort(
          (a, b) =>
            new Set(b.map((l) => l.provider)).size -
              new Set(a.map((l) => l.provider)).size ||
            median(a.map((l) => l.billed)) - median(b.map((l) => l.billed)),
        )[0] ?? [];
      zero = median(common.map((l) => l.billed));
      zeroFrom = "common";
    }
    zeros.set(k, zero);
    byModel.set(k, {
      model: first.model,
      wire: first.wire,
      zero,
      zeroFrom,
      clusters: clustersFor(list, () => zero, first.model),
      ceiling: null,
    });
  }
  // A model with too few providers borrows its family's clusters.
  const family = new Map<string, OffsetCluster[]>();
  const famLanes = new Map<string, Lane[]>();
  for (const l of lanes) {
    const f = `${familyOf(l.model)}|${l.wire}`;
    const list = famLanes.get(f) ?? [];
    list.push(l);
    famLanes.set(f, list);
  }
  for (const [f, list] of famLanes)
    family.set(
      f,
      clustersFor(
        list,
        (l) => zeros.get(`${l.model}|${l.wire}`) ?? 0,
        familyOf(list[0]?.model ?? f),
      ),
    );
  for (const mc of byModel.values()) {
    const allowed = allowedFor(mc, family);
    const largest = allowed.length
      ? Math.max(...allowed.map((c) => c.offset))
      : null;
    mc.ceiling =
      policy.ceilings[mc.model] ??
      policy.ceilings[familyOf(mc.model)] ??
      (largest !== null || mc.zeroFrom === "reference"
        ? (largest ?? 0) + policy.ceilingMargin
        : null);
  }
  learned = { byModel, zeros, family };
  return learned;
}

function allowedFor(
  mc: ModelClusters,
  family: Map<string, OffsetCluster[]>,
): OffsetCluster[] {
  const own = mc.clusters.filter((c) => c.allowed);
  if (own.length > 0) return own;
  return (family.get(`${familyOf(mc.model)}|${mc.wire}`) ?? []).filter(
    (c) => c.allowed,
  );
}

export interface PrefixDecision {
  /** Set only when the lane may serve as "-prefix" and be deducted. */
  prefixTokens?: number;
  /** Why a measured offset was not marked, for the observe log. */
  reason?: string;
  /** Over the model's ceiling: an authenticity fail, not a prefix. */
  hardFail?: string;
  measured?: number;
}

/** A prefix is marked only on a genuine lane whose stable offset matches an
 *  account line shared by several independent providers. */
export function prefixDecisionFor(key: string): PrefixDecision {
  const l = learn();
  const lane = lanesOf(prefixProbeEntries()).find((x) => x.key === key);
  if (!lane) return {};
  const mc = l.byModel.get(`${lane.model}|${lane.wire}`);
  if (!mc) return {};
  const measured = lane.billed - mc.zero;
  if (measured < policy.noiseFloor) return {};
  const skip = (reason: string): PrefixDecision => ({ reason, measured });
  if (mc.ceiling !== null && measured > mc.ceiling)
    return {
      hardFail: `hidden prefix of ${measured} tokens above the ${mc.ceiling} ceiling for ${mc.model}`,
      measured,
    };
  const p = lane.entry.prefixProbe;
  if (!p) return {};
  if (lane.entry.authenticity !== "pass" || isAuthenticityFailFresh(lane.entry))
    return skip("authenticity not passed");
  if (p.state !== "followed") return skip(`system prompt probe ${p.state}`);
  if (lane.days < 2) return skip("offset not yet measured on two days");
  if (lane.spread > policy.stableTolerance)
    return skip(`wrapper suspect: offset varies by ${lane.spread} tokens`);
  const unknown = (p.leak ?? []).filter(
    (name) =>
      !policy.signatures.some(
        (sig) => name.includes(sig) || sig.includes(name),
      ),
  );
  if (unknown.length > 0)
    return skip(
      `wrapper suspect: leaked ${unknown.join(", ")} is no allowlisted account line`,
    );
  const match = allowedFor(mc, l.family).find(
    (c) => Math.abs(c.offset - measured) <= policy.stableTolerance,
  );
  if (!match)
    return skip(
      `wrapper suspect: offset ${measured} matches no account line shared by ${policy.minProviders} providers`,
    );
  // The Codex instructions run to thousands of tokens on every GPT request: such a
  // lane is still marked, but the gateway is told to deduct nothing.
  if (measured > policy.absorbMax)
    return {
      prefixTokens: 0,
      measured,
      reason: `prefix of ${measured} tokens above absorbMax ${policy.absorbMax}, marked without deduction`,
    };
  return { prefixTokens: measured, measured };
}

/** The lane's billed input over its model's zero, when both are measured. */
export function laneOffsetFor(key: string): number | null {
  const l = learn();
  const lane = lanesOf(prefixProbeEntries()).find((x) => x.key === key);
  if (!lane) return null;
  const mc = l.byModel.get(`${lane.model}|${lane.wire}`);
  return mc ? lane.billed - mc.zero : null;
}

export function prefixClusterReport(): ModelClusters[] {
  return [...learn().byModel.values()].sort((a, b) =>
    a.model.localeCompare(b.model),
  );
}

const CLUSTERS_OBJECT = "prefix-clusters.json";

/** Persists the learned clusters so the owner can review them between runs. */
export async function pushPrefixClusters(store: VerdictStore): Promise<void> {
  await store.writeText(
    CLUSTERS_OBJECT,
    JSON.stringify(prefixClusterReport()),
    "application/json",
  );
}

export function printPrefixClusterReport(
  report: ModelClusters[],
  modelGlob?: string,
): void {
  for (const mc of report) {
    if (modelGlob && !new RegExp(modelGlob.replace(/\*/g, ".*")).test(mc.model))
      continue;
    console.log(
      t("CORE.PREFIX.REPORT_MODEL", {
        model: mc.model,
        wire: mc.wire,
        zero: mc.zero,
        from: mc.zeroFrom,
        ceiling: mc.ceiling ?? "-",
      }),
    );
    for (const c of mc.clusters)
      console.log(
        t("CORE.PREFIX.REPORT_CLUSTER", {
          offset: c.offset,
          providers: c.providers.length,
          lanes: c.lanes,
          state: c.allowed ? "allowed" : "suspect",
          names: c.providers.join(", "),
        }),
      );
  }
}
