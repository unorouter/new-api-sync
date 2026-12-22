import { fetchJson, fetchJsonResult, tryFetchJson } from "@core/infra/http";
import { throwIfRunAborted } from "@core/infra/abort";
import { getConcurrencyGate } from "@core/infra/concurrency";
import {
  getLaneKey,
  flushLaneKeys,
  pruneLaneKeys,
  putLaneKey,
} from "@core/infra/lane-keys";
import type { GroupInfo } from "@core/types";
import { PAGINATION } from "@core/types";
import { t } from "@server/i18n";
import { consola } from "consola";
import type { ClientContext } from "./context";
import {
  awaitTokenThrottle,
  clearTokenThrottle,
  noteTokenThrottle,
} from "./token-throttle";
import type { TokenListResponse, UpstreamToken } from "./types";
import pLimit from "p-limit";

const PS = PAGINATION.DEFAULT_PAGE_SIZE;
const extractTokens = (data: TokenListResponse): UpstreamToken[] =>
  Array.isArray(data.data)
    ? data.data
    : (data.data?.items ?? data.data?.data ?? []);

export async function listTokens(ctx: ClientContext): Promise<UpstreamToken[]> {
  const allTokens: UpstreamToken[] = [];
  let page = PAGINATION.START_PAGE_ZERO;
  while (true) {
    const data = await fetchJson<TokenListResponse>(
      `${ctx.baseUrl}/api/token/?p=${page}&page_size=${PS}`,
      { headers: ctx.headers, timeoutMs: 30_000, retry: 3, retryDelayMs: 2000 },
    );
    if (!data.success) {
      const detail = data.message ? ` (${data.message})` : "";
      throw new Error(t("ERROR.NEWAPI_TOKEN_LIST_API_FAILED", { detail }));
    }
    const tokens = extractTokens(data);
    allTokens.push(...tokens);
    if (tokens.length < PS) break;
    page++;
  }
  return allTokens;
}

interface TokenCreateResponse {
  success: boolean;
  message?: string;
  // Some forks answer the bare key string instead of an object.
  data?: { key?: string } | string;
}

// null is "the relay refused for rate, ask again": the cooldown is armed, and the
// next call waits it out or gives up when the run's wait budget is spent.
async function postToken(
  ctx: ClientContext,
  body: Record<string, unknown>,
): Promise<Awaited<
  ReturnType<typeof fetchJsonResult<TokenCreateResponse>>
> | null> {
  if (!(await awaitTokenThrottle(ctx.baseUrl))) return null;
  const result = await fetchJsonResult<TokenCreateResponse>(
    `${ctx.baseUrl}/api/token/`,
    {
      method: "POST",
      headers: ctx.headers,
      body,
      retry: 4,
      retryDelayMs: 4000,
    },
  );
  if (!result.ok && result.status === 429) {
    noteTokenThrottle(ctx.baseUrl, result.retryAfterMs);
    return null;
  }
  return result;
}

export async function createToken(
  ctx: ClientContext,
  name: string,
  group: string,
): Promise<{ ok: boolean; key?: string }> {
  const body = {
    name,
    group,
    expired_time: -1,
    unlimited_quota: true,
    model_limits_enabled: false,
  };
  // New-api rate-limits token writes too, per account. A refused create waits
  // out the shared cooldown and is sent again: returning here lost the token that
  // happened to meet the 429, and with it the lane.
  let result = await postToken(ctx, body);
  for (let again = 0; again < 2 && result === null; again++)
    result = await postToken(ctx, body);
  if (result === null) return { ok: false };
  const data = result.ok ? result.data : undefined;
  if (!data?.success) {
    consola.warn(
      t("CORE.NEWAPI.TOKEN_CREATE_FAILED", {
        name: ctx.name,
        group,
        message: data?.message ?? "unknown",
      }),
    );
    return { ok: false };
  }
  clearTokenThrottle(ctx.baseUrl);
  // Some forks (ephone, olx1) return the full key only here and mask it on later reads.
  const key = typeof data.data === "string" ? data.data : data.data?.key;
  return { ok: true, key };
}

export async function getTokenFullKey(
  ctx: ClientContext,
  id: number,
): Promise<string | null> {
  // Per-token endpoint is rate-limited; prefer getTokenFullKeysBatch. A refusal
  // is asked again after the cooldown: one try per token left a lane unkeyed for
  // the whole run whenever its single call met the limit.
  for (let round = 0; round < REVEAL_ROUNDS; round++) {
    if (!(await awaitTokenThrottle(ctx.baseUrl))) return null;
    const result = await fetchJsonResult<{
      success: boolean;
      data?: { key: string };
    }>(`${ctx.baseUrl}/api/token/${id}/key`, {
      method: "POST",
      headers: ctx.headers,
    });
    if (!result.ok) {
      if (result.status === 429)
        noteTokenThrottle(ctx.baseUrl, result.retryAfterMs);
      else if (!isTransientStatus(result.status)) return null;
      else await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    const key = result.data.success ? result.data.data?.key : undefined;
    if (key) clearTokenThrottle(ctx.baseUrl);
    return key ?? null;
  }
  return null;
}

const TOKEN_BATCH_MAX = 100;
// Tries per reveal once the relay refuses for rate. The in-call retry ladder is
// off on these routes: three quick retries inside a throttled window are three
// more strikes against the account, and the shared cooldown does the waiting.
const REVEAL_ROUNDS = 4;

// No status is a network fault; both are worth another round, a 4xx is not.
function isTransientStatus(status: number | undefined): boolean {
  return status === undefined || status >= 500;
}

/**
 * Bulk-reveal full keys for up to 100 tokens per call via /api/token/batch/keys.
 * Avoids the per-token rate-limit on /api/token/{id}/key. The batch route is a
 * fork extension; stock relays (fishx) lack it, so ids it doesn't answer for
 * fall back to the per-token endpoint.
 */
export async function getTokenFullKeysBatch(
  ctx: ClientContext,
  ids: number[],
): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  for (let i = 0; i < ids.length; i += TOKEN_BATCH_MAX) {
    const batch = ids.slice(i, i + TOKEN_BATCH_MAX);
    for (let round = 0; round < REVEAL_ROUNDS; round++) {
      if (!(await awaitTokenThrottle(ctx.baseUrl))) break;
      const response = await fetchJsonResult<{
        success: boolean;
        data?: { keys?: Record<string, string> };
      }>(`${ctx.baseUrl}/api/token/batch/keys`, {
        method: "POST",
        headers: ctx.headers,
        body: { ids: batch },
      });
      if (!response.ok) {
        if (response.status === 429)
          noteTokenThrottle(ctx.baseUrl, response.retryAfterMs);
        else if (!isTransientStatus(response.status)) break;
        else await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      const keys = response.data.success ? response.data.data?.keys : undefined;
      if (!keys) break;
      clearTokenThrottle(ctx.baseUrl);
      for (const [k, v] of Object.entries(keys)) {
        const id = Number(k);
        if (Number.isFinite(id) && v) result.set(id, v);
      }
      break;
    }
  }
  for (const id of ids) {
    if (result.has(id)) continue;
    const key = await getTokenFullKey(ctx, id);
    if (key) result.set(id, key);
  }
  return result;
}

export async function findTokenByKey(
  ctx: ClientContext,
  fullKey: string,
): Promise<UpstreamToken | null> {
  const bare = fullKey.replace(/^sk-/, "");
  const data = await tryFetchJson<TokenListResponse>(
    `${ctx.baseUrl}/api/token/search?token=${encodeURIComponent(bare)}&p=0&page_size=10`,
    { headers: ctx.headers },
  );
  if (!data?.success) return null;
  const head = bare.slice(0, 4),
    tail = bare.slice(-4);
  return (
    extractTokens(data).find(
      (t) => t.key.startsWith(head) && t.key.endsWith(tail),
    ) ?? null
  );
}

/**
 * Refresh the GUEST token's model_limits through the sync-only route.
 *
 * The old path (search by key, then PUT the whole token) needs UserAuth, which
 * the service credential does not have: every cluster run 401'd and returned
 * SKIPPED without a word, so the guest allowlist silently drifted behind the
 * free catalogue. This route takes the key, writes one column, and is refused
 * for any other caller.
 */
export async function updateGuestTokenModelLimits(
  ctx: ClientContext,
  guestKey: string,
  modelLimits: string,
): Promise<boolean> {
  if (!(await ctx.caps()).syncRoutes) {
    // Vanilla new-api: the standard update route, which needs the token's owner
    // (the admin PAT the sync holds there).
    const token = await findTokenByKey(ctx, guestKey);
    if (!token) {
      consola.warn(t("CORE.NEWAPI.GUEST_TOKEN_NOT_FOUND", { name: ctx.name }));
      return false;
    }
    const updated = await tryFetchJson<{ success: boolean }>(
      `${ctx.baseUrl}/api/token/`,
      {
        method: "PUT",
        headers: ctx.headers,
        body: {
          ...token,
          model_limits_enabled: true,
          model_limits: modelLimits,
        },
      },
    );
    return updated?.success ?? false;
  }
  const data = await tryFetchJson<{ success: boolean; message?: string }>(
    `${ctx.baseUrl}/api/token/guest-model-limits`,
    {
      method: "PUT",
      headers: ctx.headers,
      body: { key: guestKey, model_limits: modelLimits },
    },
  );
  return data?.success ?? false;
}

export async function deleteToken(
  ctx: ClientContext,
  id: number,
): Promise<boolean> {
  const data = await tryFetchJson<{ success: boolean }>(
    `${ctx.baseUrl}/api/token/${id}`,
    { method: "DELETE", headers: ctx.headers },
  );
  return data?.success ?? false;
}

export async function ensureTokens(
  ctx: ClientContext,
  groups: GroupInfo[],
  prefix: string,
  options?: { skipCleanup?: boolean; evict?: Set<string> },
): Promise<{
  tokens: Record<string, string>;
  created: number;
  existing: number;
  deleted: number;
}> {
  const result: Record<string, string> = {};
  let created = 0,
    existing = 0,
    deleted = 0;
  const existingTokens = await listTokens(ctx);
  // Long group names cut to one token name, so the group has to match too: by name
  // alone every such lane got the last one's key and was billed at that group's price.
  const ownToken = (
    tokens: UpstreamToken[],
    tokenName: string,
    group: string,
  ): UpstreamToken | undefined =>
    tokens.find((tk) => tk.name === tokenName && (tk.group || group) === group);
  pruneLaneKeys(ctx.name, new Set(existingTokens.map((t) => t.id)));

  const suffix = `-${prefix}`;
  const encoder = new TextEncoder();
  const suffixBytes = encoder.encode(suffix).length;
  const tokenNameForGroup = (groupName: string) => {
    const maxBytes = 30 - suffixBytes;
    if (encoder.encode(groupName).length <= maxBytes)
      return `${groupName}${suffix}`;
    let truncated = "",
      usedBytes = 0;
    for (const char of groupName) {
      const charBytes = encoder.encode(char).length;
      if (usedBytes + charBytes > maxBytes) break;
      truncated += char;
      usedBytes += charBytes;
    }
    return `${truncated}${suffix}`;
  };
  const desiredTokenNames = new Set(
    groups.map((g) => tokenNameForGroup(g.name)),
  );
  const normalizeKey = (key: string) =>
    key.startsWith("sk-") ? key : `sk-${key}`;

  if (!options?.skipCleanup) {
    for (const token of existingTokens) {
      throwIfRunAborted();
      if (
        token.name.endsWith(`-${prefix}`) &&
        !desiredTokenNames.has(token.name) &&
        (await deleteToken(ctx, token.id))
      ) {
        consola.info(
          t("CORE.NEWAPI.TOKEN_DELETED_STALE", {
            name: ctx.name,
            token: token.name,
          }),
        );
        deleted++;
      }
    }
  }

  const groupsAwaitingCreate: { group: GroupInfo; tokenName: string }[] = [];
  const existingNeedingReveal: { group: GroupInfo; token: UpstreamToken }[] =
    [];
  for (const group of groups) {
    throwIfRunAborted();
    const tokenName = tokenNameForGroup(group.name);
    const existingToken = ownToken(existingTokens, tokenName, group.name);
    if (!existingToken) {
      groupsAwaitingCreate.push({ group, tokenName });
      continue;
    }
    // A fork that lists no key at all (olx1 shows only a tail) is masked too:
    // sending the empty value as a key locks the account out for invalid tokens.
    if (!existingToken.key || existingToken.key.includes("**")) {
      const held = options?.evict?.has(tokenName)
        ? undefined
        : getLaneKey(ctx.name, existingToken.id, tokenName);
      // Earlier runs cached the empty listed key as a bare "sk-".
      if (held && normalizeKey(held) !== "sk-") {
        result[group.name] = normalizeKey(held);
        existing++;
      } else {
        existingNeedingReveal.push({ group, token: existingToken });
      }
    } else {
      result[group.name] = normalizeKey(existingToken.key);
      putLaneKey(
        ctx.name,
        existingToken.id,
        tokenName,
        normalizeKey(existingToken.key),
        "listed",
      );
      existing++;
    }
  }

  // Batch-reveal all masked existing keys in one call.
  if (existingNeedingReveal.length > 0) {
    const ids = existingNeedingReveal.map((e) => e.token.id);
    const batchKeys = await getTokenFullKeysBatch(ctx, ids);
    for (const entry of existingNeedingReveal) {
      const fullKey = batchKeys.get(entry.token.id);
      if (!fullKey) {
        // Forks that mask keys and expose no reveal endpoint (ephone) return the
        // full key only on create; delete the masked token and recreate below.
        if (await deleteToken(ctx, entry.token.id)) {
          groupsAwaitingCreate.push({
            group: entry.group,
            tokenName: entry.token.name,
          });
          continue;
        }
        consola.warn(
          t("CORE.NEWAPI.TOKEN_EXISTING_KEY_UNAVAILABLE", {
            name: ctx.name,
            token: entry.token.name,
          }),
        );
        continue;
      }
      result[entry.group.name] = normalizeKey(fullKey);
      putLaneKey(
        ctx.name,
        entry.token.id,
        entry.token.name,
        normalizeKey(fullKey),
      );
      existing++;
    }
  }

  if (groupsAwaitingCreate.length === 0) {
    await flushLaneKeys(ctx.name);
    return { tokens: result, created, existing, deleted };
  }

  // Throttle creates to 2; gate.run so they count toward the global cap, not bypass it.
  const createLimit = pLimit(2);
  const gate = getConcurrencyGate();
  const createResults = await Promise.all(
    groupsAwaitingCreate.map((entry) =>
      createLimit(() =>
        gate.run(ctx.baseUrl, async () => {
          const created = await createToken(
            ctx,
            entry.tokenName,
            entry.group.name,
          );
          return { ...entry, ok: created.ok, inlineKey: created.key };
        }),
      ),
    ),
  );
  const successfulCreates = createResults.filter((r) => r.ok);
  created += successfulCreates.length;

  if (successfulCreates.length > 0) {
    throwIfRunAborted();
    const refreshed = await listTokens(ctx);
    const known = new Set(existingTokens.map((tk) => tk.id));
    // A relay that files the key under another group ("auto") bills that group's price.
    const refiled = refreshed.filter(
      (tk) =>
        !known.has(tk.id) &&
        successfulCreates.some((e) => e.tokenName === tk.name) &&
        !successfulCreates.some(
          (e) => ownToken([tk], e.tokenName, e.group.name) !== undefined,
        ),
    );
    for (const token of refiled) {
      consola.warn(
        t("CORE.NEWAPI.TOKEN_REFILED", {
          name: ctx.name,
          token: token.name,
          group: token.group,
        }),
      );
      await deleteToken(ctx, token.id);
    }
    const refiledNames = new Set(refiled.map((tk) => tk.name));
    // Forks that return the full key on create (ephone) are done here; only fall
    // back to a list + reveal for those whose create response carried no key.
    const needLookup = successfulCreates.filter((entry) => {
      if (!entry.inlineKey) return true;
      if (
        !refiledNames.has(entry.tokenName) ||
        ownToken(refreshed, entry.tokenName, entry.group.name)
      )
        result[entry.group.name] = normalizeKey(entry.inlineKey);
      return false;
    });
    // A key seen only on create is cached by token id, or the next run finds it
    // masked again and deletes and recreates every token.
    for (const entry of successfulCreates) {
      const token = ownToken(refreshed, entry.tokenName, entry.group.name);
      if (entry.inlineKey && token)
        putLaneKey(
          ctx.name,
          token.id,
          token.name,
          normalizeKey(entry.inlineKey),
        );
    }
    const newTokensNeedingReveal: {
      entry: (typeof successfulCreates)[number];
      token: UpstreamToken;
    }[] = [];
    for (const entry of needLookup) {
      const newToken = ownToken(refreshed, entry.tokenName, entry.group.name);
      const ctxParams = { name: ctx.name, token: entry.tokenName };
      if (!newToken) {
        consola.warn(t("CORE.NEWAPI.TOKEN_CREATED_NOT_FOUND", ctxParams));
        continue;
      }
      if (newToken.key.includes("**")) {
        newTokensNeedingReveal.push({ entry, token: newToken });
      } else {
        result[entry.group.name] = normalizeKey(newToken.key);
        putLaneKey(
          ctx.name,
          newToken.id,
          newToken.name,
          normalizeKey(newToken.key),
          "listed",
        );
      }
    }
    if (newTokensNeedingReveal.length > 0) {
      const ids = newTokensNeedingReveal.map((e) => e.token.id);
      const batchKeys = await getTokenFullKeysBatch(ctx, ids);
      for (const item of newTokensNeedingReveal) {
        const fullKey = batchKeys.get(item.token.id);
        const ctxParams = { name: ctx.name, token: item.entry.tokenName };
        if (!fullKey) {
          consola.warn(t("CORE.NEWAPI.TOKEN_NEW_KEY_UNAVAILABLE", ctxParams));
          continue;
        }
        result[item.entry.group.name] = normalizeKey(fullKey);
        putLaneKey(
          ctx.name,
          item.token.id,
          item.token.name,
          normalizeKey(fullKey),
        );
      }
    }
  }

  await flushLaneKeys(ctx.name);
  return { tokens: result, created, existing, deleted };
}
