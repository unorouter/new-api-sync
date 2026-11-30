import type { RuntimeConfig } from "@core/config";
import { logsDir } from "@core/infra/paths";
import type { VerdictStore } from "@core/infra/verdict-store";
import {
  QUOTA_PER_USD,
  fetchUpstreamConsumeLogs,
} from "@core/sync/reconcile/upstream-logs";
import { ledgerFactorFor } from "@core/testing/probe-cost";
import {
  getVerdict,
  isAuthenticityFailPermanent,
  loadVerdictCache,
} from "@core/testing/verdict-cache";
import type {
  A7ProviderConfig,
  ProviderConfig,
} from "@core/validations/config";
import { marketplaceHeaders } from "@core/vendors/a7/marketplace";
import { NewApiClient } from "@core/vendors/newapi/client";
import {
  makeClientContext,
  type ClientContext,
} from "@core/vendors/newapi/context";
import { t } from "@server/i18n";
import { consola } from "consola";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The relay log API stops at 10,000 rows per query, so a day is read in slices
// small enough that a busy account never reaches it.
const SLICE_SECONDS = 300;
const DAY_SECONDS = 86_400;

type ProbeRow = {
  token: string;
  model: string;
  quota: number;
  prompt: number;
  completion: number;
};

export type BreakdownRow = {
  key: string;
  real: number;
  requests: number;
  avgPrompt: number;
  avgCompletion: number;
};

export type CostBreakdown = {
  provider: string;
  day: string;
  probeIds: number;
  matched: number;
  real: number;
  byVerdict: BreakdownRow[];
  byModel: BreakdownRow[];
  bySeller: BreakdownRow[];
  byLane: BreakdownRow[];
  requestsPerLane: { median: number; p90: number; max: number };
};

type BreakdownProvider = A7ProviderConfig | ProviderConfig;

const isBreakdownProvider = (
  p: RuntimeConfig["providers"][number],
): p is BreakdownProvider => p.type === "a7" || p.type === "newapi";

function contextFor(p: BreakdownProvider): ClientContext {
  if (p.type === "a7")
    return makeClientContext(
      p.baseUrl.replace(/\/$/, ""),
      marketplaceHeaders(p),
      p.name,
    );
  return new NewApiClient(p, p.name).ctx;
}

async function probeIdsFor(
  store: VerdictStore,
  day: string,
  host: string,
): Promise<Set<string>> {
  const ids = new Set<string>();
  const text = (await store.readText(`reconcile/probe-ids/${day}.jsonl`)) ?? "";
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    try {
      const line: unknown = JSON.parse(raw);
      if (
        typeof line === "object" &&
        line !== null &&
        "id" in line &&
        "label" in line &&
        typeof line.id === "string" &&
        line.label === host
      )
        ids.add(line.id);
    } catch {
      // A torn line from a killed writer.
    }
  }
  return ids;
}

/**
 * One day of a relay's probe spend by verdict, model, seller and lane: the stored
 * probe ids joined to the relay's own consume log. Checkpointed per slice in
 * logs/, so an interrupted walk resumes where it stopped.
 */
export async function buildCostBreakdown(
  config: RuntimeConfig,
  store: VerdictStore,
  providerName: string,
  day: string,
): Promise<CostBreakdown> {
  const p = config.providers.find((x) => x.name === providerName);
  if (!p || !isBreakdownProvider(p))
    throw new Error(
      t("CLI.COSTS.UNSUPPORTED_PROVIDER", { provider: providerName }),
    );
  const host = new URL(p.baseUrl).host;
  const ids = await probeIdsFor(store, day, host);
  await loadVerdictCache(store);
  const ctx = contextFor(p);
  const start = Date.parse(`${day}T00:00:00Z`) / 1000;
  const end = start + DAY_SECONDS;

  mkdirSync(logsDir(), { recursive: true });
  const checkpoint = join(
    logsDir(),
    `cost-breakdown-${providerName}-${day}.json`,
  );
  let state: { slices: number; rows: ProbeRow[] } = { slices: 0, rows: [] };
  if (existsSync(checkpoint))
    state = JSON.parse(readFileSync(checkpoint, "utf8"));
  const total = DAY_SECONDS / SLICE_SECONDS;
  for (let i = state.slices; i < total; i++) {
    const a = start + i * SLICE_SECONDS;
    const res = await fetchUpstreamConsumeLogs(ctx, {
      start: a,
      end: a + SLICE_SECONDS,
    });
    if (res.status.status !== "ok" || res.incomplete)
      consola.warn(
        t("CLI.COSTS.SLICE_PARTIAL", {
          provider: providerName,
          slice: i + 1,
          total,
        }),
      );
    for (const r of res.rows)
      if (r.request_id && ids.has(r.request_id))
        state.rows.push({
          token: r.token_name,
          model: r.model_name,
          quota: r.quota,
          prompt: r.prompt_tokens,
          completion: r.completion_tokens,
        });
    state.slices = i + 1;
    if (state.slices % 12 === 0 || state.slices === total) {
      writeFileSync(checkpoint, JSON.stringify(state));
      consola.info(
        t("CLI.COSTS.SLICE_PROGRESS", {
          provider: providerName,
          slice: state.slices,
          total,
        }),
      );
    }
  }

  const factor = ledgerFactorFor(p);
  const real = (q: number) => (q / QUOTA_PER_USD) * factor;
  // a7 lane tokens are named <merchant>-<model>; a relay lane is its group token.
  const sellerOf = (row: ProbeRow) =>
    p.type === "a7" ? (row.token.split("-")[0] ?? row.token) : row.token;
  const verdictOf = (row: ProbeRow) => {
    const key =
      p.type === "a7"
        ? `${p.name}:${sellerOf(row)}|${row.model}`
        : `${p.name}|${row.model}`;
    const e = getVerdict(key);
    if (!e) return "no verdict";
    if (e.authenticity === "fail")
      return isAuthenticityFailPermanent(e) ? "fail permanent" : "fail";
    if (e.authenticity === "pass") return "pass";
    return e.failedAt ? "functional fail" : "other";
  };
  const group = (key: (r: ProbeRow) => string): BreakdownRow[] => {
    const m = new Map<
      string,
      { real: number; n: number; p: number; c: number }
    >();
    for (const r of state.rows) {
      const k = key(r);
      const e = m.get(k) ?? { real: 0, n: 0, p: 0, c: 0 };
      e.real += real(r.quota);
      e.n++;
      e.p += r.prompt;
      e.c += r.completion;
      m.set(k, e);
    }
    return [...m]
      .map(([k, v]) => ({
        key: k,
        real: v.real,
        requests: v.n,
        avgPrompt: Math.round(v.p / v.n),
        avgCompletion: Math.round(v.c / v.n),
      }))
      .sort((a, b) => b.real - a.real);
  };
  const byLane = group((r) => `${sellerOf(r)} ${r.model}`);
  const perLane = byLane.map((r) => r.requests).sort((a, b) => a - b);
  const pick = (q: number) =>
    perLane[Math.min(perLane.length - 1, Math.floor(perLane.length * q))] ?? 0;
  return {
    provider: providerName,
    day,
    probeIds: ids.size,
    matched: state.rows.length,
    real: state.rows.reduce((a, r) => a + real(r.quota), 0),
    byVerdict: group(verdictOf),
    byModel: group((r) => r.model),
    bySeller: group(sellerOf),
    byLane,
    requestsPerLane: {
      median: pick(0.5),
      p90: pick(0.9),
      max: perLane.at(-1) ?? 0,
    },
  };
}

export function printCostBreakdown(b: CostBreakdown, top: number): void {
  const line = (r: BreakdownRow) =>
    `  ${r.key.padEnd(36)} $${r.real.toFixed(2).padStart(7)} ${((r.real / (b.real || 1)) * 100).toFixed(1).padStart(5)}%  ${String(r.requests).padStart(6)}  $${((r.real / r.requests) * 1000).toFixed(2)}/1k  ${t("CLI.COSTS.AVG_TOKENS", { prompt: r.avgPrompt, completion: r.avgCompletion })}`;
  console.log(
    t("CLI.COSTS.BREAKDOWN_TOTAL", {
      provider: b.provider,
      day: b.day,
      real: `$${b.real.toFixed(2)}`,
      matched: b.matched,
      ids: b.probeIds,
      lanes: b.byLane.length,
    }),
  );
  console.log(`\n${t("CLI.COSTS.BY_VERDICT")}`);
  b.byVerdict.forEach((r) => console.log(line(r)));
  console.log(`\n${t("CLI.COSTS.BY_MODEL_MOST")}`);
  b.byModel.slice(0, top).forEach((r) => console.log(line(r)));
  console.log(`\n${t("CLI.COSTS.BY_MODEL_LEAST")}`);
  b.byModel.slice(-Math.min(top, 8)).forEach((r) => console.log(line(r)));
  console.log(`\n${t("CLI.COSTS.BY_SELLER")}`);
  b.bySeller.slice(0, top).forEach((r) => console.log(line(r)));
  console.log(`\n${t("CLI.COSTS.BY_LANE")}`);
  b.byLane.slice(0, top).forEach((r) => console.log(line(r)));
  console.log(`\n${t("CLI.COSTS.PER_LANE", b.requestsPerLane)}`);
}
