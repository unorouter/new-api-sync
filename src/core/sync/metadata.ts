// Metadata-only re-seed: every published model (served by a channel, or already
// a models-table row) gets a row with vendor + metadata, and the gateway's
// option maps are re-priced from the read-only pricing fetch, without probing.
// Metadata sources move independently of availability, so this runs every 15
// minutes while the probing full sync runs nightly.

import { setGeminiSourceProbe } from "@core/testing/gemini-source-probe";
import { setLedgerCostFactors } from "@core/testing/probe-cost";
import { ownedChannels } from "@core/sync/ownership";
import { applyChannelParamOverride } from "@core/pricing/param-override";
import { toBareName } from "@core/catalog/bare-name";
import {
  applyGroupRenames,
  planGroupRenames,
  printGroupRenamePlan,
} from "@core/sync/group-rename";
import {
  ENDPOINT_DEFAULT_PATHS,
  MODEL_TYPE_CANONICAL_ENDPOINT,
  normalizeEndpointType,
} from "@core/catalog/constants/endpoints";
import {
  CHANNEL_TYPES,
  getTaskModelOverride,
} from "@core/catalog/constants/channel-types";
import {
  inferModelType,
  isModerationModel,
} from "@core/catalog/constants/inference";
import {
  buildReverseMapping,
  groupsOnChannels,
  isRoutingOnlyAlias,
  matchesAnyPattern,
  modelsOnChannels,
  parseModelList,
  sanitizeGroupName,
} from "@core/catalog/constants/patterns";
import {
  findVendorByAlias,
  inferVendorFromModelName,
  VENDOR_MATCHERS,
} from "@core/catalog/constants/vendor-matchers";
import {
  buildMetadataMap,
  contradictsFamily,
  fetchBasellmEntries,
  fetchOpenRouterDescriptions,
} from "@core/catalog/metadata";
import type { RuntimeConfig } from "@core/config";
import {
  dataPolicyByTag,
  readDataPolicy,
  sameDataPolicy,
} from "@core/data-policy";
import { VerdictStore } from "@core/infra/verdict-store";
import { flushProbeCosts } from "@core/testing/probe-cost";
import { flushProbeIds } from "@core/testing/probe-ids";
import { flushAllLaneKeys, loadLaneKeys } from "@core/infra/lane-keys";
import {
  loadVerdictCache,
  pushVerdictCache,
  saveVerdictCache,
  setAuthenticityPassLifetimes,
} from "@core/testing/verdict-cache";
import {
  pushPrefixClusters,
  setPrefixPolicy,
} from "@core/testing/prefix-clusters";
import { reverifyLiveLanes } from "@core/vendors/a7/reverify";
import {
  setAuthenticityObserveOnly,
  setSelfReferenceAllowed,
} from "@core/testing/authenticity";
import {
  setProbeOverrides,
  setProviderNothink,
  setReasoningRequired,
} from "@core/testing/runner";
import { setAnthropicReplyDenylist } from "@core/testing/request-configs";
import {
  judgeAndPushAnswerFingerprints,
  loadAnswerFingerprints,
  setAnswerFingerprintOptions,
} from "@core/testing/answer-fingerprints";
import { sourceOfFor } from "@core/testing/fingerprint-source";
import {
  getMetadataFromEnabledModels,
  getPricingGridFromEnabledModels,
} from "@core/config";
import { DISABLE_THINKING_PARAM_OVERRIDE } from "@core/pricing/compute";
import {
  buildModelMetadata,
  deriveTagsFromMetadata,
  fetchAllPricingSources,
  looksTruncated,
  knowsModel,
  configuredDescription,
  resolveSourceMetadata,
} from "@core/pricing/resolver";
import type { PricingSource } from "@core/pricing/sources/types";
import { updateGuestTokenIfConfigured } from "@core/sync/guest-token";
import { runProviderPipeline } from "@core/sync/pipeline";
import {
  buildAiHordeModels,
  buildRunwareModels,
  buildTypeSafeModels,
  TYPESAFE_ENDPOINTS,
  pickBetterDescription,
} from "@core/sync/pipeline/desired-models";
import {
  OptionStore,
  parseJsonObject,
  printPricingAudit,
} from "@core/sync/option-store";
import { expandRateLimitModels } from "@core/sync/pipeline/option-maps";
import { acceptPriceNotices, retireUnpinnedLanes } from "@core/vendors/a7/pins";
import { MARKETPLACE_KINDS } from "@core/vendors/shared/fallback-lanes";
import type { Channel, ModelMeta, TargetSnapshot, Vendor } from "@core/types";
import { MODEL_OPTION_FIELD, MODEL_OPTION_KEYS } from "@core/types";
import { NewApiClient } from "@core/vendors/newapi/client";
import { DryRunClient } from "@core/vendors/newapi/dry-run-client";
import { recordRelayProbeCostRun } from "@core/vendors/shared/cost-tracker";
import { realizedMarketplaceRatios } from "@core/pricing/realized-marketplace";
import { t } from "@server/i18n";
import { consola } from "consola";
import stringify from "safe-stable-stringify";

export interface MetadataSyncResult {
  total: number;
  created: number;
  patched: number;
  skipped: number;
  failed: number;
  failedModels: string[];
  renamedChannels: number;
  renamedGroups: number;
  dryRun?: boolean;
  passThroughEnabled: number;
  paramOverrideChanged: number;
  systemPromptChanged: number;
  dataPolicyChanged: number;
  optionErrors: string[];
}

// Resolve a model's canonical vendor to an existing vendor_id, creating the
// vendor row on the gateway if it doesn't exist yet. Caches by canonical name.
async function resolveVendorId(
  target: NewApiClient,
  vendors: Vendor[],
  cache: Map<string, number | undefined>,
  canonical: string,
): Promise<number | undefined> {
  if (cache.has(canonical)) return cache.get(canonical);
  const existing = findVendorByAlias(vendors, canonical);
  if (existing) {
    cache.set(canonical, existing.id);
    return existing.id;
  }
  const matcher = VENDOR_MATCHERS[canonical];
  const displayName =
    matcher?.displayName ??
    canonical.charAt(0).toUpperCase() + canonical.slice(1);
  const created = await target.createVendor({
    name: displayName,
    icon: matcher?.icon,
  });
  if (created) {
    vendors.push(created);
    cache.set(canonical, created.id);
    consola.info(
      t("CORE.SYNC.VENDOR_CREATED", {
        name: displayName,
        id: created.id,
        icon: matcher?.icon ?? t("CORE.SYNC.ICON_NONE"),
      }),
    );
    return created.id;
  }
  cache.set(canonical, undefined);
  return undefined;
}

// Default endpoint JSON for a freshly-created row, inferred from the model type.
// Moderation is keyed by name rather than type: a classifier is text-typed (it
// emits a category object, not an image), so the type map cannot reach it.
function inferEndpoints(name: string): string | undefined {
  if (isModerationModel(name))
    return JSON.stringify({ moderations: ENDPOINT_DEFAULT_PATHS.moderations });
  const canonicalEp = MODEL_TYPE_CANONICAL_ENDPOINT[inferModelType(name)];
  if (!canonicalEp) return undefined;
  const path = ENDPOINT_DEFAULT_PATHS[normalizeEndpointType(canonicalEp)];
  return path ? JSON.stringify({ [canonicalEp]: path }) : undefined;
}

// Tags string for a row. First tag is the capitalized model type (drives the UI
// tab), then the metadata-derived flags/context. inferModelType is name-based here
// (the create/re-seed path has no offer endpoints), which is correct for whisper/
// tts/embedding/image whose names are unambiguous.
function buildTags(
  name: string,
  sources: PricingSource[],
  reverseMapping: Map<string, string>,
  imageChannelModels: Set<string>,
): string {
  // Image-channel models (aihorde, runware) have names like tunix-pony,
  // anything-v5 or wai-illustrious that carry no image keyword, so
  // name-inference would wrongly tag them Text. Force image for those.
  const modelType = imageChannelModels.has(name)
    ? "image"
    : inferModelType(name);
  const typeTag = modelType.charAt(0).toUpperCase() + modelType.slice(1);
  const sourceMeta = resolveSourceMetadata(name, sources, reverseMapping);
  // Same fuzzy-match hazard as the metadata above: without this a checkpoint that
  // matched a text model's entry is tagged with a context window it does not have.
  const sourceTags = deriveTagsFromMetadata(
    imageChannelModels.has(name)
      ? { ...sourceMeta, contextWindow: undefined, maxInputTokens: undefined }
      : sourceMeta,
  );
  const seen = new Set<string>();
  return [typeTag, ...sourceTags]
    .filter(
      (tag) =>
        tag && !seen.has(tag.toLowerCase()) && seen.add(tag.toLowerCase()),
    )
    .join(",");
}

function publishedNamesFromChannels(channels: Channel[]): Set<string> {
  return modelsOnChannels(channels, {
    enabledOnly: false,
    includeAliases: false,
  });
}

// The published name a channel SHOULD use for `published` given the current
// modelMapping: strip a trailing `:free`, remap the base, re-add `:free`. The
// `:free` suffix is the free/paid split identity and is preserved.
function correctPublishedName(
  published: string,
  modelMapping: Record<string, string>,
): string {
  const free = published.endsWith(":free");
  const base = free ? published.slice(0, -":free".length) : published;
  const mapped = modelMapping[base] ?? base;
  return free ? `${mapped}:free` : mapped;
}

// Rename any channel-published names that drifted from what the current
// modelMapping produces (e.g. a leftover `{slug}-free:free`). Rewrites the
// channel `models` CSV + `model_mapping` KEY in place; the upstream forward value
// is untouched so routing is unchanged. Pure gateway data, no probing. Mutates
// `channels` so downstream metadata reseeding sees the corrected names.
async function normalizePublishedNames(
  target: NewApiClient,
  channels: Channel[],
  config: RuntimeConfig,
): Promise<number> {
  let renamed = 0;
  for (const ch of channels) {
    const published = parseModelList(ch.models);
    let mapping: Record<string, string> = {};
    try {
      mapping = ch.model_mapping ? JSON.parse(ch.model_mapping) : {};
    } catch {
      mapping = {};
    }

    const renames: Array<[string, string]> = [];
    for (const name of published) {
      if (isRoutingOnlyAlias(name)) continue;
      const correct = correctPublishedName(name, config.modelMapping);
      if (correct !== name && !published.includes(correct))
        renames.push([name, correct]);
    }
    if (renames.length === 0) continue;

    const nextNames = published.map((n) => {
      const hit = renames.find(([from]) => from === n);
      return hit ? hit[1] : n;
    });
    const nextMapping: Record<string, string> = { ...mapping };
    for (const [from, to] of renames) {
      if (from in nextMapping) {
        nextMapping[to] = nextMapping[from]!;
        delete nextMapping[from];
      }
    }

    const ok = await target.updateChannel({
      ...ch,
      models: nextNames.join(","),
      model_mapping: JSON.stringify(nextMapping),
    });
    if (ok) {
      ch.models = nextNames.join(",");
      ch.model_mapping = JSON.stringify(nextMapping);
      renamed++;
      for (const [from, to] of renames)
        consola.info(t("CORE.METADATA.CHANNEL_RENAMED", { from, to }));
    }
  }
  return renamed;
}

// Parse, let the caller edit, write back only when the edit reports a change.
// An unparseable setting is left alone rather than clobbered.
async function patchSetting(
  target: NewApiClient,
  ch: Channel,
  edit: (setting: Record<string, unknown>) => boolean,
): Promise<boolean> {
  let setting: Record<string, unknown> = {};
  if (ch.setting) {
    try {
      setting = JSON.parse(ch.setting);
    } catch {
      return false;
    }
  }
  if (!edit(setting)) return false;
  const next = JSON.stringify(setting);
  if (!(await target.updateChannel({ ...ch, setting: next }))) return false;
  ch.setting = next;
  return true;
}

// Media channels (image/video/audio/embedding) must forward the raw client body so non-struct fields
// (image_urls, vendor extras) survive new-api's ImageRequest re-marshal, which drops unknown fields.
// Patch pass_through_body_enabled onto any media channel missing it. Gateway-only, no probing.
async function reconcilePassThrough(
  target: NewApiClient,
  channels: Channel[],
): Promise<number> {
  let changed = 0;
  for (const ch of channels) {
    // ALI (17) DashScope channels need the gateway's native-shape conversion
    // (input.messages, model rewrite); pass-through would forward the raw OpenAI
    // body and 400/404. Never enable pass-through on them.
    if (ch.type === CHANNEL_TYPES.ALI) continue;
    // Runware takes an ARRAY of task objects, not an OpenAI image request. Passing the
    // raw body through skips the adaptor's conversion and the upstream answers
    // invalidPayloadFormat for every generation, so a stale flag is cleared, not skipped.
    // Cloudflare Workers AI is the same case: /run/<model> takes {prompt, width, height}
    // and answers "Additional or unevaluated properties" to an OpenAI image body.
    const runware = ch.type === CHANNEL_TYPES.RUNWARE;
    const nativeShape = runware || ch.type === CHANNEL_TYPES.CLOUDFLARE;
    const served = parseModelList(ch.models).filter(
      (name) => !isRoutingOnlyAlias(name),
    );
    const isMedia = served.some((name) => inferModelType(name) !== "text");
    if (!isMedia && !runware) continue;
    // Gemini (24) covers BOTH task models (veo/imagen, native-shape bodies that need
    // pass-through) and chat-completions image models (gemini-*-image), which are sent as an
    // OpenAI `messages` body. Passing that through skips the gateway's messages -> contents
    // conversion and the native API rejects it with "contents is required". Only task-routed
    // Gemini channels get pass-through.
    const wantPassThrough =
      !nativeShape &&
      (ch.type !== CHANNEL_TYPES.GEMINI ||
        served.some((name) => getTaskModelOverride(name)));
    const ok = await patchSetting(target, ch, (setting) => {
      if (setting.pass_through_body_enabled === wantPassThrough) return false;
      setting.pass_through_body_enabled = wantPassThrough;
      return true;
    });
    if (!ok) continue;
    changed++;
    consola.info(
      t(
        wantPassThrough
          ? "CORE.METADATA.CHANNEL_PASSTHROUGH_ENABLED"
          : "CORE.METADATA.CHANNEL_PASSTHROUGH_DISABLED",
        { name: ch.name },
      ),
    );
  }
  return changed;
}

// disableThinking is a PER-PROVIDER opt-in: a provider's enabledModels
// metadata.disableThinking only affects THAT provider's channels. Channels are
// named `${sanitizeGroupName(provider)}-${sanitizeGroupName(model)}`, so we scope
// each provider's globs to channels whose name carries its sanitized prefix.
function buildDisableThinkingByProvider(
  config: RuntimeConfig,
): { prefix: string; globs: string[] }[] {
  const out: { prefix: string; globs: string[] }[] = [];
  for (const provider of config.providers) {
    const metaByModel = getMetadataFromEnabledModels(provider.enabledModels);
    const globs = Object.entries(metaByModel)
      .filter(([, meta]) => meta.disableThinking)
      .map(([glob]) => glob);
    if (globs.length > 0) {
      out.push({ prefix: `${sanitizeGroupName(provider.name)}-`, globs });
    }
  }
  return out;
}

function buildConfiguredProviderPrefixes(config: RuntimeConfig): string[] {
  return config.providers.map(
    (provider) => `${sanitizeGroupName(provider.name)}-`,
  );
}

// The vendor's kind-wide override (Gemini rejecting top_k and friends) is
// applied when a channel is CREATED, so channels that predate the entry never
// got it: the 75 Google lanes kept an empty override for three weeks and 400d
// on every client that sends a frequency penalty.
function buildVendorParamOverrideByProvider(
  config: RuntimeConfig,
): { prefix: string; override: string }[] {
  const out: { prefix: string; override: string }[] = [];
  for (const provider of config.providers) {
    const override =
      provider.type === "openai-compatible" && provider.paramOverride
        ? JSON.stringify(provider.paramOverride)
        : undefined;
    if (override) {
      out.push({
        prefix: `${sanitizeGroupName(provider.name)}-`,
        override,
      });
    }
  }
  return out;
}

// set and round are the value clamps channelParamOverride writes (temperature
// above a lane's ceiling). Left out, the first clamp written became "someone
// else's" and no later rule edit could change or clear it.
const SYNC_AUTHORED_MODES = new Set(["delete", "set", "round"]);

function isSyncAuthoredParamOverride(raw: string): boolean {
  if (raw === DISABLE_THINKING_PARAM_OVERRIDE) return true;
  try {
    const v: unknown = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) return false;
    const o = v as Record<string, unknown>;
    if (Object.keys(o).length !== 1 || !Array.isArray(o.operations))
      return false;
    return o.operations.every(
      (op) =>
        !!op &&
        typeof op === "object" &&
        SYNC_AUTHORED_MODES.has(String((op as Record<string, unknown>).mode)) &&
        typeof (op as Record<string, unknown>).path === "string",
    );
  } catch {
    return false;
  }
}

async function reconcileParamOverride(
  target: NewApiClient,
  channels: Channel[],
  config: RuntimeConfig,
): Promise<number> {
  const byProvider = buildDisableThinkingByProvider(config);
  const vendorOverrides = buildVendorParamOverrideByProvider(config);
  const configuredPrefixes = buildConfiguredProviderPrefixes(config);
  const marketplacePrefixes = config.providers
    .filter((provider) => MARKETPLACE_KINDS.has(provider.type))
    .map((provider) => `${sanitizeGroupName(provider.name)}-`);
  const rules = config.channelParamOverride;
  if (
    byProvider.length === 0 &&
    vendorOverrides.length === 0 &&
    rules.length === 0
  )
    return 0;

  let changed = 0;
  for (const ch of channels) {
    // A marketplace lane's override is its seller pins or bid headers, which
    // only its own run can rebuild; an si pin is a plain `set` and read as ours.
    if (marketplacePrefixes.some((prefix) => ch.name.startsWith(prefix)))
      continue;
    const current = ch.param_override?.trim() || undefined;

    // A run only reconciles channels of the providers ITS OWN config declares.
    // The cluster config carries 3 providers while the database holds every
    // vendor, so without this the scheduled job cleared the override off all 75
    // Google lanes it knows nothing about and Gemma 400d on frequency_penalty.
    // An explicit channelParamOverride glob still applies: those name channels
    // directly rather than deriving them from a provider.
    const configured = configuredPrefixes.some((prefix) =>
      ch.name.startsWith(prefix),
    );
    const namedByRule = rules.some((r) =>
      matchesAnyPattern(ch.name, r.channels),
    );
    if (!configured && !namedByRule) continue;

    // Only a provider that owns this channel (name prefix) may flag it, so
    // One provider's glm globs never touch other providers' channels that serve GLM fine.
    // A channel with no owner-provider wants no override, so a stale thinking
    // override on it (e.g. from an earlier unscoped run) gets cleared.
    const owner = byProvider.find((p) => ch.name.startsWith(p.prefix));
    const wantsDisable =
      owner !== undefined &&
      parseModelList(ch.models).some(
        (name) =>
          !isRoutingOnlyAlias(name) && matchesAnyPattern(name, owner.globs),
      );
    const vendorOverride = vendorOverrides.find((v) =>
      ch.name.startsWith(v.prefix),
    )?.override;
    const desired = applyChannelParamOverride(
      ch.name,
      wantsDisable ? DISABLE_THINKING_PARAM_OVERRIDE : vendorOverride,
      rules,
    );
    if (current === desired) continue;
    // Preserve an override the sync did not author (e.g. Claude 1m sets a
    // header). Everything the sync writes is the thinking override or plain
    // delete operations, so anything else is someone else's to keep.
    if (current && !isSyncAuthoredParamOverride(current)) continue;

    const ok = await target.updateChannel({
      ...ch,
      param_override: desired ?? "",
    });
    if (ok) {
      ch.param_override = desired;
      changed++;
      consola.info(
        t("CORE.METADATA.CHANNEL_PARAM_OVERRIDE_SET", {
          name: ch.name,
          action: desired ? "set" : "cleared",
        }),
      );
    }
  }
  return changed;
}

// systemPrompt injection (channel.setting.system_prompt) is otherwise written
// only when a channel is CREATED by a full sync run. Reconcile it onto EXISTING
// channels too: match each channel's published model names against the config
// globs and set/clear the prompt to match. Runs on every metadata + full sync so
// editing the prompt/scope propagates without recreating channels.
export async function reconcileSystemPrompt(
  target: NewApiClient,
  channels: Channel[],
  config: RuntimeConfig,
): Promise<number> {
  const rules = config.systemPrompt ?? [];
  if (rules.length === 0) return 0;

  let changed = 0;
  for (const ch of channels) {
    const rule = rules.find(
      (r) =>
        (!r.providers || r.providers.includes(ch.tag ?? "")) &&
        parseModelList(ch.models).some(
          (name) =>
            !isRoutingOnlyAlias(name) && matchesAnyPattern(name, r.models),
        ),
    );

    const wantPrompt = rule?.prompt ?? "";
    const wantOverride = rule ? rule.override === true : false;
    const ok = await patchSetting(target, ch, (setting) => {
      const curPrompt =
        typeof setting.system_prompt === "string" ? setting.system_prompt : "";
      const curOverride = setting.system_prompt_override === true;
      if (curPrompt === wantPrompt && curOverride === wantOverride)
        return false;
      if (wantPrompt) {
        setting.system_prompt = wantPrompt;
        setting.system_prompt_override = wantOverride;
      } else {
        delete setting.system_prompt;
        delete setting.system_prompt_override;
      }
      return true;
    });
    if (!ok) continue;
    changed++;
    consola.info(
      t("CORE.METADATA.CHANNEL_SYSTEM_PROMPT_SET", {
        name: ch.name,
        action: wantPrompt ? "set" : "cleared",
      }),
    );
  }
  return changed;
}

// data_policy is otherwise written only when a full run emits a channel. Sets it
// on existing channels by tag, for providers this config declares only: the
// cluster config holds three providers, and clearing every other tag's policy
// would wipe what a local run published.
export async function reconcileDataPolicy(
  target: NewApiClient,
  channels: Channel[],
  config: RuntimeConfig,
): Promise<number> {
  const byTag = dataPolicyByTag(config.providers);
  if (byTag.size === 0) return 0;

  let changed = 0;
  for (const ch of channels) {
    const want = ch.tag ? byTag.get(ch.tag) : undefined;
    if (!want) continue;
    const ok = await patchSetting(target, ch, (setting) => {
      if (sameDataPolicy(readDataPolicy(setting.data_policy), want))
        return false;
      setting.data_policy = want;
      return true;
    });
    if (!ok) continue;
    changed++;
    consola.info(t("CORE.METADATA.CHANNEL_DATA_POLICY_SET", { name: ch.name }));
  }
  return changed;
}

// What a re-seed would change on an existing row, and why. Pure so the reasons
// can be logged and the churn diagnosed from the cluster log.
function planRowPatch(
  name: string,
  existing: ModelMeta,
  computed: {
    merged: Record<string, unknown> | undefined;
    vendorId: number | undefined;
    tags: string;
    description: string | undefined;
    isImageChannel: boolean;
  },
): { patch: Partial<ModelMeta>; reasons: string[] } {
  const patch: Partial<ModelMeta> = {};
  const reasons: string[] = [];
  const { merged, vendorId, tags, description } = computed;

  if (
    merged &&
    stringify(parseJsonObject(existing.metadata)) !== stringify(merged)
  ) {
    patch.metadata = JSON.stringify(merged);
    const was = parseJsonObject(existing.metadata);
    const fields = [...new Set([...Object.keys(was), ...Object.keys(merged)])]
      .filter((k) => stringify(was[k]) !== stringify(merged[k]))
      .sort();
    reasons.push(`metadata(${fields.join(" ")})`);
  }
  if (vendorId != null && existing.vendor_id !== vendorId) {
    patch.vendor_id = vendorId;
    reasons.push(`vendor(${existing.vendor_id ?? "none"}->${vendorId})`);
  }

  // Overwrite when we have a description AND it differs; a truncated stored value
  // is replaced by the fuller re-seeded text (do not clobber a full one with a
  // truncated one).
  const descriptionChanged =
    !!description &&
    !contradictsFamily(name, description) &&
    description !== (existing.description ?? "") &&
    !(
      looksTruncated(description) &&
      !!existing.description &&
      !looksTruncated(existing.description)
    );
  if (descriptionChanged) {
    patch.description = description;
    reasons.push("description");
  } else if (
    !!existing.description &&
    contradictsFamily(name, existing.description)
  ) {
    // Rows seeded before the description ranker landed can hold a blurb belonging
    // to a different model family; the sources no longer offer that text, so only
    // clearing heals them.
    patch.description = "";
    reasons.push("description(stale family)");
  }

  // The first tag drives the UI modality tab. A full sync builds the richest
  // tags; only correct the row when its leading tag is missing or the WRONG
  // type, so a good full-sync tag set is never clobbered. A context-size tag on
  // an image model is always wrong and the full sync will not remove it.
  const liveFirstTag = (existing.tags ?? "").split(",")[0]?.trim();
  const wantFirstTag = tags.split(",")[0];
  const staleContextTag =
    computed.isImageChannel &&
    (existing.tags ?? "")
      .split(",")
      .some((tag) => /^\d+(\.\d+)?[KM]?$/.test(tag.trim()));
  if (staleContextTag || (!!wantFirstTag && liveFirstTag !== wantFirstTag)) {
    patch.tags = tags;
    reasons.push(`tags(${liveFirstTag || "none"}->${wantFirstTag})`);
  }

  // Classifiers seeded while "moderation" still inferred as image carry an
  // image-generation endpoint; only the create path sets endpoints, so a
  // re-seed alone never heals the row.
  const wantEndpoints = isModerationModel(name)
    ? inferEndpoints(name)
    : undefined;
  if (!!wantEndpoints && (existing.endpoints ?? "") !== wantEndpoints) {
    patch.endpoints = wantEndpoints;
    reasons.push("endpoints");
  }
  return { patch, reasons };
}

// The metadata Job is killed at 20 minutes, and a killed tick also loses the
// option flush that follows re-verify: no lane starts later than this.
const REVERIFY_START_BEFORE_MS = 11 * 60_000;
const REVERIFY_FINISH_BEFORE_MS = 16 * 60_000;

export async function runMetadataSync(
  config: RuntimeConfig,
  opts?: { dryRun?: boolean },
): Promise<MetadataSyncResult> {
  const startedAt = Date.now();
  const dryRun = opts?.dryRun === true;
  const target = dryRun
    ? new DryRunClient(config.target, "target")
    : new NewApiClient(config.target, "target");
  const health = await target.healthCheck();
  if (!health.ok)
    throw new Error(
      t("ERROR.TARGET_HEALTH_CHECK_FAILED", {
        detail: health.error ?? "unknown",
      }),
    );

  const result: MetadataSyncResult = {
    total: 0,
    created: 0,
    patched: 0,
    skipped: 0,
    failed: 0,
    failedModels: [],
    renamedChannels: 0,
    renamedGroups: 0,
    passThroughEnabled: 0,
    paramOverrideChanged: 0,
    systemPromptChanged: 0,
    dataPolicyChanged: 0,
    optionErrors: [],
  };

  if (dryRun) {
    printGroupRenamePlan(planGroupRenames(await target.listChannels(), config));
    result.dryRun = true;
  }

  const filter = config.modelFilter ?? [];
  const inScope = (name: string) =>
    filter.length === 0 || matchesAnyPattern(name, filter);

  const [
    basellmEntries,
    openRouterDescriptions,
    existingModels,
    vendors,
    gatewayChannels,
  ] = await Promise.all([
    fetchBasellmEntries(),
    fetchOpenRouterDescriptions(),
    target.listModels(),
    target.listVendors(),
    target.listChannels(),
  ]);
  // On stock new-api the admin's own channels, models, prices and groups share
  // the gateway, so every step below sees only the channels this sync owns.
  const vanilla = !(await target.ctx.caps()).syncRoutes;
  const channels = vanilla
    ? ownedChannels(gatewayChannels, config)
    : gatewayChannels;
  const sources = await fetchAllPricingSources(basellmEntries, config);
  const reverseMapping = buildReverseMapping(config.modelMapping);
  const vendorIdCache = new Map<string, number | undefined>();

  result.renamedChannels = await normalizePublishedNames(
    target,
    channels,
    config,
  );
  // Before anything downstream reads channel names.
  const store = await OptionStore.load(target);
  if (vanilla)
    store.restrictRescaleTo(new Set(config.providers.map((p) => p.name)));
  result.renamedGroups = await applyGroupRenames(
    target,
    planGroupRenames(channels, config),
    store,
    channels,
  );

  result.passThroughEnabled = await reconcilePassThrough(target, channels);
  result.paramOverrideChanged = await reconcileParamOverride(
    target,
    channels,
    config,
  );
  result.systemPromptChanged = await reconcileSystemPrompt(
    target,
    channels,
    config,
  );
  result.dataPolicyChanged = await reconcileDataPolicy(
    target,
    channels,
    config,
  );

  const existingByName = new Map<string, ModelMeta>();
  for (const m of existingModels)
    if (m.model_name) existingByName.set(m.model_name, m);
  // Same inference as diff.ts: vanilla new-api has no metadata column, so its
  // rows never carry the field and a metadata patch there is a no-op that
  // would count as "patched" on every run.
  const supportsMetadata =
    !vanilla &&
    (existingModels.length === 0 ||
      existingModels.some((m) => m.metadata !== undefined));

  const allNames = new Set<string>([
    ...(vanilla ? [] : existingByName.keys()),
    ...publishedNamesFromChannels(channels),
  ]);
  const names = [...allNames].filter(inScope).sort();

  // Descriptions live in the models.description COLUMN (not the metadata JSON) and
  // are written only by a full sync run; re-seed them here too so a `metadata` run
  // picks up the full OpenRouter-frontend/ePhone text without a full run.
  const descriptionMap = buildMetadataMap({
    modelNames: new Set([...names, ...names.map((n) => toBareName(n))]),
    basellmEntries,
    openRouterDescriptions,
    modelMapping: config.modelMapping,
  });

  consola.info(t("CORE.METADATA.RESEED_START", { count: names.length }));
  result.total = names.length;

  const aiHordeModels = buildAiHordeModels(channels);
  const runwareModels = buildRunwareModels(channels);
  const typeSafeModels = buildTypeSafeModels(channels);
  const imageChannelModels = new Set([...aiHordeModels, ...runwareModels]);

  // Diffusion checkpoints are named after the checkpoint, not its host, so name
  // inference mis-attributes them to whichever brand the name happens to contain:
  // nova-furry-xl reads as Amazon, autismmix-sdxl as Stability AI, juggernaut-xl as
  // AI Horde. The serving channel is the only reliable signal for these.
  // First writer wins, so a checkpoint served by both channels keeps one stable label
  // rather than flipping with channel order.
  const vendorByChannel = new Map<string, string>();
  for (const name of aiHordeModels) vendorByChannel.set(name, "aihorde");
  for (const name of runwareModels)
    if (!vendorByChannel.has(name)) vendorByChannel.set(name, "runware");
  for (const name of typeSafeModels)
    if (!vendorByChannel.has(name))
      vendorByChannel.set(name, inferVendorFromModelName(name) ?? "typesafe");

  const publishedBase = new Map(
    config.providers.flatMap((p) =>
      Object.entries(p.publishAs ?? {}).map(([base, published]) => [
        published,
        base,
      ]),
    ),
  );
  for (const name of names) {
    // `{model}:free` published names have no `:free` key in the pricing sources;
    // fall back to the bare base so the alias inherits the real metadata.
    const modelType = imageChannelModels.has(name)
      ? "image"
      : inferModelType(name);
    // A provider split off the shared name (its publishAs) is the same model.
    // publishAs also renames raw upstream ids to plain names; only a name the
    // sources do not know (a split like `or-x`) falls back to the id it came from.
    const aliasBase = publishedBase.get(name);
    const lookupName =
      aliasBase &&
      !knowsModel(resolveSourceMetadata(name, sources, reverseMapping))
        ? aliasBase
        : name;
    const baseStored =
      lookupName !== name
        ? parseJsonObject(existingByName.get(lookupName)?.metadata)
        : undefined;
    const merged =
      buildModelMetadata({
        modelName: lookupName,
        sources,
        reverseMapping,
        override: baseStored,
        modelType,
      }) ??
      buildModelMetadata({
        modelName: toBareName(lookupName),
        sources,
        reverseMapping,
        modelType,
      });

    // A checkpoint name can fuzzy-match a text model in the pricing sources
    // (flux-1-dev-runware picks up flux-1-dev's chat entry), which then renders a
    // context window on a model that has no such thing.
    if (merged && imageChannelModels.has(name)) {
      delete merged.maxInputTokens;
      delete merged.contextWindow;
      delete merged.maxOutputTokens;
      if (merged.mode === "chat") merged.mode = "image";
    }

    const canonical =
      vendorByChannel.get(name) ?? inferVendorFromModelName(name);
    const vendorId = canonical
      ? await resolveVendorId(target, vendors, vendorIdCache, canonical)
      : undefined;

    const existing = existingByName.get(name);

    const tags = buildTags(name, sources, reverseMapping, imageChannelModels);

    // Prefer the fuller of OpenRouter-frontend (descriptionMap) vs the pricing
    // sources (ePhone), matching the full-sync desired-models logic.
    const orDescription =
      descriptionMap.get(name)?.description ??
      descriptionMap.get(toBareName(name))?.description;
    const sourceDescription = resolveSourceMetadata(
      name,
      sources,
      reverseMapping,
    ).description;
    const description =
      configuredDescription(name) ??
      pickBetterDescription(orDescription, sourceDescription);

    if (!existing) {
      const created = await target.createModel({
        model_name: name,
        ...(vendorId != null ? { vendor_id: vendorId } : {}),
        ...(merged ? { metadata: JSON.stringify(merged) } : {}),
        ...(description ? { description } : {}),
        endpoints: typeSafeModels.has(name)
          ? TYPESAFE_ENDPOINTS
          : inferEndpoints(name),
        tags,
        status: 1,
      });
      if (created) result.created++;
      else {
        result.failed++;
        result.failedModels.push(name);
      }
      continue;
    }

    const row = planRowPatch(name, existing, {
      merged: supportsMetadata ? merged : undefined,
      vendorId,
      tags,
      description,
      isImageChannel: imageChannelModels.has(name),
    });
    if (row.reasons.length === 0) {
      result.skipped++;
      continue;
    }
    consola.info(`[metadata] patch ${name}: ${row.reasons.join(", ")}`);
    const patched = { ...existing, ...row.patch };
    if (await target.updateModel(patched)) {
      result.patched++;
    } else {
      result.failed++;
      result.failedModels.push(name);
    }
  }

  syncRateLimitOptions(store, config, allNames, inScope);

  // Order matters: grid collapse overrides the pipeline's flat prices, and
  // `:free` -> 0 overrides both.
  const snap: TargetSnapshot = {
    channels,
    models: existingModels,
    vendors,
    options: store.raw(),
    vanilla: !(await target.ctx.caps()).syncRoutes,
  };
  await syncUpstreamPricing(store, config, snap, inScope, target);
  // Re-verify sends live probes and disables lanes on a fail, so a preview skips it.
  if (dryRun) consola.info(t("CORE.METADATA.DRY_RUN_REVERIFY_SKIPPED"));
  else
    await reverifyLanes(
      target,
      config,
      startedAt + REVERIFY_START_BEFORE_MS,
      startedAt + REVERIFY_FINISH_BEFORE_MS,
    );

  try {
    const realized = await realizedMarketplaceRatios(config, channels);
    const current = store.object("GroupRatio");
    const changed: Record<string, number> = {};
    for (const [group, r] of realized) {
      const was = Number(current[group]);
      if (Number.isFinite(was) && Math.abs(was - r.ratio) <= was * 0.01)
        continue;
      changed[group] = r.ratio;
      consola.info(
        t("CORE.REALIZED.REPRICED", {
          provider: r.provider,
          group,
          from: Number.isFinite(was) ? was : "-",
          to: r.ratio,
          realized: r.realized.toFixed(4),
          requests: r.requests,
        }),
      );
    }
    if (Object.keys(changed).length > 0)
      store.setEntries("GroupRatio", changed);
  } catch (err) {
    consola.warn(
      t("CORE.REALIZED.SKIPPED", {
        reason: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  syncGridCollapse(store, config, inScope);

  const freeNames = [...allNames]
    .filter((name) => name.endsWith(":free") && inScope(name))
    .sort();
  syncFreePricing(store, freeNames, channels, inScope);
  const flushed = await store.flush(target, channels);
  // The metadata tick re-bases models silently otherwise; a moved ModelRatio
  // is exactly what re-prices every other provider's lanes.
  if (flushed.written.length > 0)
    consola.info(`[metadata] options written: ${flushed.written.join(", ")}`);
  const unpriced = (await OptionStore.load(target)).unpricedLiveModels(
    channels,
  );
  printPricingAudit(flushed, unpriced);
  result.optionErrors.push(
    ...flushed.errors.map((e) => `${e.key}: ${e.message}`),
  );
  if (unpriced.length > 0)
    result.optionErrors.push(
      `${unpriced.length} model(s) on enabled channels carry no price: ${unpriced.join(", ")}`,
    );

  // Keep the guest token's allowed-models in step with the served `:free`
  // catalog. Deliberately NOT freeNames: that list is inScope-filtered, and
  // model_limits is a wholesale overwrite, so a scoped run would evict every
  // free model outside its scope. Guest model limits are a route of our gateway only.
  if (!vanilla) await updateGuestTokenIfConfigured(target, channels);

  return result;
}

// Re-price the models current channels serve from a dry-run provider pipeline
// (read-only pricing fetch, canonical vote, cap, priceAdjustment; no probes, no
// tokens), touching only the names those channels publish.
// Re-verification of live a7 lanes on the cron's cadence: the full sync only
// probes candidates, and a lane that is already live is never one.
async function reverifyLanes(
  target: NewApiClient,
  config: RuntimeConfig,
  startBefore: number,
  finishBefore: number,
): Promise<void> {
  const a7Providers = config.providers.flatMap((p) =>
    p.type === "a7" && p.reverify ? [p] : [],
  );
  if (a7Providers.length === 0) return;
  const verdicts = config.verdictStore
    ? new VerdictStore(config.verdictStore)
    : null;
  await loadVerdictCache(verdicts ?? undefined);
  setLedgerCostFactors(config.providers);
  setAuthenticityPassLifetimes(config.providers);
  await loadAnswerFingerprints(verdicts ?? undefined);
  await loadLaneKeys(
    verdicts ?? undefined,
    a7Providers.map((p) => p.name),
  );
  setAuthenticityObserveOnly(
    config.authenticity?.observeOnly,
    config.authenticity?.foreignNeedsBothProbes,
  );
  setGeminiSourceProbe(config.authenticity?.geminiSourceProbe);
  setSelfReferenceAllowed(
    Object.fromEntries(
      config.providers.flatMap((p) =>
        p.selfReferenceAllowed ? [[p.name, p.selfReferenceAllowed]] : [],
      ),
    ),
  );
  setProviderNothink(
    Object.fromEntries(
      config.providers.flatMap((p) =>
        p.nothinkModels ? [[p.name, p.nothinkModels]] : [],
      ),
    ),
  );
  setReasoningRequired(
    config.authenticity?.requireReasoning,
    config.authenticity?.reasoningWhitelist,
    config.authenticity?.nothinkModels,
  );
  setProbeOverrides(config.probeOverrides);
  setAnthropicReplyDenylist(config.authenticity?.anthropicReplyDenylist);
  setAnswerFingerprintOptions(config.authenticity?.answerFingerprint);
  setPrefixPolicy(config.authenticity?.prefix);
  // The market or the gateway being unreachable for a tick is not a failed
  // sync: the lanes keep their verdicts and the next tick tries again.
  let liveChannels: Channel[];
  try {
    liveChannels = await target.listChannels();
    if (!(await target.ctx.caps()).syncRoutes)
      liveChannels = ownedChannels(liveChannels, config);
  } catch (err) {
    consola.warn(
      t("CORE.REVERIFY.SKIPPED", {
        provider: a7Providers.map((p) => p.name).join(","),
        reason: err instanceof Error ? err.message : String(err),
      }),
    );
    return;
  }
  for (const p of a7Providers) {
    try {
      const costFrom = Math.floor(Date.now() / 1000);
      const r = await reverifyLiveLanes(
        p,
        config,
        target,
        liveChannels,
        startBefore,
        finishBefore,
      );
      consola.info(t("CORE.REVERIFY.SUMMARY", { provider: p.name, ...r }));
      if (r.due > 0)
        await recordRelayProbeCostRun(
          p.name,
          "reverify",
          new NewApiClient(p, p.name).ctx,
          costFrom,
        );
    } catch (err) {
      consola.warn(
        t("CORE.REVERIFY.SKIPPED", {
          provider: p.name,
          reason: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }
  await flushAllLaneKeys();
  await judgeAndPushAnswerFingerprints(
    sourceOfFor(config),
    verdicts ?? undefined,
  );
  if (verdicts) {
    await pushVerdictCache(verdicts);
    await pushPrefixClusters(verdicts).catch(() => undefined);
  } else saveVerdictCache();
  await flushProbeIds(verdicts);
  await flushProbeCosts(verdicts);
}

async function syncUpstreamPricing(
  store: OptionStore,
  config: RuntimeConfig,
  snap: TargetSnapshot,
  inScope: (name: string) => boolean,
  target: NewApiClient,
): Promise<void> {
  const served = [
    ...modelsOnChannels(snap.channels, {
      enabledOnly: false,
      includeAliases: false,
    }),
  ].filter(inScope);
  if (served.length === 0) return;

  // Only adaptors whose discovery is a read-only pricing fetch that honors
  // dryRun end to end carry metadataReprice: the others still run live discovery
  // probes even under dryRun and would burn upstream test traffic.
  const newapiConfig: RuntimeConfig = {
    ...config,
    providers: config.providers.filter(
      (p) => "metadataReprice" in p && p.metadataReprice,
    ),
  };
  if (newapiConfig.providers.length === 0) return;

  const result = await runProviderPipeline(newapiConfig, snap, {
    dryRun: true,
  });
  const opts = result.desired.options;

  // A served model the pipeline now flat-prices (modelPrice set) must NOT keep a
  // stale grid or ratio for the same name, or new-api would still bill the old
  // way. Clear those collisions; scoped to names we actually re-priced so we
  // never touch models priced elsewhere or left untouched.
  const flatPriced = new Set(served.filter((name) => name in opts.modelPrice));
  // The reverse for text: a stale per-call sticker would be billed ahead of the ratio.
  const tokenPriced = new Set(
    served.filter(
      (name) =>
        name in opts.modelRatio &&
        !(name in opts.modelPrice) &&
        inferModelType(name) === "text",
    ),
  );

  let changedKeys = 0;
  const counted = new Set<string>();
  for (const key of MODEL_OPTION_KEYS) {
    if (key === "ModelRequestRateLimitModels") continue;
    const computed: Record<string, unknown> = opts[MODEL_OPTION_FIELD[key]];
    const map = store.object(key);
    const set: Record<string, unknown> = {};
    const del: string[] = [];
    const clearsForFlat =
      key === "ModelRatio" ||
      key === "CompletionRatio" ||
      key === "ModelGridPricing";
    const clearsForToken = key === "ModelPrice" || key === "ModelQuotaType";
    for (const name of served) {
      if (name in computed) {
        counted.add(name);
        if (stringify(map[name]) !== stringify(computed[name])) {
          set[name] = computed[name];
          changedKeys++;
        }
      } else if (
        name in map &&
        ((clearsForFlat && flatPriced.has(name)) ||
          (clearsForToken && tokenPriced.has(name)))
      ) {
        del.push(name);
        changedKeys++;
      }
    }
    store.setEntries(key, set);
    store.deleteEntries(key, del);
  }

  // GroupRatio is keyed by channel-group name (not model name), so it falls
  // outside the served-name intersection above. The dry-run pipeline only emits
  // group ratios for in-scope newapi channels, so merge those over the live map
  // (preserving every out-of-scope group). This is what carries the per-request
  // upstream-cost x adjustment group ratio computed in compute.ts.
  if (Object.keys(opts.groupRatio).length > 0) {
    const gr = store.object("GroupRatio");
    for (const [group, ratio] of Object.entries(opts.groupRatio))
      if (gr[group] !== ratio) changedKeys++;
    // AutoGroups + UserUsableGroups are channel-routing membership, not pricing,
    // so the apply path normally owns them. But a partial `sync run` can erode
    // them: a group present in abilities + GroupRatio yet absent from AutoGroups
    // is invisible (the auto token can't route to it, so the catalog hides the
    // model). Only groups an ENABLED channel carries: the dry-run pipeline emits
    // every candidate merchant, probed or not, and publishing those hands the
    // token group picker pins that route nowhere.
    const routable = groupsOnChannels(snap.channels, { enabledOnly: true });
    const ownUsable: Record<string, string> = {};
    for (const [g, label] of Object.entries(opts.userUsableGroups))
      if (routable.has(g)) ownUsable[g] = label;
    const before = [store.autoGroups(), store.object("UserUsableGroups")].map(
      (v) => stringify(v),
    );
    store.mergeGroups({
      ratio: opts.groupRatio,
      usable: ownUsable,
      auto: opts.autoGroups.filter((g) => routable.has(g)),
    });
    const after = [store.autoGroups(), store.object("UserUsableGroups")].map(
      (v) => stringify(v),
    );
    changedKeys += before.filter((v, i) => v !== after[i]).length;
  }
  consola.info(
    t("CORE.METADATA.UPSTREAM_PRICING_SYNCED", {
      count: counted.size,
      changed: changedKeys,
    }),
  );

  await retireLanesOfGoneGroups(newapiConfig, snap.channels, target);

  // a7 pauses pins on merchant reprice and the paused lane errors (no
  // smart-routing fallback); accepting the price notices here puts pin upkeep
  // on the metadata cron's cadence instead of the full-sync's.
  for (const p of config.providers) {
    if (p.type !== "a7") continue;
    const pins = await acceptPriceNotices(p);
    consola.info(
      `[${p.name}] price changes accepted: ${pins.accepted}, left paused: ${pins.leftPaused}`,
    );
    const unpinned = await retireUnpinnedLanes(p, snap.channels, (id) =>
      target.deleteChannel(id),
    );
    if (unpinned.skipped)
      consola.warn(
        `[${p.name}] unpinned lane check skipped: ${unpinned.skipped}`,
      );
    else if (unpinned.retired.length)
      consola.warn(
        `[${p.name}] retired ${unpinned.retired.length} unpinned lane(s): ${unpinned.retired.join(", ")}`,
      );
  }
}

// A lane whose upstream group is gone can no longer be priced, and its key may
// already bill another group.
async function retireLanesOfGoneGroups(
  config: RuntimeConfig,
  channels: Channel[],
  target: NewApiClient,
): Promise<void> {
  for (const p of config.providers) {
    if (p.type !== "newapi") continue;
    const lanes = channels.filter((c) => c.tag === p.name && c.status === 1);
    const suffix = `-${p.name}`;
    try {
      const { groupRatios } = await new NewApiClient(p, p.name).fetchPricing();
      const gone = lanes.filter(
        (c) =>
          c.remark?.endsWith(suffix) &&
          !(c.remark.slice(0, -suffix.length) in groupRatios),
      );
      if (gone.length === 0) continue;
      const names = gone.map((c) => c.name).join(", ");
      if (gone.length > lanes.length / 2) {
        consola.warn(
          `[${p.name}] ${gone.length} of ${lanes.length} lanes lost their upstream group, kept as a likely glitch: ${names}`,
        );
        continue;
      }
      for (const c of gone) if (c.id) await target.deleteChannel(c.id);
      consola.warn(
        `[${p.name}] retired ${gone.length} lane(s) whose upstream group is gone: ${names}`,
      );
    } catch (err) {
      consola.warn(
        `[${p.name}] gone group check skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

// Collapse every config `modelPricingGrid` (across all providers) to a single
// flat per-request ModelPrice = the most expensive grid row, and clear the grid
// + any ratio for that name. new-api prices globally per model name, so a grid
// and a per-request provider of the same model cannot coexist; the max-row flat
// price bills consistently and never underbills regardless of resolution/channel.
function syncGridCollapse(
  store: OptionStore,
  config: RuntimeConfig,
  inScope: (name: string) => boolean,
): void {
  // Mapped published name -> flat max grid price (duration/mode grids, adaptor-handled).
  // Resolution grids (gemini-image 1K/2K/4K) are kept as real ModelGridPricing (the gateway
  // applies them via GetGridPrice); their base ModelPrice is the cheapest tier.
  const flat: Record<string, number> = {};
  const resolutionGrids: Record<string, Record<string, string | number>[]> = {};
  for (const provider of config.providers) {
    const grids = getPricingGridFromEnabledModels(provider.enabledModels);
    for (const [modelName, rows] of Object.entries(grids)) {
      const mapped = config.modelMapping?.[modelName] ?? modelName;
      if (!inScope(mapped)) continue;
      const isResolutionGrid =
        rows.length > 0 &&
        rows.every(
          (row) => typeof row.Resolution === "string" && row.Resolution !== "",
        );
      if (isResolutionGrid) {
        resolutionGrids[mapped] = rows;
        const min = rows.reduce((m, row) => {
          const p = Number(row.Pricing);
          return Number.isFinite(p) && p > 0 && p < m ? p : m;
        }, Infinity);
        if (Number.isFinite(min)) flat[mapped] = min;
        continue;
      }
      const max = rows.reduce((m, row) => {
        const p = Number(row.Pricing);
        return Number.isFinite(p) && p > m ? p : m;
      }, 0);
      if (max > 0) flat[mapped] = Math.max(flat[mapped] ?? 0, max);
    }
  }

  const names = Object.keys(flat);
  if (names.length === 0) return;
  const r4 = (n: number) => Math.round(n * 10000) / 10000;

  let changed = 0;
  const price = store.object("ModelPrice");
  const grid = store.object("ModelGridPricing");
  for (const name of names) {
    const flatPrice = r4(flat[name]!);
    if (price[name] !== flatPrice) {
      store.setEntries("ModelPrice", { [name]: flatPrice });
      changed++;
    }
    const rows = resolutionGrids[name];
    if (rows) {
      if (stringify(grid[name]) !== stringify(rows)) {
        store.setEntries("ModelGridPricing", { [name]: rows });
        changed++;
      }
    } else if (name in grid) {
      store.deleteEntries("ModelGridPricing", [name]);
      changed++;
    }
    for (const key of ["ModelRatio", "CompletionRatio", "ModelQuotaType"])
      if (name in store.object(key)) {
        store.deleteEntries(key, [name]);
        changed++;
      }
  }

  consola.info(
    t("CORE.METADATA.GRID_COLLAPSED", {
      count: names.length,
      changed,
    }),
  );
}

// Every served `:free` model is ratio 0, and so is every group serving one: the
// zero-balance billing gate keys off GroupRatio, and an unlisted group defaults
// to 1.0 (paid), which blocked $0 users from free GLM channels whose group the
// pipeline never wrote.
function syncFreePricing(
  store: OptionStore,
  freeNames: string[],
  channels: Channel[],
  inScope: (name: string) => boolean,
): void {
  if (freeNames.length === 0) return;

  let changed = 0;
  for (const key of ["ModelRatio", "CompletionRatio"]) {
    const map = store.object(key);
    const zero = freeNames.filter((name) => map[name] !== 0);
    store.setEntries(key, Object.fromEntries(zero.map((name) => [name, 0])));
    changed += zero.length;
  }

  const freeGroups = groupsOnChannels(
    channels.filter((ch) =>
      parseModelList(ch.models).some(
        (name) => name.endsWith(":free") && inScope(name),
      ),
    ),
    { enabledOnly: false },
  );
  const gr = store.object("GroupRatio");
  const zeroGroups = [...freeGroups].filter((g) => gr[g] !== 0);
  store.setEntries(
    "GroupRatio",
    Object.fromEntries(zeroGroups.map((g) => [g, 0])),
  );
  changed += zeroGroups.length;

  consola.info(
    t("CORE.METADATA.FREE_PRICING_SYNCED", {
      count: freeNames.length,
      changed,
    }),
  );
}

function syncRateLimitOptions(
  store: OptionStore,
  config: RuntimeConfig,
  publishedNames: Set<string>,
  inScope: (name: string) => boolean,
): void {
  if (!config.rateLimit) return;
  const desired = expandRateLimitModels(publishedNames, config.rateLimit);
  // A `--models` run manages only in-scope keys; the rest keep their value.
  const merged: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(
    store.object("ModelRequestRateLimitModels"),
  ))
    if (!inScope(k)) merged[k] = v;
  for (const [k, v] of Object.entries(desired)) merged[k] = v;
  store.replace("ModelRequestRateLimitModels", JSON.stringify(merged));
}

export function printMetadataSummary(result: MetadataSyncResult): void {
  if (result.dryRun) consola.info(t("CORE.METADATA.DRY_RUN_DONE"));
  consola.success(
    t("CORE.METADATA.RESEED_DONE", {
      patched: result.patched,
      skipped: result.skipped,
      failed: result.failed,
    }),
  );
  if (result.created > 0)
    consola.info(`[metadata] created ${result.created} missing model rows`);
  if (result.renamedChannels > 0)
    consola.info(
      `[metadata] renamed published names on ${result.renamedChannels} channels`,
    );
  if (result.renamedGroups > 0)
    consola.info(
      `[metadata] renamed ${result.renamedGroups} channels to their spliced group labels`,
    );
  if (result.passThroughEnabled > 0)
    consola.info(
      `[metadata] enabled body pass-through on ${result.passThroughEnabled} media channels`,
    );
  if (result.paramOverrideChanged > 0)
    consola.info(
      `[metadata] reconciled disable-thinking param_override on ${result.paramOverrideChanged} channels`,
    );
  if (result.systemPromptChanged > 0)
    consola.info(
      `[metadata] reconciled system_prompt on ${result.systemPromptChanged} channels`,
    );
  if (result.dataPolicyChanged > 0)
    consola.info(
      t("CORE.METADATA.DATA_POLICY_SUMMARY", {
        count: result.dataPolicyChanged,
      }),
    );
  if (result.failedModels.length > 0)
    consola.warn(
      t("CORE.METADATA.RESEED_FAILED_LIST", {
        items: result.failedModels.join(", "),
      }),
    );
  for (const error of result.optionErrors)
    consola.error(`[metadata] option error: ${error}`);
}
