import { inferModelType } from "@core/catalog/constants/inference";
import {
  groupsOnChannels,
  matchesAnyPattern,
  matchesBlacklist,
  modelsOnChannels,
  parseModelList,
} from "@core/catalog/constants/patterns";
import { forEachVendor } from "@core/catalog/constants/vendor-matchers";
import type { RuntimeConfig } from "@core/config";
import { readDataPolicy, type DataPolicy } from "@core/data-policy";
import { BASE_GROUPS, OptionStore } from "@core/sync/option-store";
import {
  STATUS_AUTH_DISABLED,
  buildLaneKeyIndex,
  freshAuthFailKey,
  syncAuthDisabledKeys,
} from "@core/sync/auth-status";
import type {
  AuthStatusPlan,
  Channel,
  DesiredState,
  DiffOperation,
  ModelMeta,
  ModelType,
  SyncDiff,
  TargetSnapshot,
  Vendor,
} from "@core/types";
import { MODEL_OPTION_FIELD, MODEL_OPTION_KEYS } from "@core/types";
import { t } from "@server/i18n";
import { consola } from "consola";
import { deepEqual } from "fast-equals";
import { createHash } from "node:crypto";
import stringify from "safe-stable-stringify";

function extractCapabilities(
  setting?: string,
): Record<string, unknown> | undefined {
  if (!setting) return undefined;
  try {
    return JSON.parse(setting)?.capabilities ?? undefined;
  } catch {
    return undefined;
  }
}

function extractPassThrough(setting?: string): boolean | undefined {
  if (!setting) return undefined;
  try {
    const v = JSON.parse(setting)?.pass_through_body_enabled;
    return typeof v === "boolean" ? v : undefined;
  } catch {
    return undefined;
  }
}

function extractBoolSetting(
  setting: string | undefined,
  key: string,
): boolean | undefined {
  if (!setting) return undefined;
  try {
    const v = JSON.parse(setting)?.[key];
    return typeof v === "boolean" ? v : undefined;
  } catch {
    return undefined;
  }
}

function extractStringSetting(
  setting: string | undefined,
  key: string,
): string | undefined {
  if (!setting) return undefined;
  try {
    const v = JSON.parse(setting)?.[key];
    return typeof v === "string" && v !== "" ? v : undefined;
  } catch {
    return undefined;
  }
}

function extractPositiveNumber(
  setting: string | undefined,
  key: string,
): number | undefined {
  if (!setting) return undefined;
  try {
    const v = JSON.parse(setting)?.[key];
    return typeof v === "number" && v > 0 ? v : undefined;
  } catch {
    return undefined;
  }
}

function extractSystemPrompt(
  setting?: string,
): { prompt: string; override: boolean } | undefined {
  if (!setting) return undefined;
  try {
    const s = JSON.parse(setting);
    if (typeof s?.system_prompt !== "string" || !s.system_prompt)
      return undefined;
    return {
      prompt: s.system_prompt,
      override: s.system_prompt_override === true,
    };
  } catch {
    return undefined;
  }
}

function extractDataPolicy(setting?: string): DataPolicy | undefined {
  if (!setting) return undefined;
  try {
    return readDataPolicy(JSON.parse(setting)?.data_policy);
  } catch {
    return undefined;
  }
}

function mergeSettingCapabilities(
  existingSetting?: string,
  desiredSetting?: string,
): string | undefined {
  const desiredCaps = extractCapabilities(desiredSetting);
  const desiredPassThrough = extractPassThrough(desiredSetting);
  const desiredSysPrompt = extractSystemPrompt(desiredSetting);
  const desiredAutoTestInterval = extractPositiveNumber(
    desiredSetting,
    "auto_test_interval_minutes",
  );
  const desiredAutoTestIntervalMax = extractPositiveNumber(
    desiredSetting,
    "auto_test_interval_max_minutes",
  );
  const desiredForceStream = extractBoolSetting(
    desiredSetting,
    "force_upstream_stream",
  );
  const desiredMaxConcurrency = extractPositiveNumber(
    desiredSetting,
    "max_concurrency",
  );
  const desiredMaxRps = extractPositiveNumber(desiredSetting, "max_rps");
  const desiredCostMarkup = extractPositiveNumber(
    desiredSetting,
    "upstream_cost_markup",
  );
  const desiredDecisionsPath = extractStringSetting(
    desiredSetting,
    "decisions_upstream_path",
  );
  const desiredDataPolicy = extractDataPolicy(desiredSetting);
  const desiredPrefix = extractPositiveNumber(desiredSetting, "prefix_tokens");
  if (
    !desiredCaps &&
    desiredPassThrough === undefined &&
    !desiredSysPrompt &&
    desiredAutoTestInterval === undefined &&
    desiredAutoTestIntervalMax === undefined &&
    desiredForceStream === undefined &&
    desiredMaxConcurrency === undefined &&
    desiredMaxRps === undefined &&
    desiredCostMarkup === undefined &&
    desiredDecisionsPath === undefined &&
    !desiredDataPolicy &&
    desiredPrefix === undefined
  )
    return undefined;
  let existing: Record<string, unknown> = {};
  if (existingSetting) {
    try {
      existing = JSON.parse(existingSetting);
    } catch (err) {
      // Unparseable: keep verbatim instead of dropping its other fields.
      consola.warn(
        `Channel setting unparseable, preserving as-is: ${err instanceof Error ? err.message : String(err)}`,
      );
      return existingSetting;
    }
  }
  // Merge, never replace: `responses` is set out-of-band (the gateway converts
  // Responses -> Chat Completions unless a channel is marked as serving it
  // natively, and that conversion drops SSE, so Codex sees a dead stream).
  // A wholesale overwrite wiped those marks on every sync, 43 down to 11.
  if (desiredCaps) {
    const liveCaps = extractCapabilities(existingSetting) ?? {};
    existing.capabilities = { ...liveCaps, ...desiredCaps };
  }
  if (desiredPassThrough !== undefined)
    existing.pass_through_body_enabled = desiredPassThrough;
  if (desiredSysPrompt) {
    existing.system_prompt = desiredSysPrompt.prompt;
    existing.system_prompt_override = desiredSysPrompt.override;
  }
  if (desiredAutoTestInterval !== undefined)
    existing.auto_test_interval_minutes = desiredAutoTestInterval;
  if (desiredAutoTestIntervalMax !== undefined)
    existing.auto_test_interval_max_minutes = desiredAutoTestIntervalMax;
  if (desiredForceStream !== undefined)
    existing.force_upstream_stream = desiredForceStream;
  if (desiredMaxConcurrency !== undefined)
    existing.max_concurrency = desiredMaxConcurrency;
  if (desiredMaxRps !== undefined) existing.max_rps = desiredMaxRps;
  if (desiredCostMarkup !== undefined)
    existing.upstream_cost_markup = desiredCostMarkup;
  if (desiredDecisionsPath !== undefined)
    existing.decisions_upstream_path = desiredDecisionsPath;
  if (desiredDataPolicy) existing.data_policy = desiredDataPolicy;
  // The gateway deducts this from billed input, so a lane that lost its prefix
  // must lose the number too.
  if (desiredPrefix !== undefined) existing.prefix_tokens = desiredPrefix;
  else delete existing.prefix_tokens;
  return JSON.stringify(existing);
}

// Diff key: capabilities + passthrough + system_prompt + data_policy are the setting fields the sync owns.
function normalizeCapabilities(setting?: string): string | undefined {
  const caps = extractCapabilities(setting);
  const passThrough = extractPassThrough(setting);
  const sysPrompt = extractSystemPrompt(setting);
  const autoTestInterval = extractPositiveNumber(
    setting,
    "auto_test_interval_minutes",
  );
  const autoTestIntervalMax = extractPositiveNumber(
    setting,
    "auto_test_interval_max_minutes",
  );
  const forceStream = extractBoolSetting(setting, "force_upstream_stream");
  const maxConcurrency = extractPositiveNumber(setting, "max_concurrency");
  const maxRps = extractPositiveNumber(setting, "max_rps");
  const costMarkup = extractPositiveNumber(setting, "upstream_cost_markup");
  const decisionsPath = extractStringSetting(
    setting,
    "decisions_upstream_path",
  );
  const dataPolicy = extractDataPolicy(setting);
  const prefixTokens = extractPositiveNumber(setting, "prefix_tokens");
  if (
    !caps &&
    passThrough === undefined &&
    !sysPrompt &&
    autoTestInterval === undefined &&
    autoTestIntervalMax === undefined &&
    forceStream === undefined &&
    maxConcurrency === undefined &&
    maxRps === undefined &&
    costMarkup === undefined &&
    decisionsPath === undefined &&
    !dataPolicy &&
    prefixTokens === undefined
  )
    return undefined;
  return JSON.stringify({
    ...(caps ? { capabilities: caps } : {}),
    ...(passThrough !== undefined
      ? { pass_through_body_enabled: passThrough }
      : {}),
    ...(sysPrompt
      ? {
          system_prompt: sysPrompt.prompt,
          system_prompt_override: sysPrompt.override,
        }
      : {}),
    ...(autoTestInterval !== undefined
      ? { auto_test_interval_minutes: autoTestInterval }
      : {}),
    ...(autoTestIntervalMax !== undefined
      ? { auto_test_interval_max_minutes: autoTestIntervalMax }
      : {}),
    ...(forceStream !== undefined
      ? { force_upstream_stream: forceStream }
      : {}),
    ...(maxConcurrency !== undefined
      ? { max_concurrency: maxConcurrency }
      : {}),
    ...(maxRps !== undefined ? { max_rps: maxRps } : {}),
    ...(decisionsPath !== undefined
      ? { decisions_upstream_path: decisionsPath }
      : {}),
    ...(dataPolicy ? { data_policy: dataPolicy } : {}),
    ...(costMarkup !== undefined ? { upstream_cost_markup: costMarkup } : {}),
    ...(prefixTokens !== undefined ? { prefix_tokens: prefixTokens } : {}),
  });
}

function normalizeWorkflowTemplates(wf?: string): string | undefined {
  if (!wf) return undefined;
  try {
    return stringify(JSON.parse(wf)) ?? undefined;
  } catch {
    return wf;
  }
}

const KEY_FINGERPRINT = / ?\[k:[0-9a-f]{8}\]$/;
const REMARK_MAX = 255;

/** The remark with a short hash of the key at its end (stock new-api's remark holds 255 characters). */
export function withKeyFingerprint(
  remark: string | undefined,
  key: string,
): string {
  const tag = `[k:${createHash("sha256").update(key).digest("hex").slice(0, 8)}]`;
  const base = (remark ?? "")
    .replace(KEY_FINGERPRINT, "")
    .slice(0, REMARK_MAX - tag.length - 1)
    .trimEnd();
  return base ? `${base} ${tag}` : tag;
}

function normalizeChannel(c: Channel): Omit<Channel, "id"> {
  return {
    name: c.name,
    type: c.type,
    key: c.key,
    base_url: c.base_url.replace(/\/$/, ""),
    models: c.models,
    group: c.group,
    priority: c.priority,
    weight: c.weight,
    status: c.status,
    tag: c.tag,
    remark: c.remark,
    model_mapping:
      c.model_mapping && c.model_mapping !== "{}" ? c.model_mapping : undefined,
    setting: normalizeCapabilities(c.setting),
    workflow_templates: normalizeWorkflowTemplates(c.workflow_templates),
    auto_ban: c.auto_ban,
    param_override: normalizeParamOverride(c.param_override),
    header_override: normalizeParamOverride(c.header_override),
  };
}

function normalizeParamOverride(po?: string): string | undefined {
  if (!po) return undefined;
  try {
    return stringify(JSON.parse(po)) ?? undefined;
  } catch {
    return po;
  }
}

function mergeProtected(
  existing: Record<string, unknown>,
  guard: Set<string>,
  desired: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(existing))
    if (guard.has(k)) merged[k] = v;
  for (const [k, v] of Object.entries(desired))
    if (!(k in merged)) merged[k] = v;
  return merged;
}

function buildManagedOptionValues(
  desired: DesiredState,
  snapshot: TargetSnapshot,
  isPartialSync: boolean,
  deletedChannels: Set<string>,
  modelFilter?: string[],
  modelTypeFilter?: ModelType[],
): Record<string, string> {
  const opts = desired.options;
  const store = OptionStore.fromRaw(snapshot.options);
  const all = { enabledOnly: false, includeAliases: true };
  const typeSet = modelTypeFilter?.length
    ? new Set(modelTypeFilter)
    : undefined;
  const inFilterScope = (m: string) =>
    (!modelFilter?.length && !typeSet) ||
    (!!modelFilter?.length && matchesAnyPattern(m, modelFilter)) ||
    (typeSet !== undefined && typeSet.has(inferModelType(m)));
  const isManaged = (ch: Channel) =>
    ch.tag && desired.managedProviders.has(ch.tag);
  const unmanagedChannels = snapshot.channels.filter((ch) => !isManaged(ch));
  const protectedModels = modelsOnChannels(unmanagedChannels, all);

  // On stock the sync shares the gateway with an admin. It prices only the names its
  // own channels list: a bare name it derived priced a model only admin channels
  // served. And it leaves every group an admin channel uses alone: a shared name at
  // ratio 0 made that admin's models free.
  const ownNames = snapshot.vanilla
    ? modelsOnChannels(desired.channels, all)
    : undefined;
  const adminGroups = snapshot.vanilla
    ? groupsOnChannels(unmanagedChannels, { enabledOnly: false })
    : new Set<string>();
  const ownPrices = (o: Record<string, unknown>): Record<string, unknown> =>
    ownNames
      ? Object.fromEntries(Object.entries(o).filter(([m]) => ownNames.has(m)))
      : o;
  const ownGroups = <V>(o: Record<string, V>): Record<string, V> =>
    Object.fromEntries(Object.entries(o).filter(([g]) => !adminGroups.has(g)));

  const desiredModelsWithoutRatio = new Set<string>();
  for (const channel of desired.channels)
    for (const model of parseModelList(channel.models))
      if (!(model in opts.modelRatio) && !(model in opts.modelPrice))
        desiredModelsWithoutRatio.add(model);
  const modelRatioGuard = new Set([
    ...protectedModels,
    ...desiredModelsWithoutRatio,
  ]);

  // A managed model leaves the guard only when this run actually prices it.
  // Stripping every managed model let a --only run whose in-scope lanes all
  // failed the live probe erase a sticker another provider's lanes still
  // served, and the gateway answered "not priced" (41 models, 2026-09-05).
  const managedModels = new Set<string>();
  for (const ch of snapshot.channels)
    if (isManaged(ch))
      for (const m of parseModelList(ch.models))
        if (inFilterScope(m)) managedModels.add(m);
  for (const ch of desired.channels)
    for (const m of parseModelList(ch.models)) managedModels.add(m);
  const desiredPriced = new Set([
    ...Object.keys(opts.modelRatio),
    ...Object.keys(opts.modelPrice),
    ...Object.keys(opts.billingExpr),
  ]);
  const servedAfter = modelsOnChannels(
    snapshot.channels.filter((ch) => !deletedChannels.has(ch.name)),
    all,
  );
  const existingKeys = new Set(
    MODEL_OPTION_KEYS.flatMap((k) => Object.keys(store.object(k))),
  );
  // On stock new-api the gateway ships its own prices and the admin sets more,
  // so a full run must not drop a price for a model the sync never published.
  const modelGuard = new Set(
    [...modelRatioGuard, ...existingKeys].filter((m) =>
      isPartialSync
        ? !(managedModels.has(m) && desiredPriced.has(m)) ||
          (snapshot.vanilla && protectedModels.has(m))
        : modelRatioGuard.has(m) ||
          (servedAfter.has(m) && !desiredPriced.has(m)) ||
          (snapshot.vanilla && !managedModels.has(m)),
    ),
  );

  const adminAutoLabel = snapshot.vanilla
    ? store.object("UserUsableGroups").auto
    : undefined;
  store.mergeGroups({
    ratio: ownGroups(opts.groupRatio),
    usable: ownGroups(opts.userUsableGroups),
    auto: opts.autoGroups.filter((g) => !adminGroups.has(g)),
  });
  // An auto group the admin already offered keeps the admin's label.
  if (adminAutoLabel !== undefined)
    store.setEntries("UserUsableGroups", { auto: adminAutoLabel });
  for (const key of MODEL_OPTION_KEYS)
    store.replace(
      key,
      stringify(
        mergeProtected(
          store.object(key),
          modelGuard,
          ownPrices(opts[MODEL_OPTION_FIELD[key]]),
        ),
      ) ?? "{}",
    );
  // On stock new-api both are the admin's settings: leave the auto-group default
  // alone and add our responses patterns to theirs instead of replacing them.
  if (!snapshot.vanilla)
    store.replace(
      "DefaultUseAutoGroup",
      opts.defaultUseAutoGroup ? "true" : "false",
    );
  const modelPatterns = opts.responsesApiModels.map(
    (m) => `^${m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
  );
  const policy = {
    enabled: modelPatterns.length > 0,
    all_channels: false,
    channel_types: [1],
    model_patterns: modelPatterns,
  };
  store.replace(
    "global.chat_completions_to_responses_policy",
    JSON.stringify(
      snapshot.vanilla
        ? withAdminResponsesPolicy(snapshot.options, policy)
        : policy,
    ),
  );
  return store.raw();
}

function buildVendorIdMap(vendors: Vendor[]): Record<string, number> {
  const map: Record<string, number> = {};
  // Lowest id wins: the vendors table carries duplicate names, and
  // findVendorByAlias (the metadata path) also takes the first one.
  for (const vendor of [...vendors].sort((a, b) => a.id - b.id))
    map[vendor.name.toLowerCase()] ??= vendor.id;
  forEachVendor((canonical, matcher) => {
    const names = matcher.nameAliases;
    if (!names || names.length === 0 || map[canonical] !== undefined) return;
    for (const name of names) {
      const match = vendors.find((v) =>
        v.name.toLowerCase().includes(name.toLowerCase()),
      );
      if (match) {
        map[canonical] = match.id;
        return;
      }
    }
  });
  return map;
}

export function buildSyncDiff(
  config: RuntimeConfig,
  planned: DesiredState,
  snapshot: TargetSnapshot,
): SyncDiff {
  // On stock a group an admin channel already uses is the admin's: a sync channel
  // placed there sat in a group the sync may not price or route, unreachable.
  const adminGroups = snapshot.vanilla
    ? groupsOnChannels(
        snapshot.channels.filter(
          (ch) => !(ch.tag && planned.managedProviders.has(ch.tag)),
        ),
        { enabledOnly: false },
      )
    : new Set<string>();
  const shared = new Set<string>();
  const inAdminGroup = (ch: Channel) => {
    const hits = ch.group
      .split(",")
      .map((g) => g.trim())
      .filter((g) => adminGroups.has(g) && !BASE_GROUPS.has(g));
    for (const g of hits) shared.add(g);
    return hits.length > 0;
  };
  const ownChannels = planned.channels.filter((ch) => !inAdminGroup(ch));
  // A model only the dropped channels served is not created either.
  const stillServed = modelsOnChannels(ownChannels, {
    enabledOnly: false,
    includeAliases: true,
  });
  const droppedOnly = modelsOnChannels(planned.channels.filter(inAdminGroup), {
    enabledOnly: false,
    includeAliases: true,
  });
  const desired: DesiredState = {
    ...planned,
    channels: ownChannels,
    models: new Map(
      [...planned.models].filter(
        ([name]) => !droppedOnly.has(name) || stillServed.has(name),
      ),
    ),
  };
  if (shared.size > 0)
    consola.warn(
      t("CORE.SYNC.STOCK_SHARED_GROUPS", {
        groups: [...shared].sort().join(", "),
      }),
    );
  // --only narrows the delete set but never widens it: a provider whose
  // discovery failed (or was throttled) drops out of desired.managedProviders
  // and must stay out here too, or a --only run deletes every lane it owns.
  const managedProviders = new Set(
    [...(config.onlyProviders ?? desired.managedProviders)].filter((p) =>
      desired.managedProviders.has(p),
    ),
  );
  const channelOps: DiffOperation<Channel>[] = [];
  const authStatus: AuthStatusPlan = { disable: [], restore: [] };
  const laneIndex = buildLaneKeyIndex();
  const groupMapping = config.groupMapping;
  const existingByName = new Map(snapshot.channels.map((ch) => [ch.name, ch]));
  const desiredByName = new Map(desired.channels.map((ch) => [ch.name, ch]));

  for (const wanted of desired.channels) {
    const desiredChannel = snapshot.vanilla
      ? { ...wanted, remark: withKeyFingerprint(wanted.remark, wanted.key) }
      : wanted;
    const existing = existingByName.get(desiredChannel.name);
    if (!existing) {
      channelOps.push({
        type: "create",
        key: desiredChannel.name,
        value: desiredChannel,
      });
      continue;
    }
    // Stock never returns a channel key, so every channel read back as changed and
    // was rewritten each run; the fingerprint in the remark stands in for it.
    const comparable = snapshot.vanilla
      ? { ...existing, key: desiredChannel.key }
      : existing;
    const normalizedDesired = { ...desiredChannel, id: existing.id };
    normalizedDesired.setting = mergeSettingCapabilities(
      existing.setting,
      desiredChannel.setting,
    );
    // Status is owned by new-api after creation (its auto-test enables/disables
    // on probe result). Preserve the live status on update so a sync never
    // clobbers an auto-enabled rate-limited channel back to disabled.
    normalizedDesired.status = existing.status;
    // A lane the sync itself set to 2 for authenticity is wanted again, so it passed.
    if (existing.status === STATUS_AUTH_DISABLED) {
      const keys = syncAuthDisabledKeys(existing);
      const blacklisted =
        matchesBlacklist(existing.name, config.blacklist, existing.tag) ||
        parseModelList(existing.models).some((m) =>
          matchesBlacklist(m, config.blacklist, existing.tag),
        );
      if (
        keys.length > 0 &&
        !blacklisted &&
        !freshAuthFailKey(existing, laneIndex, groupMapping)
      ) {
        normalizedDesired.status = 1;
        authStatus.restore.push({ channel: existing.name, keys });
      }
    }
    // Stock stores 1 for a channel created without auto_ban and reads it back.
    if (snapshot.vanilla && normalizedDesired.auto_ban === undefined)
      normalizedDesired.auto_ban = existing.auto_ban;
    if (
      !deepEqual(
        normalizeChannel(comparable),
        normalizeChannel(normalizedDesired),
      )
    )
      channelOps.push({
        type: "update",
        key: desiredChannel.name,
        existing,
        value: normalizedDesired,
      });
  }

  const modelFilter = config.modelFilter;
  const typeFilter = config.modelTypeFilter;
  const hasModelFilter = (modelFilter?.length ?? 0) > 0;
  const hasTypeFilter = (typeFilter?.length ?? 0) > 0;
  const isPartialSync =
    config.onlyProviders !== undefined || hasModelFilter || hasTypeFilter;
  const typeSet = hasTypeFilter ? new Set(typeFilter) : undefined;
  const inScope = (channel: Channel): boolean => {
    if (!hasModelFilter && !typeSet) return true;
    return parseModelList(channel.models).some(
      (m) =>
        (hasModelFilter && matchesAnyPattern(m, modelFilter!)) ||
        (typeSet !== undefined && typeSet.has(inferModelType(m))),
    );
  };

  // A channel carries the tag of the provider that owns it, and managedProviders
  // is already narrowed to --only, so a provider-scoped run can delete its OWN
  // stale channels without reaching another provider's. A --models/--type filter
  // cannot: it conflates "this lane is dead" with "its models were filtered out
  // of this run", so those runs still delete nothing.
  const skipChannelDeletes = hasModelFilter || hasTypeFilter;
  if (!skipChannelDeletes) {
    for (const existing of snapshot.channels) {
      if (!existing.tag || !managedProviders.has(existing.tag)) continue;
      if (desiredByName.has(existing.name) || !inScope(existing)) continue;
      // The provider ran, but could not see this model upstream this run: its
      // absence from desired says nothing about the lane.
      const firstModel = parseModelList(existing.models)[0]?.toLowerCase();
      if (
        firstModel &&
        desired.unverifiedLanes.get(existing.tag)?.has(firstModel)
      )
        continue;
      channelOps.push({ type: "delete", key: existing.name, existing });
    }
  }

  // A lane this run keeps without wanting it (a filtered run deletes nothing, an
  // unverified marketplace lane is kept) but whose authenticity just failed would
  // be re-enabled by the gateway's retest from status 3, so it goes to 2.
  const deleted = new Set(
    channelOps.filter((op) => op.type === "delete").map((op) => op.key),
  );
  for (const existing of snapshot.channels) {
    if (!existing.tag || !managedProviders.has(existing.tag)) continue;
    if (desiredByName.has(existing.name) || deleted.has(existing.name))
      continue;
    if (existing.status === STATUS_AUTH_DISABLED || !inScope(existing))
      continue;
    const key = freshAuthFailKey(existing, laneIndex, groupMapping);
    if (!key) continue;
    channelOps.push({
      type: "update",
      key: existing.name,
      existing,
      value: { ...existing, status: STATUS_AUTH_DISABLED },
    });
    authStatus.disable.push({ channel: existing.name, key });
  }

  const vendorNameToId = buildVendorIdMap(snapshot.vendors);
  const modelOps: DiffOperation<ModelMeta>[] = [];
  // Metadata support is inferred from the snapshot carrying a metadata field.
  // An EMPTY snapshot (e.g. the first sync after `reset`) carries none, which
  // must NOT read as "unsupported" or the whole run ships without metadata;
  // assume supported when there are no models to disprove it. Only a non-empty
  // snapshot whose models all lack the field indicates a genuinely old server.
  const serverSupportsMetadata =
    !snapshot.vanilla &&
    (snapshot.models.length === 0 ||
      snapshot.models.some((m) => m.metadata !== undefined));

  const existingModelsByName = new Map<string, ModelMeta>();
  for (const model of snapshot.models) {
    const prev = existingModelsByName.get(model.model_name);
    if (!prev) {
      existingModelsByName.set(model.model_name, model);
      continue;
    }
    // Keep the better row: a resolved vendor_id beats 0 (stale-snapshot creates
    // land 0), then higher id wins. Score = [hasVendor, id]; bigger keeps.
    const score = (m: ModelMeta): [number, number] => [
      (m.vendor_id ?? 0) !== 0 ? 1 : 0,
      m.id ?? 0,
    ];
    const [ps, ms] = [score(prev), score(model)];
    const [keep, discard] =
      ms[0] > ps[0] || (ms[0] === ps[0] && ms[1] > ps[1])
        ? [model, prev]
        : [prev, model];
    existingModelsByName.set(model.model_name, keep);
    // A duplicate of a model in the desired set is always safe to delete: this
    // sync (re)creates/updates that name anyway. Out-of-scope models are absent
    // from desired.models, so a partial sync still leaves them untouched. Full
    // sync deletes every dup (same rule as orphan cleanup).
    if (discard.id && (!isPartialSync || desired.models.has(model.model_name)))
      modelOps.push({
        type: "delete",
        key: `${discard.model_name} (dup #${discard.id})`,
        existing: discard,
      });
  }

  const protectedModels = modelsOnChannels(
    snapshot.channels.filter((ch) => !ch.tag || !managedProviders.has(ch.tag)),
    { enabledOnly: false, includeAliases: true },
  );

  for (const [modelName, desiredModel] of desired.models.entries()) {
    const existing = existingModelsByName.get(modelName);
    const vendorId = desiredModel.vendor
      ? vendorNameToId[desiredModel.vendor.toLowerCase()]
      : undefined;
    const targetModel: Omit<ModelMeta, "id"> = {
      model_name: desiredModel.model_name,
      vendor_id: vendorId,
      endpoints: desiredModel.endpoints,
      description: desiredModel.description,
      tags: desiredModel.tags,
      status: 1,
      sync_official: 1,
    };
    if (serverSupportsMetadata) targetModel.metadata = desiredModel.metadata;

    if (!existing) {
      modelOps.push({ type: "create", key: modelName, value: targetModel });
      continue;
    }

    const metadataDiffers =
      serverSupportsMetadata &&
      (existing.metadata ?? "") !== (targetModel.metadata ?? "");
    const needsUpdate =
      existing.vendor_id !== targetModel.vendor_id ||
      existing.endpoints !== targetModel.endpoints ||
      (existing.description ?? "") !== (targetModel.description ?? "") ||
      (existing.tags ?? "") !== (targetModel.tags ?? "") ||
      metadataDiffers ||
      existing.sync_official !== 1 ||
      existing.status !== 1;

    if (needsUpdate)
      modelOps.push({
        type: "update",
        key: modelName,
        existing,
        value: { ...targetModel, id: existing.id },
      });
  }

  // A provider-scoped partial sync (--only) must never delete models: its desired
  // set only covers the targeted providers, so every other provider's model would
  // look orphaned and get wrongly deleted. Model deletion is left to full syncs and
  // --models filter syncs (which scope deletes to the matched names below).
  const skipModelDeletes = config.onlyProviders !== undefined;
  // Stock new-api marks every model sync_official, its own imports included, so
  // there a model is ours only when one of our channels served it.
  const publishedByUs = new Set(
    snapshot.channels
      .filter((ch) => ch.tag && managedProviders.has(ch.tag))
      .flatMap((ch) => parseModelList(ch.models)),
  );
  if (!skipModelDeletes)
    for (const existing of snapshot.models) {
      const modelName = existing.model_name;
      if (desired.models.has(modelName) || protectedModels.has(modelName))
        continue;
      // Scope deletes to the active filter(s); out-of-scope models stay untouched.
      if (hasModelFilter && !matchesAnyPattern(modelName, modelFilter!))
        continue;
      if (typeSet !== undefined && !typeSet.has(inferModelType(modelName)))
        continue;
      if (
        !desired.mappingSources.has(modelName) &&
        existing.sync_official !== 1
      )
        continue;
      if (snapshot.vanilla && !publishedByUs.has(modelName)) continue;
      if (!existing.id) continue;
      modelOps.push({ type: "delete", key: modelName, existing });
    }

  const desiredOptionValues = buildManagedOptionValues(
    desired,
    snapshot,
    isPartialSync,
    new Set(
      channelOps.filter((op) => op.type === "delete").map((op) => op.key),
    ),
    modelFilter,
    typeFilter,
  );
  const optionOps: DiffOperation<string>[] = [];
  for (const [key, value] of Object.entries(desiredOptionValues)) {
    const existing = snapshot.options[key];
    if (existing === undefined) optionOps.push({ type: "create", key, value });
    else if (existing !== value)
      optionOps.push({ type: "update", key, existing, value });
  }

  return {
    channels: channelOps,
    models: modelOps,
    options: optionOps,
    authStatus,
  };
}

// Stock new-api: the admin's own policy stays, ours only adds its patterns.
function withAdminResponsesPolicy(
  options: Record<string, string>,
  ours: { enabled: boolean; model_patterns: string[] },
): Record<string, unknown> {
  let admin: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(
      options["global.chat_completions_to_responses_policy"] ?? "{}",
    );
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      admin = { ...parsed };
  } catch {
    admin = {};
  }
  const adminPatterns = Array.isArray(admin.model_patterns)
    ? admin.model_patterns.filter((p): p is string => typeof p === "string")
    : [];
  return {
    channel_types: [1],
    ...admin,
    enabled: admin.enabled === true || ours.enabled,
    model_patterns: [...new Set([...adminPatterns, ...ours.model_patterns])],
  };
}
