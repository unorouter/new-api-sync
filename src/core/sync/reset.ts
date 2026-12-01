import {
  groupsOnChannels,
  modelsOnChannels,
  matchesAnyPattern,
  parseModelList,
} from "@core/catalog/constants/patterns";
import type { RuntimeConfig } from "@core/config";
import { throwIfRunAborted } from "@core/infra/abort";
import { BASE_GROUPS, OptionStore } from "@core/sync/option-store";
import { MANAGED_OPTION_KEYS, MODEL_OPTION_KEYS } from "@core/types";
import type { Channel } from "@core/types";
import { NewApiClient } from "@core/vendors/newapi/client";
import { consola } from "consola";
import { t } from "@server/i18n";

function buildOptionResetValues(): Record<string, string> {
  return {
    UserUsableGroups: JSON.stringify({ auto: t("CORE.GROUPS.AUTO_LABEL") }),
    AutoGroups: "[]",
    DefaultUseAutoGroup: "true",
    "global.chat_completions_to_responses_policy": JSON.stringify({
      enabled: false,
      all_channels: false,
      channel_types: [1],
      model_patterns: [],
    }),
  };
}

export interface ResetResult {
  channelsDeleted: number;
  channelsUpdated: number;
  modelsDeleted: number;
  orphanModelsDeleted: number;
  tokensDeleted: number;
  optionsUpdated: string[];
}

export interface RunResetOptions {
  onlyProviders?: boolean;
}

export async function runReset(
  config: RuntimeConfig,
  opts?: RunResetOptions,
): Promise<ResetResult> {
  const target = new NewApiClient(config.target, "target");
  const providerNames = new Set(config.providers.map((p) => p.name));

  const hasOnly = !!opts?.onlyProviders;
  const modelGlobs = config.modelFilter ?? [];
  const hasModels = modelGlobs.length > 0;
  const hasAnyFilter = hasOnly || hasModels;

  let channelsDeleted = 0;
  let channelsUpdated = 0;
  const impactedModelNames = new Set<string>();
  // Stock new-api is shared with an admin: there only channels tagged with a
  // configured provider, the models they served and their groups are ours.
  const vanilla = !(await target.ctx.caps()).syncRoutes;
  const ownedOnly = hasOnly || vanilla;
  const deletedChannels: Channel[] = [];

  const channels = await target.listChannels();
  for (const channel of channels) {
    throwIfRunAborted();
    if (!channel.id || !channel.tag) continue;
    if (ownedOnly && !providerNames.has(channel.tag)) continue;

    if (hasModels) {
      const models = parseModelList(channel.models ?? "");
      const removed = models.filter((n) => matchesAnyPattern(n, modelGlobs));
      if (removed.length === 0) continue;
      const kept = models.filter((n) => !matchesAnyPattern(n, modelGlobs));
      if (kept.length === 0) {
        if (await target.deleteChannel(channel.id)) {
          channelsDeleted++;
          deletedChannels.push(channel);
          for (const name of removed) impactedModelNames.add(name);
        }
      } else if (
        await target.updateChannel({ ...channel, models: kept.join(",") })
      ) {
        channelsUpdated++;
      }
    } else if (await target.deleteChannel(channel.id)) {
      channelsDeleted++;
      deletedChannels.push(channel);
      if (ownedOnly) {
        for (const name of parseModelList(channel.models ?? ""))
          impactedModelNames.add(name);
      }
    }
  }

  // A model or group another channel still serves is not retired on stock.
  if (vanilla) {
    const remaining = await target.listChannels();
    const stillServed = modelsOnChannels(remaining, {
      enabledOnly: false,
      includeAliases: true,
    });
    for (const name of stillServed) impactedModelNames.delete(name);
  }

  let modelsDeleted = 0;
  const models = await target.listModels();
  for (const model of models) {
    throwIfRunAborted();
    if (!model.id) continue;
    // Stock new-api sets sync_official on every model, its own imports included.
    if (
      vanilla
        ? !impactedModelNames.has(model.model_name)
        : model.sync_official !== 1
    )
      continue;
    if (hasModels) {
      if (!matchesAnyPattern(model.model_name, modelGlobs)) continue;
    } else if (hasOnly) {
      if (!impactedModelNames.has(model.model_name)) continue;
    }
    if (await target.deleteModel(model.id)) modelsDeleted++;
  }

  throwIfRunAborted();
  const orphanModelsDeleted = hasAnyFilter
    ? 0
    : await target.cleanupOrphanedModels();

  let tokensDeleted = 0;
  // Guard against orphaning a live channel's key. Previously only built for
  // `--models` runs, so an `--only` run would have deleted unguarded had the
  // suffix ever matched; the naming bug below is the only reason it never did.
  const liveChannels = await target.listChannels();
  const liveChannelKeys = new Set(
    liveChannels.map((c) => c.key).filter(Boolean),
  );
  // The gateway omits `key` from every channel read, so on a target that has
  // channels this guard comes back empty and deleting would be deleting
  // unguarded. Skip the token sweep rather than orphan a live channel.
  const keysUnreadable = liveChannels.length > 0 && liveChannelKeys.size === 0;
  if (keysUnreadable)
    consola.warn(
      "reset: channel keys are not readable from the target, skipping the token sweep",
    );

  for (const provider of config.providers) {
    throwIfRunAborted();
    if (keysUnreadable) break;
    if (provider.type !== "newapi") continue;
    const client = new NewApiClient(provider, provider.name);
    const tokens = await client.listTokens();
    // Must mirror ensureTokens, which names tokens `<group>-<tokenPrefix>` where
    // tokenPrefix is `target.targetPrefix ?? provider.name`. Matching on
    // `-<provider>-<prefix>` looked plausible but no token is ever named that, so
    // this loop silently deleted nothing and always reported `Tokens: -0`.
    const suffix = `-${config.target.targetPrefix ?? provider.name}`;
    for (const token of tokens) {
      throwIfRunAborted();
      if (!token.name.endsWith(suffix)) continue;
      if (liveChannelKeys.has(token.key)) continue;
      if (await client.deleteToken(token.id)) tokensDeleted++;
    }
  }

  const optionsUpdated: string[] = [];
  if (!hasAnyFilter && vanilla) {
    const store = await OptionStore.load(target);
    const remaining = await target.listChannels();
    const liveGroups = groupsOnChannels(remaining, { enabledOnly: false });
    const retiredGroups = new Set(
      [...groupsOnChannels(deletedChannels, { enabledOnly: false })].filter(
        (g) => !liveGroups.has(g) && !BASE_GROUPS.has(g),
      ),
    );
    store.deleteEntries("GroupRatio", retiredGroups);
    store.pruneGroups(liveGroups, new Set(), retiredGroups);
    // Stock ships no "auto" user group; one under the sync's own label is the
    // sync's, and goes once no auto group beyond the stock default is left.
    if (
      store.object("UserUsableGroups").auto === t("CORE.GROUPS.AUTO_LABEL") &&
      store.autoGroups().every((g) => g === "default")
    )
      store.deleteEntries("UserUsableGroups", ["auto"]);
    for (const key of MODEL_OPTION_KEYS)
      store.deleteEntries(key, impactedModelNames);
    optionsUpdated.push(
      ...(await store.flush(target, await target.listChannels())).written,
    );
  } else if (!hasAnyFilter) {
    const store = await OptionStore.load(target);
    const resetValues = buildOptionResetValues();
    for (const key of MANAGED_OPTION_KEYS)
      store.replace(key, resetValues[key] ?? "{}");
    optionsUpdated.push(
      ...(await store.flush(target, await target.listChannels())).written,
    );
  }

  return {
    channelsDeleted,
    channelsUpdated,
    modelsDeleted,
    orphanModelsDeleted,
    tokensDeleted,
    optionsUpdated,
  };
}
