import { fetchJsonResult } from "@core/infra/http";

const QUOTA_PER_USD = 500000;
export const DEFAULT_FREE_LANE_KEY_CAP_USD = 2;

export interface KeySpend {
  unlimited: boolean;
  remainingUsd?: number;
}

interface TokenUsage {
  data?: { unlimited_quota?: boolean; total_available?: number };
}

interface Subscription {
  hard_limit_usd?: number;
}

/**
 * What a relay key may still spend, from the new-api token usage route, else the
 * OpenAI billing route (which a new-api relay answers with the wallet when the
 * key itself is unlimited). Undefined when neither route exists, as on vendor APIs.
 */
export async function readKeySpend(
  baseUrl: string,
  apiKey: string,
): Promise<KeySpend | undefined> {
  const origin = new URL(baseUrl).origin;
  const headers = { Authorization: `Bearer ${apiKey}` };
  const usage = await fetchJsonResult<TokenUsage>(
    `${origin}/api/usage/token/`,
    { headers, timeoutMs: 15000 },
  );
  const data = usage.ok ? usage.data?.data : undefined;
  if (
    data &&
    (data.unlimited_quota !== undefined || data.total_available !== undefined)
  )
    return data.unlimited_quota
      ? { unlimited: true }
      : {
          unlimited: false,
          remainingUsd: (data.total_available ?? 0) / QUOTA_PER_USD,
        };
  const sub = await fetchJsonResult<Subscription>(
    `${origin}/v1/dashboard/billing/subscription`,
    { headers, timeoutMs: 15000 },
  );
  if (sub.ok && typeof sub.data?.hard_limit_usd === "number")
    return { unlimited: false, remainingUsd: sub.data.hard_limit_usd };
  return undefined;
}

/** A key that may spend more than the cap must not carry free lanes. */
export function exceedsFreeLaneCap(
  spend: KeySpend | undefined,
  capUsd: number,
): boolean {
  if (!spend) return false;
  return spend.unlimited || (spend.remainingUsd ?? 0) > capUsd;
}
