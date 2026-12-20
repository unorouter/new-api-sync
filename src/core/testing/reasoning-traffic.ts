import type { RuntimeConfig } from "@core/config";
import { laneBaseName, type ReasoningTraffic } from "@core/pricing/emit";
import { clickhouseLines } from "@core/sync/reconcile/gateway-logs";
import { isNothinkModel } from "@core/testing/runner";
import type { Channel } from "@core/types";

const WINDOW_HOURS = 24;

// The reasoning count sits inside admin_info, which JSONExtract cannot reach by path.
const QUERY = `
SELECT
  channel_id AS channelId,
  toUInt32(count()) AS replies,
  toUInt32(countIf(toUInt64OrZero(extract(other, '"reasoning_tokens":([0-9]+)')) > 0)) AS thinking
FROM logs
WHERE type = 2 AND channel_id IN {ids:Array(UInt32)}
  AND created_at >= {from:Int64}
  AND completion_tokens > 0
GROUP BY channel_id`;

/** Replies and thinking replies per live lane of a nothink model, keyed by `laneBaseName`. */
export async function reasoningTraffic(
  config: RuntimeConfig,
  channels: readonly Channel[],
): Promise<Map<string, ReasoningTraffic>> {
  const out = new Map<string, ReasoningTraffic>();
  const dbUrl = config.targetDb?.url;
  if (!dbUrl || !/^https?:/.test(dbUrl)) return out;
  const managed = new Set(config.providers.map((p) => p.name));
  const lanes = channels.filter((ch) => {
    const model = ch.models.split(",")[0]?.trim().toLowerCase() ?? "";
    return (
      ch.id != null &&
      !!ch.tag &&
      managed.has(ch.tag) &&
      isNothinkModel(ch.tag, model.split("/").pop() ?? model)
    );
  });
  if (lanes.length === 0) return out;
  const byId = new Map(lanes.map((ch) => [ch.id, ch]));
  const lines = await clickhouseLines(dbUrl, QUERY, {
    ids: `[${lanes.map((ch) => ch.id).join(",")}]`,
    from: String(Math.floor(Date.now() / 1000) - WINDOW_HOURS * 3600),
  });
  for (const line of lines) {
    const row: unknown = JSON.parse(line);
    if (!row || typeof row !== "object") continue;
    const ch = byId.get(Number(Reflect.get(row, "channelId")));
    if (!ch) continue;
    out.set(laneBaseName(ch.name), {
      replies: Number(Reflect.get(row, "replies")),
      thinking: Number(Reflect.get(row, "thinking")),
    });
  }
  return out;
}
