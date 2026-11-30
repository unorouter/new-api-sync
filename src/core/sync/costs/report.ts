import type { RuntimeConfig } from "@core/config";
import type { VerdictStore } from "@core/infra/verdict-store";
import { ledgerFactorFor } from "@core/testing/probe-cost";
import { t } from "@server/i18n";

export type LedgerLine = {
  at: number;
  provider: string;
  source: string;
  cost: number;
  realCost?: number;
  billed: number;
};

export type CostRow = {
  key: string;
  labelled: number;
  real: number;
  runs: number;
  billed: number;
};

export type CostReport = {
  start: number;
  end: number;
  days: { day: string; lines: number }[];
  labelled: number;
  real: number;
  byProvider: CostRow[];
  byDay: CostRow[];
};

const DAY_SECONDS = 86_400;

const isLedgerLine = (v: unknown): v is LedgerLine =>
  typeof v === "object" &&
  v !== null &&
  "provider" in v &&
  "cost" in v &&
  typeof v.cost === "number";

/** Every ledger line in [start, end), one store object per UTC day. */
export async function loadLedger(
  store: VerdictStore,
  start: number,
  end: number,
): Promise<{ lines: LedgerLine[]; days: { day: string; lines: number }[] }> {
  const lines: LedgerLine[] = [];
  const days: { day: string; lines: number }[] = [];
  for (
    let at = Math.floor(start / DAY_SECONDS) * DAY_SECONDS;
    at < end;
    at += DAY_SECONDS
  ) {
    const day = new Date(at * 1000).toISOString().slice(0, 10);
    const text = await store.readText(`probe-cost/${day}.jsonl`);
    let count = 0;
    for (const raw of (text ?? "").split("\n")) {
      if (!raw.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!isLedgerLine(parsed) || parsed.at < start || parsed.at >= end)
        continue;
      lines.push(parsed);
      count++;
    }
    days.push({ day, lines: count });
  }
  return { lines, days };
}

function aggregate(
  lines: LedgerLine[],
  key: (l: LedgerLine) => string,
  real: (l: LedgerLine) => number,
): CostRow[] {
  const rows = new Map<string, CostRow>();
  for (const l of lines) {
    const k = key(l);
    const row = rows.get(k) ?? {
      key: k,
      labelled: 0,
      real: 0,
      runs: 0,
      billed: 0,
    };
    row.labelled += l.cost;
    row.real += real(l);
    row.runs++;
    row.billed += l.billed;
    rows.set(k, row);
  }
  return [...rows.values()];
}

/**
 * Probe spend from the ledger in real USD. A line written before the ledger kept
 * `realCost` is converted with today's factor, which is the backfill.
 */
export async function buildCostReport(
  config: RuntimeConfig,
  store: VerdictStore,
  window: { start: number; end: number },
): Promise<CostReport> {
  const factors = new Map(
    config.providers.map((p) => [p.name, ledgerFactorFor(p)]),
  );
  const real = (l: LedgerLine) =>
    l.realCost ?? l.cost * (factors.get(l.provider) ?? 1);
  const { lines, days } = await loadLedger(store, window.start, window.end);
  return {
    ...window,
    days,
    labelled: lines.reduce((a, l) => a + l.cost, 0),
    real: lines.reduce((a, l) => a + real(l), 0),
    byProvider: aggregate(lines, (l) => l.provider, real).sort(
      (a, b) => b.real - a.real,
    ),
    byDay: aggregate(
      lines,
      (l) => new Date(l.at * 1000).toISOString().slice(0, 10),
      real,
    ).sort((a, b) => a.key.localeCompare(b.key)),
  };
}

const usd = (n: number) => `$${n.toFixed(2)}`;

export function printCostReport(report: CostReport): void {
  // Days without a ledger would dilute the rate, so only covered days count.
  const spanDays = Math.max(1, report.days.filter((d) => d.lines > 0).length);
  const missing = report.days.filter((d) => d.lines === 0).map((d) => d.day);
  console.log(
    t("CLI.COSTS.TOTAL", {
      real: usd(report.real),
      labelled: usd(report.labelled),
      perDay: usd(report.real / spanDays),
      perMonth: usd((report.real / spanDays) * 30),
    }),
  );
  if (missing.length > 0)
    console.log(t("CLI.COSTS.MISSING_DAYS", { days: missing.join(", ") }));
  console.log(`\n${t("CLI.COSTS.BY_PROVIDER")}`);
  for (const r of report.byProvider)
    console.log(
      `  ${r.key.padEnd(12)} ${usd(r.real).padStart(9)}  ${t("CLI.COSTS.LABELLED")} ${usd(r.labelled).padStart(9)}  ${((r.real / (report.real || 1)) * 100).toFixed(0).padStart(3)}%  ${t("CLI.COSTS.RUNS", { runs: r.runs })}`,
    );
  console.log(`\n${t("CLI.COSTS.BY_DAY")}`);
  for (const r of report.byDay)
    console.log(`  ${r.key}  ${usd(r.real).padStart(9)}`);
}
