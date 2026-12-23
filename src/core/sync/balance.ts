import { DEFAULT_KEY_RENEW_WITHIN_DAYS } from "@core/catalog/constants/key-lifetime";
import { getConcurrencyGate } from "@core/infra/concurrency";
import { tryFetchJson } from "@core/infra/http";
import type { RuntimeConfig } from "@core/config";
import type { AnyProviderConfig } from "@core/validations/config";
import { ledgerFactorFor } from "@core/testing/probe-cost";
import { NewApiClient } from "@core/vendors/newapi/client";
import {
  daysUntilExpiry,
  listOpenRouterKeys,
} from "@core/vendors/openrouter/keys";
import { t } from "@server/i18n";
import { consola } from "consola";

export interface BalanceEntry {
  name: string;
  type: string;
  /** in the provider's own unit, yuan on most relays */
  balance: number | null;
  /** real dollars */
  usd: number | null;
  error?: string;
}

export interface KeyExpiryEntry {
  /** the openrouter block whose management key lists it */
  account: string;
  name: string;
  expiresAt: string | null;
  daysLeft: number | null;
  /** within the account's renewal window */
  expiringSoon: boolean;
}

export interface BalanceResult {
  target: BalanceEntry;
  providers: BalanceEntry[];
  /** real dollars */
  total: number;
  unavailable: number;
  keys: KeyExpiryEntry[];
  keyErrors: { account: string; error: string }[];
}

async function fetchOpenRouterBalance(
  baseUrl: string,
  apiKey: string,
): Promise<number | null> {
  const data = await tryFetchJson<{
    data?: { total_credits?: number; total_usage?: number };
  }>(`${baseUrl.replace(/\/$/, "")}/v1/credits`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const credits = data?.data?.total_credits;
  const usage = data?.data?.total_usage;
  return credits === undefined || usage === undefined ? null : credits - usage;
}

// The relay's account lives on its site (the catalog's origin), not the API
// host; the consumer balance is a decimal dollar string.
async function fetchPoolRelayBalance(
  catalogUrl: string,
  apiKey: string,
): Promise<number | null> {
  const data = await tryFetchJson<{
    balances?: { consumer_balance?: string | number };
  }>(`${new URL(catalogUrl).origin}/api/me`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const raw = data?.balances?.consumer_balance;
  const value = typeof raw === "string" ? Number(raw) : raw;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// The order book bills in whole micro-USDC; spendable funds are the available
// on-chain and fiat balances (held and pending amounts are not).
async function fetchOrderBookBalance(
  baseUrl: string,
  apiKey: string,
): Promise<number | null> {
  const data = await tryFetchJson<{
    usdc_available_usdc?: string | number;
    fiat_available_usdc?: string | number;
  }>(`${baseUrl.replace(/\/$/, "")}/v1/payments/balance`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const micro = (v: string | number | undefined) =>
    typeof v === "string" ? Number(v) : (v ?? Number.NaN);
  const usdc = micro(data?.usdc_available_usdc);
  const fiat = micro(data?.fiat_available_usdc);
  if (!Number.isFinite(usdc)) return null;
  return (usdc + (Number.isFinite(fiat) ? fiat : 0)) / 1e6;
}

async function providerBalance(
  provider: AnyProviderConfig,
): Promise<BalanceEntry> {
  const entry: BalanceEntry = {
    name: provider.name,
    type: provider.type,
    balance: null,
    usd: null,
  };
  try {
    switch (provider.type) {
      // a7 is a new-api fork; same /api/user/self quota endpoint and auth.
      case "a7":
      case "newapi": {
        entry.balance = await new NewApiClient(
          provider,
          provider.name,
        ).fetchBalance();
        break;
      }
      case "openrouter": {
        // /v1/credits answers 403 "Only management keys can fetch credits for an
        // account" to an inference key, so a provider that has a management key
        // must read its balance with that one or report none at all.
        entry.balance = await fetchOpenRouterBalance(
          provider.baseUrl,
          provider.managementKey ?? provider.apiKey ?? "",
        );
        break;
      }
      case "ih": {
        entry.balance = await fetchPoolRelayBalance(
          provider.catalogUrl,
          provider.apiKey,
        );
        break;
      }
      case "si": {
        entry.balance = await fetchOrderBookBalance(
          provider.baseUrl,
          provider.apiKey,
        );
        break;
      }
      default:
        // Keyless/free and fixed-cost providers expose no balance endpoint.
        break;
    }
  } catch (error) {
    entry.error = error instanceof Error ? error.message : String(error);
  }
  if (entry.balance !== null)
    entry.usd = entry.balance * ledgerFactorFor(provider);
  return entry;
}

// Every key an account mints expires, and an expired key 401s every channel it
// sits on, so the balance check lists what each management key holds.
async function checkOpenRouterKeys(
  config: RuntimeConfig,
): Promise<Pick<BalanceResult, "keys" | "keyErrors">> {
  const keys: KeyExpiryEntry[] = [];
  const keyErrors: BalanceResult["keyErrors"] = [];
  const seen = new Set<string>();
  const now = Date.now();
  for (const p of config.providers) {
    if (p.type !== "openrouter" || !p.managementKey) continue;
    if (seen.has(p.managementKey)) continue;
    seen.add(p.managementKey);
    const window = p.keyRenewWithinDays ?? DEFAULT_KEY_RENEW_WITHIN_DAYS;
    try {
      for (const k of await listOpenRouterKeys(p.baseUrl, p.managementKey)) {
        const daysLeft = daysUntilExpiry(k, now);
        keys.push({
          account: p.name,
          name: k.name ?? "",
          expiresAt: k.expires_at ?? null,
          daysLeft,
          expiringSoon: daysLeft !== null && daysLeft <= window,
        });
      }
    } catch (error) {
      keyErrors.push({
        account: p.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  keys.sort((a, b) => (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity));
  return { keys, keyErrors };
}

export async function checkBalances(
  config: RuntimeConfig,
): Promise<BalanceResult> {
  const gate = getConcurrencyGate();
  // Never asked: the scoped service token owns no account, and the gateway records
  // its refusal as a dead credential.
  const target: BalanceEntry = {
    name: t("CLI.BALANCE.TARGET"),
    type: "newapi",
    balance: null,
    usd: null,
  };
  const providers = await Promise.all(
    config.providers.map((p) => gate.run(p.name, () => providerBalance(p))),
  );

  let total = 0;
  let unavailable = 0;
  for (const entry of providers) {
    if (entry.usd === null) unavailable++;
    else total += entry.usd;
  }
  return {
    target,
    providers,
    total,
    unavailable,
    ...(await checkOpenRouterKeys(config)),
  };
}

const money = (value: number) => `$${value.toFixed(2)}`;

export function printBalanceSummary(
  result: BalanceResult,
  listKeys = false,
): void {
  const line = (entry: BalanceEntry) =>
    entry.error !== undefined
      ? t("CLI.BALANCE.ROW_ERROR", {
          name: entry.name,
          type: entry.type,
          error: entry.error,
        })
      : entry.usd === null
        ? t("CLI.BALANCE.ROW_NONE", { name: entry.name, type: entry.type })
        : t("CLI.BALANCE.ROW", {
            name: entry.name,
            type: entry.type,
            amount: money(entry.usd),
          });

  consola.info(t("CLI.BALANCE.HEADER"));
  consola.info(line(result.target));

  const withBalance = result.providers.filter((p) => p.usd !== null);
  const without = result.providers.filter((p) => p.usd === null);
  withBalance.sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0));

  for (const entry of withBalance) consola.info(line(entry));
  for (const entry of without)
    if (entry.error !== undefined) consola.warn(line(entry));

  consola.info(
    t("CLI.BALANCE.TOTAL", {
      amount: money(result.total),
      counted: withBalance.length,
      skipped: result.unavailable,
    }),
  );

  if (!listKeys) return;
  if (result.keys.length === 0 && result.keyErrors.length === 0) return;
  consola.info(t("CLI.BALANCE.KEYS_HEADER", { count: result.keys.length }));
  for (const k of result.keys) {
    const params = {
      account: k.account,
      name: k.name,
      date: k.expiresAt?.slice(0, 16).replace("T", " ") ?? "",
      days: k.daysLeft?.toFixed(1) ?? "",
    };
    if (k.daysLeft === null)
      consola.info(t("CLI.BALANCE.KEY_NO_EXPIRY", params));
    else if (k.expiringSoon)
      consola.warn(t("CLI.BALANCE.KEY_EXPIRING", params));
    else consola.info(t("CLI.BALANCE.KEY_ROW", params));
  }
  const soon = result.keys.filter((k) => k.expiringSoon).length;
  const next = result.keys.find((k) => k.daysLeft !== null && !k.expiringSoon);
  consola.info(
    t("CLI.BALANCE.KEYS_TOTAL", {
      soon,
      total: result.keys.length,
      next: next?.expiresAt?.slice(0, 10) ?? "",
    }),
  );
  for (const e of result.keyErrors)
    consola.warn(t("CLI.BALANCE.KEYS_ERROR", e));
}
