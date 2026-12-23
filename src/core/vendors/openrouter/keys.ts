import { createHash } from "crypto";
import {
  DEFAULT_KEY_EXPIRY_DAYS,
  DEFAULT_KEY_RENEW_WITHIN_DAYS,
} from "@core/catalog/constants/key-lifetime";
import { fetchJson, fetchJsonResult } from "@core/infra/http";
import { throwIfRunAborted } from "@core/infra/abort";
import { consola } from "consola";
import pLimit from "p-limit";
import type { RuntimeConfig } from "@core/config";
import { VerdictStore } from "@core/infra/verdict-store";
import type { OpenRouterProviderConfig } from "@core/validations/config";
import { t } from "@server/i18n";

// One OpenRouter key per published model, each pinned by a guardrail to that
// model alone and capped per day. A single shared key across every channel means
// one leak spends the whole account on anything OpenRouter sells; that is how
// $708 left in a day against ~$10 of our own traffic. The cap bounds the loss,
// the allowlist bounds what the loss can even buy.
//
// Management keys are a separate credential class: they administer keys and
// guardrails and cannot call completion endpoints, so holding one in the sync
// does not widen what a sync compromise could spend.

const PROVISION_CONCURRENCY = 4;
const DAY_MS = 86_400_000;
export const DEFAULT_KEY_DAILY_LIMIT_USD = 15;

export interface RemoteKey {
  name?: string;
  hash?: string;
  limit?: number | null;
  disabled?: boolean;
  expires_at?: string | null;
}

interface Guardrail {
  id?: string;
  name?: string;
  limit_usd?: number;
  allowed_models?: string[] | null;
}

export interface WantedKey {
  /** the caller's join id: a published model, or a whole provider block */
  id: string;
  /** OpenRouter key name, the join between our store and their key list */
  name: string;
  /** upstream ids the key's guardrail allows */
  allowedModels: string[];
  dailyLimitUsd: number;
}

export interface ProvisionedKeys {
  /** WantedKey.id -> the secret to put on its channels */
  keyById: Map<string, string>;
  /** OpenRouter key name -> the same secret, as the key store holds it */
  keyByName: Map<string, string>;
  minted: number;
  reused: number;
  renewed: number;
}

interface KeyRetirement {
  baseUrl: string;
  managementKey: string;
  provider: string;
  name: string;
  hash: string;
  /** the replaced key's own secret, when the store still held it */
  secret?: string;
  replacement: string;
}

// A replaced key keeps serving until the run has written its successor onto every
// channel, since the channels still hold the old secret until the apply lands.
const pendingRetirements: KeyRetirement[] = [];

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

const api = (baseUrl: string, path: string) =>
  `${baseUrl.replace(/\/$/, "")}${path}`;

const auth = (managementKey: string) => ({
  Authorization: `Bearer ${managementKey}`,
});

// Names are the join between our channels and OpenRouter's key list, so they
// must be stable across runs and readable in their dashboard.
export const openRouterKeyName = (provider: string, id: string) =>
  `${provider}/${id}`;

export const daysUntilExpiry = (key: RemoteKey, now = Date.now()) =>
  key.expires_at ? (Date.parse(key.expires_at) - now) / DAY_MS : null;

async function listRemote<T>(
  baseUrl: string,
  managementKey: string,
  path: string,
): Promise<T[]> {
  // Pages of 50: an unread second page made existing guardrails look missing.
  const out: T[] = [];
  for (let offset = 0; ; offset += 50) {
    const body = await fetchJson<{ data?: T[]; total_count?: number }>(
      api(baseUrl, `${path}?offset=${offset}`),
      {
        headers: auth(managementKey),
        timeoutMs: 30_000,
        retry: 3,
        retryDelayMs: 2000,
      },
    );
    const page = body?.data ?? [];
    out.push(...page);
    if (page.length === 0 || out.length >= (body?.total_count ?? out.length))
      return out;
  }
}

export const listOpenRouterKeys = (baseUrl: string, managementKey: string) =>
  listRemote<RemoteKey>(baseUrl, managementKey, "/v1/keys");

/**
 * Mints, reuses or renews one capped key per wanted entry and pins each to its
 * own guardrail.
 *
 * Reuse is what keeps this idempotent: `normalizeChannel` compares `key`, so a
 * freshly minted secret every run would rewrite every channel row every run.
 * OpenRouter returns a key's secret only once at creation and our gateway strips
 * `key` from every channel read, so the key store is the only place a secret can
 * be read back: an entry keeps its secret when the store holds one whose sha256
 * matches the hash OpenRouter reports for a key of that name.
 *
 * Every key expires (`expiryDays` after creation) and OpenRouter drops it from the
 * list once it has, so a key inside `renewWithinDays` of its expiry is replaced
 * by a fresh one of the same name, limit and guardrail. The old one is deleted
 * only by `retireReplacedKeys`, after the apply has put its successor on every
 * channel.
 */
export async function ensureProvisionedKeys(args: {
  baseUrl: string;
  managementKey: string;
  /** label for logs and errors */
  provider: string;
  keys: WantedKey[];
  /** OpenRouter key name -> secret, from the key store */
  existingKeyByName: Map<string, string>;
  /** Abort instead of re-minting when a key exists upstream but its secret is
   *  not in the store. Set on lanes whose channels carry real traffic. */
  requireStore?: boolean;
  expiryDays: number;
  renewWithinDays: number;
  /** Also give a reused key its guardrail when none of its name exists yet. */
  guardrailOnReuse?: boolean;
}): Promise<ProvisionedKeys> {
  const remoteKeys = await listOpenRouterKeys(args.baseUrl, args.managementKey);
  const guardrails = await listRemote<Guardrail>(
    args.baseUrl,
    args.managementKey,
    "/v1/guardrails",
  );
  // A name holds two keys for a while, the successor and the one it replaces.
  const remotesByName = new Map<string, RemoteKey[]>();
  for (const k of remoteKeys)
    if (k.name && k.hash)
      remotesByName.set(k.name, [...(remotesByName.get(k.name) ?? []), k]);
  const guardrailByName = new Map(
    guardrails.filter((g) => g.name).map((g) => [g.name as string, g]),
  );
  const currentOf = (name: string) => {
    const held = args.existingKeyByName.get(name);
    const heldHash = held ? sha256(held) : undefined;
    const remotes = remotesByName.get(name) ?? [];
    return {
      held,
      remotes,
      current: heldHash ? remotes.find((k) => k.hash === heldHash) : undefined,
    };
  };

  // Checked before any mint: the per-key abort below ran after concurrent mints
  // had already started, and their secrets were lost with the throw.
  if (args.requireStore) {
    const lost = args.keys
      .map((k) => k.name)
      .filter((name) => {
        const state = currentOf(name);
        return state.remotes.length > 0 && !state.current;
      });
    if (lost.length > 0)
      throw new Error(
        `openrouter: ${lost.length} key(s) exist upstream without a secret in the key store (${lost.slice(0, 5).join(", ")}${lost.length > 5 ? ", ..." : ""}); seed the store or clear requireKeyStore on ${args.provider}`,
      );
  }

  const keyById = new Map<string, string>();
  const keyByName = new Map<string, string>();
  const limit = pLimit(PROVISION_CONCURRENCY);
  let minted = 0;
  let reused = 0;
  let renewed = 0;

  const retire = (name: string, keys: RemoteKey[], replacement: string) => {
    const held = args.existingKeyByName.get(name);
    for (const k of keys)
      if (k.hash)
        pendingRetirements.push({
          baseUrl: args.baseUrl,
          managementKey: args.managementKey,
          provider: args.provider,
          name,
          hash: k.hash,
          secret: held && sha256(held) === k.hash ? held : undefined,
          replacement,
        });
  };

  const mint = async (wanted: WantedKey): Promise<string> => {
    const created = await fetchJson<{ key?: string; data?: RemoteKey }>(
      api(args.baseUrl, "/v1/keys"),
      {
        method: "POST",
        headers: auth(args.managementKey),
        body: {
          name: wanted.name,
          limit: wanted.dailyLimitUsd,
          limit_reset: "daily",
          include_byok_in_limit: true,
          expires_at: new Date(
            Date.now() + args.expiryDays * DAY_MS,
          ).toISOString(),
        },
        retry: 3,
        retryDelayMs: 2000,
      },
    );
    if (!created?.key)
      throw new Error(
        `openrouter: key create returned no secret for ${wanted.name}`,
      );
    keyById.set(wanted.id, created.key);
    keyByName.set(wanted.name, created.key);
    await ensureGuardrail({
      baseUrl: args.baseUrl,
      managementKey: args.managementKey,
      name: wanted.name,
      allowedModels: wanted.allowedModels,
      dailyLimitUsd: wanted.dailyLimitUsd,
      existing: guardrailByName.get(wanted.name),
      keyHash: created.data?.hash,
    });
    return created.key;
  };

  await Promise.all(
    args.keys.map((wanted) =>
      limit(async () => {
        throwIfRunAborted();
        const name = wanted.name;
        const dailyLimitUsd = wanted.dailyLimitUsd;
        const state = currentOf(name);
        const current = state.current;
        const others = state.remotes.filter((k) => k !== current);

        // The hash OpenRouter reports is the sha256 of the secret, so this both
        // finds the key and proves the stored secret is still the live one.
        if (current?.hash && state.held) {
          const daysLeft = daysUntilExpiry(current);
          if (daysLeft !== null && daysLeft <= args.renewWithinDays) {
            try {
              const fresh = await mint(wanted);
              renewed++;
              retire(name, [current, ...others], fresh);
              consola.info(
                t("CORE.OPENROUTER.KEY_RENEWED", {
                  name,
                  days: daysLeft.toFixed(1),
                }),
              );
              return;
            } catch (error) {
              // The old key still serves until its expiry, so keep it and retry next run.
              consola.warn(
                t("CORE.OPENROUTER.KEY_RENEW_FAILED", {
                  name,
                  days: daysLeft.toFixed(1),
                  error: error instanceof Error ? error.message : String(error),
                }),
              );
            }
          }
          keyById.set(wanted.id, state.held);
          keyByName.set(name, state.held);
          reused++;
          // A successor minted on an earlier run whose apply failed left the old one behind.
          retire(name, others, state.held);
          // The guardrail carries its own daily cap; only the key's was ever raised,
          // so glm-5.3 kept a $15 guardrail under a $60 key and all 30 lanes went
          // dark at $15 (2026-10-08).
          const guardrail = guardrailByName.get(name);
          if (!guardrail && args.guardrailOnReuse)
            await ensureGuardrail({
              baseUrl: args.baseUrl,
              managementKey: args.managementKey,
              name,
              allowedModels: wanted.allowedModels,
              dailyLimitUsd,
              keyHash: current.hash,
            });
          if (guardrail)
            await alignGuardrail({
              baseUrl: args.baseUrl,
              managementKey: args.managementKey,
              name,
              guardrail,
              allowedModels: wanted.allowedModels,
              dailyLimitUsd,
            });
          if (current.limit !== dailyLimitUsd) {
            await fetchJsonResult(
              api(args.baseUrl, `/v1/keys/${current.hash}`),
              {
                method: "PATCH",
                headers: auth(args.managementKey),
                body: { limit: dailyLimitUsd, limit_reset: "daily" },
                retry: 2,
                retryDelayMs: 2000,
              },
            );
          }
          return;
        }

        // A key exists upstream but its secret is lost to us, so it can never be
        // put on a channel again. It is retired once its successor is on the
        // channels, rather than leaking an orphan that still carries spend
        // authority. On a lane that carries traffic, stop instead.
        if (state.remotes.length > 0 && args.requireStore)
          throw new Error(
            `openrouter: ${name} exists upstream but its secret is not in the key store; seed the store or clear requireKeyStore on ${args.provider}`,
          );
        const fresh = await mint(wanted);
        minted++;
        retire(name, state.remotes, fresh);
      }),
    ),
  );

  consola.info(
    t("CORE.OPENROUTER.KEYS_SUMMARY", {
      name: args.provider,
      minted,
      reused,
      renewed,
    }),
  );
  return { keyById, keyByName, minted, reused, renewed };
}

/**
 * `ensureProvisionedKeys` against the key store object `storeName`. One object per
 * consuming provider: providers run concurrently and a shared object would lose
 * writes. `seed` offers secrets the store does not hold yet (a block's fixed
 * apiKey). One is adopted only when its hash matches a live key of that name.
 */
export async function provisionStoredKeys(args: {
  account: OpenRouterProviderConfig;
  managementKey: string;
  storeName: string;
  verdictStore: RuntimeConfig["verdictStore"];
  keys: WantedKey[];
  /** refuse to mint without a cipher, since the secret would be lost */
  storeRequired: boolean;
  /** see ensureProvisionedKeys */
  requireStore: boolean;
  seed?: Map<string, string>;
  guardrailOnReuse?: boolean;
}): Promise<ProvisionedKeys> {
  const keyStore = args.verdictStore
    ? new VerdictStore(args.verdictStore)
    : null;
  if (args.storeRequired && !keyStore?.canHoldKeys)
    throw new Error(
      `openrouter: ${args.storeName} needs the key store but verdictStore.encryptionKey is missing`,
    );
  const stored =
    (await keyStore?.fetchProvisionedKeys(args.storeName)) ??
    new Map<string, string>();
  const existingKeyByName = new Map([...(args.seed ?? []), ...stored]);
  const provisioned = await ensureProvisionedKeys({
    baseUrl: args.account.baseUrl,
    managementKey: args.managementKey,
    provider: args.storeName,
    keys: args.keys,
    existingKeyByName,
    requireStore: args.requireStore,
    expiryDays: args.account.keyExpiryDays ?? DEFAULT_KEY_EXPIRY_DAYS,
    renewWithinDays:
      args.account.keyRenewWithinDays ?? DEFAULT_KEY_RENEW_WITHIN_DAYS,
    guardrailOnReuse: args.guardrailOnReuse,
  });
  const adopted = [...provisioned.keyByName].some(
    ([name, secret]) => stored.get(name) !== secret,
  );
  if (provisioned.minted + provisioned.renewed > 0 || adopted) {
    if (keyStore?.canHoldKeys)
      // Merged, never replaced: a run that sees only some models (a filter, a
      // discovery gap) wiped every other secret on 2026-09-29.
      await keyStore.putProvisionedKeys(
        args.storeName,
        new Map([...stored, ...provisioned.keyByName]),
      );
    else
      consola.warn(
        `[${args.storeName}] ${provisioned.minted + provisioned.renewed} key(s) minted with nowhere to store the secret; the next run will mint again`,
      );
  }
  return provisioned;
}

export function resetKeyRetirements(): void {
  pendingRetirements.length = 0;
}

/**
 * Deletes the keys this run replaced, each only once its successor sits on at
 * least one desired channel, no channel carrying it failed to apply and no live
 * channel read back after the apply still holds the replaced secret. A
 * replaced key that is not deleted here is found again next run as a second
 * key of the same name and retired then. Until its own expiry it still serves.
 */
export async function retireReplacedKeys(
  desired: { name: string; key?: string }[],
  live: { key?: string }[],
  failedChannels: Set<string>,
): Promise<void> {
  const queued = pendingRetirements.splice(0);
  for (const r of queued) {
    const carriers = desired.filter((c) => c.key === r.replacement);
    if (
      carriers.length === 0 ||
      carriers.some((c) => failedChannels.has(c.name)) ||
      (r.secret !== undefined && live.some((c) => c.key === r.secret))
    ) {
      consola.warn(
        t("CORE.OPENROUTER.KEY_RETIRE_KEPT", {
          provider: r.provider,
          name: r.name,
        }),
      );
      continue;
    }
    const deleted = await fetchJsonResult(
      api(r.baseUrl, `/v1/keys/${r.hash}`),
      {
        method: "DELETE",
        headers: auth(r.managementKey),
        retry: 2,
        retryDelayMs: 2000,
      },
    );
    if (deleted.ok)
      consola.info(
        t("CORE.OPENROUTER.KEY_RETIRED", {
          provider: r.provider,
          name: r.name,
        }),
      );
    else
      consola.warn(
        t("CORE.OPENROUTER.KEY_RETIRE_FAILED", {
          provider: r.provider,
          name: r.name,
          error: deleted.message,
        }),
      );
  }
}

// OpenRouter stores the dated slug of an allowed model.
const undated = (model: string) => model.replace(/-\d{8}(?=:|$)/, "");

// The allowlist only ever grows: a model sold free first and paid later kept a
// guardrail for its free id, and every paid lane 404ed from its first request
// (2026-12-22).
async function alignGuardrail(args: {
  baseUrl: string;
  managementKey: string;
  name: string;
  guardrail: Guardrail;
  allowedModels: string[];
  dailyLimitUsd: number;
}): Promise<void> {
  const allowed = args.guardrail.allowed_models;
  const known = new Set(allowed?.map(undated));
  const missing = allowed
    ? args.allowedModels.filter((m) => !known.has(undated(m)))
    : [];
  const body = {
    ...(args.guardrail.limit_usd !== args.dailyLimitUsd
      ? { limit_usd: args.dailyLimitUsd }
      : {}),
    ...(allowed && missing.length > 0
      ? { allowed_models: [...allowed, ...missing] }
      : {}),
  };
  if (!args.guardrail.id || Object.keys(body).length === 0) return;
  const updated = await fetchJsonResult(
    api(args.baseUrl, `/v1/guardrails/${args.guardrail.id}`),
    {
      method: "PATCH",
      headers: auth(args.managementKey),
      body,
      retry: 2,
      retryDelayMs: 2000,
    },
  );
  if (!updated.ok)
    consola.warn(
      t("CORE.OPENROUTER.GUARDRAIL_UPDATE_FAILED", {
        name: args.name,
        error: updated.message,
      }),
    );
}

// A guardrail holds the model allowlist; OpenRouter allows at most one per key,
// so the guardrail shares the key's name and outlives it across renewals. Without
// an allowed model we would create an allow-everything guardrail, which is worse
// than none: skip.
async function ensureGuardrail(args: {
  baseUrl: string;
  managementKey: string;
  name: string;
  allowedModels: string[];
  dailyLimitUsd: number;
  existing?: Guardrail;
  keyHash?: string;
}): Promise<void> {
  if (args.allowedModels.length === 0) {
    consola.warn(
      `[openrouter] no allowed model for ${args.name}, key left without a model allowlist`,
    );
    return;
  }
  let id = args.existing?.id;
  if (args.existing)
    await alignGuardrail({ ...args, guardrail: args.existing });
  if (!id) {
    // A refused allowlist must not throw: by now the key is minted and its secret
    // lives only in this run, so a throw strands every key minted beside it.
    const created = await fetchJsonResult<{ data?: { id?: string } }>(
      api(args.baseUrl, "/v1/guardrails"),
      {
        method: "POST",
        headers: auth(args.managementKey),
        body: {
          name: args.name,
          allowed_models: args.allowedModels,
          limit_usd: args.dailyLimitUsd,
          reset_interval: "daily",
        },
        retry: 3,
        retryDelayMs: 2000,
      },
    );
    if (!created.ok) {
      consola.warn(
        `[openrouter] guardrail for ${args.name} refused (${created.message}), key left daily capped without a model allowlist`,
      );
      return;
    }
    id = created.data?.data?.id;
  }
  if (!id || !args.keyHash) return;
  await fetchJsonResult(
    api(args.baseUrl, `/v1/guardrails/${id}/assignments/keys`),
    {
      method: "POST",
      headers: auth(args.managementKey),
      body: { key_hashes: [args.keyHash] },
      retry: 2,
      retryDelayMs: 2000,
    },
  );
}
