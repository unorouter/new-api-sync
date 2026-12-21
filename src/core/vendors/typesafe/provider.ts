// No remote catalog; one channel per typesafe block, model list from config.
// Bypasses pricing/emit; synthesizes Channel directly (mirrors runware-image/provider.ts).
// Jev answers only the native decisions protocol (POST /v1/decisions), never chat, so the
// channel carries the gateway's TypeSafe type and the upstream decisions path in its setting.

import { CHANNEL_TYPES } from "@core/catalog/constants/channel-types";
import { sanitizeGroupName } from "@core/catalog/constants/patterns";
import type { RuntimeConfig } from "@core/config";
import { VerdictStore } from "@core/infra/verdict-store";
import type { Channel, ProviderReport } from "@core/types";
import type {
  OpenRouterProviderConfig,
  TypeSafeProviderConfig,
} from "@core/validations/config";
import {
  DEFAULT_KEY_DAILY_LIMIT_USD,
  openRouterKeyName,
  provisionStoredKeys,
} from "@core/vendors/openrouter/keys";
import { t } from "@server/i18n";

export const TYPESAFE_DEFAULT_DECISIONS_PATH = "/api/alpha/decisions";

export function keyFromAccount(
  providerConfig: TypeSafeProviderConfig,
  config: RuntimeConfig,
): OpenRouterProviderConfig | undefined {
  const account = (config.allProviders ?? config.providers).find(
    (p) => p.name === providerConfig.keyFrom,
  );
  return account?.type === "openrouter" ? account : undefined;
}

// A borrowed key is minted on the keyFrom block's account under the name
// `<keyFrom>/<block>`, tracked in this block's own key store object and renewed
// before it expires like every per model key of that account.
async function borrowedKey(
  providerConfig: TypeSafeProviderConfig,
  config: RuntimeConfig,
  dryRun: boolean,
): Promise<string | undefined> {
  const account = keyFromAccount(providerConfig, config);
  if (!account?.managementKey)
    throw new Error(
      t("CORE.TYPESAFE.KEY_FROM_INVALID", {
        name: providerConfig.name,
        keyFrom: providerConfig.keyFrom ?? "",
      }),
    );
  const name = openRouterKeyName(account.name, providerConfig.name);
  if (dryRun) {
    const stored = config.verdictStore
      ? await new VerdictStore(config.verdictStore).fetchProvisionedKeys(
          providerConfig.name,
        )
      : null;
    return stored?.get(name) ?? providerConfig.apiKey;
  }
  const provisioned = await provisionStoredKeys({
    account,
    managementKey: account.managementKey,
    storeName: providerConfig.name,
    verdictStore: config.verdictStore,
    storeRequired: true,
    requireStore: false,
    seed: providerConfig.apiKey
      ? new Map([[name, providerConfig.apiKey]])
      : undefined,
    guardrailOnReuse: true,
    keys: [
      {
        id: providerConfig.name,
        name,
        allowedModels: Object.entries(providerConfig.models).map(
          ([model, m]) => m.upstream ?? model,
        ),
        dailyLimitUsd:
          providerConfig.keyDailyLimitUsd ?? DEFAULT_KEY_DAILY_LIMIT_USD,
      },
    ],
  });
  return provisioned.keyById.get(providerConfig.name);
}

export async function buildTypeSafeChannels(
  providerConfig: TypeSafeProviderConfig,
  config: RuntimeConfig,
  dryRun: boolean,
): Promise<{
  channels: Channel[];
  report: ProviderReport;
}> {
  const report: ProviderReport = {
    name: providerConfig.name,
    success: false,
    groups: 0,
    models: 0,
    tokens: { created: 0, existing: 0, deleted: 0 },
  };

  const modelNames = Object.keys(providerConfig.models);
  if (modelNames.length === 0) {
    report.error = "typesafe: no models defined";
    return { channels: [], report };
  }

  let key: string | undefined;
  try {
    key = providerConfig.keyFrom
      ? await borrowedKey(providerConfig, config, dryRun)
      : providerConfig.apiKey;
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    return { channels: [], report };
  }
  if (!key) {
    report.error = t("CORE.TYPESAFE.NO_KEY", { name: providerConfig.name });
    return { channels: [], report };
  }

  const baseUrl = providerConfig.baseUrl.replace(/\/$/, "");
  const channelName =
    providerConfig.channelName ?? sanitizeGroupName(providerConfig.name);
  const tag = providerConfig.channelTag ?? providerConfig.name;

  const modelMapping: Record<string, string> = {};
  for (const [name, m] of Object.entries(providerConfig.models)) {
    if (m.upstream && m.upstream !== name) modelMapping[name] = m.upstream;
  }

  const channel: Channel = {
    name: channelName,
    type: CHANNEL_TYPES.TYPESAFE,
    key,
    base_url: baseUrl,
    models: modelNames.join(","),
    model_mapping:
      Object.keys(modelMapping).length > 0
        ? JSON.stringify(modelMapping)
        : undefined,
    setting: JSON.stringify({
      decisions_upstream_path:
        providerConfig.decisionsPath ?? TYPESAFE_DEFAULT_DECISIONS_PATH,
    }),
    group: channelName,
    priority: 0,
    weight: 1,
    status: 1,
    tag,
    remark: `TypeSafe decisions via ${providerConfig.name}`,
  };

  report.success = true;
  report.groups = 1;
  report.models = modelNames.length;
  return { channels: [channel], report };
}
