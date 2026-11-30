import type { RuntimeConfig } from "@core/config";
import type { Channel } from "@core/types";

/** Channels tagged with a configured provider: on stock new-api, the only ones the sync owns. */
export function ownedChannels(
  channels: Channel[],
  config: Pick<RuntimeConfig, "providers">,
): Channel[] {
  const names = new Set(config.providers.map((p) => p.name));
  return channels.filter((ch) => !!ch.tag && names.has(ch.tag));
}
