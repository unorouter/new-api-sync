import type { Channel, ModelMeta, Vendor } from "@core/types";
import { t } from "@server/i18n";
import consola from "consola";
import { NewApiClient } from "./client";
import { listChannels, listModels } from "./resources";
import type { NewApiConfig } from "./types";

function parseObject(json: string | undefined): Record<string, unknown> {
  if (!json) return {};
  try {
    const value: unknown = JSON.parse(json);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function changedKeys(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys]
    .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
    .sort();
}

function describe(value: unknown): string {
  const text = JSON.stringify(value);
  return text === undefined
    ? "unset"
    : text.length > 160
      ? `${text.slice(0, 160)}...`
      : text;
}

// Reads hit the gateway, every write is logged as what it would do and reported
// as a success, so a dry run walks the same path a real run takes.
export class DryRunClient extends NewApiClient {
  private channelsSeen = new Map<number, Channel>();
  private modelsSeen = new Map<number, ModelMeta>();
  private nextVendorId = -1;
  readonly planned: string[] = [];

  constructor(config: NewApiConfig, name?: string) {
    super(config, name);
  }

  private would(line: string): void {
    this.planned.push(line);
    consola.info(t("CORE.METADATA.DRY_RUN_WOULD", { action: line }));
  }

  override listChannels = async (): Promise<Channel[]> => {
    const channels = await listChannels(this.ctx);
    for (const ch of channels)
      if (ch.id != null) this.channelsSeen.set(ch.id, { ...ch });
    return channels;
  };

  override listModels = async (): Promise<ModelMeta[]> => {
    const models = await listModels(this.ctx);
    for (const m of models)
      if (m.id != null) this.modelsSeen.set(m.id, { ...m });
    return models;
  };

  override updateChannel = async (channel: Channel): Promise<boolean> => {
    const before =
      channel.id != null ? this.channelsSeen.get(channel.id) : undefined;
    const fields = before
      ? changedKeys(
          { ...before, setting: undefined },
          { ...channel, setting: undefined },
        )
      : ["(unknown before)"];
    const settingBefore = parseObject(before?.setting);
    const settingAfter = parseObject(channel.setting);
    const settingKeys = changedKeys(settingBefore, settingAfter);
    const detail = [
      ...fields,
      ...settingKeys.map(
        (k) =>
          `setting.${k} ${describe(settingBefore[k])} -> ${describe(settingAfter[k])}`,
      ),
    ];
    this.would(
      `update channel ${channel.name}: ${detail.join(", ") || "no change"}`,
    );
    if (channel.id != null) this.channelsSeen.set(channel.id, { ...channel });
    return true;
  };

  override createChannel = async (
    channel: Omit<Channel, "id">,
  ): Promise<number | null> => {
    this.would(`create channel ${channel.name}`);
    return null;
  };

  override deleteChannel = async (id: number): Promise<boolean> => {
    this.would(`delete channel ${this.channelsSeen.get(id)?.name ?? id}`);
    return true;
  };

  override createModel = async (
    model: Omit<ModelMeta, "id">,
  ): Promise<boolean> => {
    this.would(`create model ${model.model_name}`);
    return true;
  };

  override updateModel = async (model: ModelMeta): Promise<boolean> => {
    const before = model.id != null ? this.modelsSeen.get(model.id) : undefined;
    const fields = before
      ? changedKeys({ ...before }, { ...model })
      : ["(unknown before)"];
    this.would(
      `update model ${model.model_name}: ${fields.join(", ") || "no change"}`,
    );
    return true;
  };

  override deleteModel = async (id: number): Promise<boolean> => {
    this.would(`delete model ${this.modelsSeen.get(id)?.model_name ?? id}`);
    return true;
  };

  override createVendor = async (vendor: {
    name: string;
    icon?: string;
  }): Promise<Vendor | null> => {
    this.would(`create vendor ${vendor.name}`);
    const created: Vendor = {
      id: this.nextVendorId,
      name: vendor.name,
      icon: vendor.icon,
    };
    this.nextVendorId -= 1;
    return created;
  };

  override updateVendor = async (vendor: {
    id: number;
    name: string;
    icon?: string;
  }): Promise<boolean> => {
    this.would(`update vendor ${vendor.name}`);
    return true;
  };

  override cleanupOrphanedModels = async (): Promise<number> => {
    this.would("clean up orphaned models");
    return 0;
  };

  override fixAbilities = async (): Promise<{ clean: boolean }> => {
    this.would("rebuild abilities");
    return { clean: true };
  };

  override createToken = async (
    name: string,
    group: string,
  ): Promise<{ ok: boolean; key?: string }> => {
    this.would(`create token ${name} in group ${group}`);
    return { ok: true };
  };

  override deleteToken = async (id: number): Promise<boolean> => {
    this.would(`delete token ${id}`);
    return true;
  };

  override updateGuestTokenModelLimits = async (
    _guestKey: string,
    modelLimits: string,
  ): Promise<boolean> => {
    const count = modelLimits.split(",").filter(Boolean).length;
    this.would(`set the guest token model limits to ${count} model(s)`);
    return true;
  };

  override async updateOption(key: string, value: string): Promise<boolean> {
    const live = (await this.getOptions([key]))[key];
    this.would(
      `write option ${key} (${live?.length ?? 0} -> ${value.length} chars${live === value ? ", unchanged" : ""})`,
    );
    return true;
  }

  override async renameTokenGroup(
    from: string,
    to: string,
  ): Promise<number | null> {
    this.would(`rename token group ${from} -> ${to}`);
    return 0;
  }
}
