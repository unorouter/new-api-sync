/**
 * Raw facts about where a Google lane is served from, recorded on the daily
 * battery into the observe log as `geminiSourceProbe`. No verdict reads it.
 */

import { paceUpstreamRequest } from "@core/infra/concurrency";
import { fetchSameHost } from "@core/infra/http";
import { normalizeBaseUrl } from "ai-model-verifier/vendors";
import { recordReplyCost } from "./probe-cost";
import { recordProbeRequestId } from "./probe-ids";

let errorMarkers: readonly string[] = [];

/** From config.yml `authenticity.geminiSourceProbe`. */
export function setGeminiSourceProbe(cfg?: {
  errorMarkers?: readonly string[];
}): void {
  errorMarkers = cfg?.errorMarkers ?? [];
}

type Lane = {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  extraBody?: Record<string, unknown>;
  extraHeaders?: Record<string, string>;
};

const STANDARD_TOP = new Set([
  "id",
  "object",
  "created",
  "model",
  "choices",
  "usage",
  "system_fingerprint",
  "service_tier",
]);
const STANDARD_USAGE = new Set([
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
  "prompt_tokens_details",
  "completion_tokens_details",
]);
const SIGNAL_KEY = /thought|signature|reasoning|extra_content/i;

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v))
    : {};

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

function keyPaths(v: unknown, prefix = ""): string[] {
  return Object.entries(rec(v)).flatMap(([k, child]) => {
    const path = prefix ? `${prefix}.${k}` : k;
    return child && typeof child === "object" && !Array.isArray(child)
      ? [path, ...keyPaths(child, path)]
      : [path];
  });
}

// Keys and lengths only: a thought signature is opaque and large.
function signalFields(
  v: unknown,
  prefix = "",
): { path: string; type: string; length: number | null }[] {
  if (Array.isArray(v))
    return v.flatMap((item, i) => signalFields(item, `${prefix}[${i}]`));
  return Object.entries(rec(v)).flatMap(([k, child]) => {
    const path = prefix ? `${prefix}.${k}` : k;
    const own = SIGNAL_KEY.test(k)
      ? [
          {
            path,
            type: Array.isArray(child) ? "array" : typeof child,
            length:
              typeof child === "string"
                ? child.length
                : child && typeof child === "object"
                  ? JSON.stringify(child).length
                  : null,
          },
        ]
      : [];
    return child && typeof child === "object"
      ? [...own, ...signalFields(child, path)]
      : own;
  });
}

const idShape = (id: string) => ({
  prefix: id.slice(0, 24),
  length: id.length,
  hasThought: id.includes("__thought__"),
});

type Reply = {
  status: number | null;
  latencyMs: number;
  requestId: string | null;
  text: string;
  data: Record<string, unknown>;
  error: string | null;
};

async function send(lane: Lane, body: Record<string, unknown>): Promise<Reply> {
  const url = `${normalizeBaseUrl(lane.baseUrl)}/v1/chat/completions`;
  const started = Date.now();
  try {
    await paceUpstreamRequest(url);
    const res = await fetchSameHost(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${lane.apiKey}`,
        ...lane.extraHeaders,
      },
      body: JSON.stringify({ ...body, ...lane.extraBody, model: lane.model }),
      signal: AbortSignal.timeout(lane.timeoutMs),
    });
    const host = new URL(url).host;
    const requestId = recordProbeRequestId(res.headers, host);
    const text = await res.text().catch(() => "");
    recordReplyCost(host, res.headers, text);
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return {
      status: res.status,
      latencyMs: Date.now() - started,
      requestId,
      text,
      data: rec(data),
      error: null,
    };
  } catch (err) {
    return {
      status: null,
      latencyMs: Date.now() - started,
      requestId: null,
      text: "",
      data: {},
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export type GeminiSourceSample = Awaited<ReturnType<typeof probeGeminiSource>>;

export async function probeGeminiSource(lane: Lane) {
  const hi = await send(lane, {
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 64,
  });
  const usage = rec(hi.data.usage);
  const completionDetails = rec(usage.completion_tokens_details);
  const promptDetails = rec(usage.prompt_tokens_details);
  const id = typeof hi.data.id === "string" ? hi.data.id : null;

  const invalid = await send(lane, {
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 16,
    temperature: 5,
  });
  const errorHead = invalid.text.slice(0, 500);
  const lowered = errorHead.toLowerCase();

  const tool = await send(lane, {
    messages: [{ role: "user", content: "What time is it?" }],
    max_tokens: 64,
    tools: [
      {
        type: "function",
        function: {
          name: "get_time",
          description: "Returns the current time.",
          parameters: { type: "object", properties: {} },
        },
      },
    ],
    tool_choice: { type: "function", function: { name: "get_time" } },
  });
  const choice = rec(
    Array.isArray(tool.data.choices) ? tool.data.choices[0] : null,
  );
  const message = rec(choice.message);
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];

  return {
    hi: {
      status: hi.status,
      latencyMs: hi.latencyMs,
      requestId: hi.requestId,
      error: hi.error,
      id: id && id.length <= 128 ? id : null,
      idShape: id ? idShape(id) : null,
      model: hi.data.model ?? null,
      systemFingerprint: hi.data.system_fingerprint ?? null,
      promptTokens: num(usage.prompt_tokens),
      completionTokens: num(usage.completion_tokens),
      reasoningTokens: num(completionDetails.reasoning_tokens),
      cachedTokens: num(promptDetails.cached_tokens),
      usage: hi.data.usage ?? null,
      topKeys: Object.keys(hi.data),
      usageKeys: keyPaths(usage),
      extraTopKeys: Object.keys(hi.data).filter((k) => !STANDARD_TOP.has(k)),
      extraUsageKeys: Object.keys(usage).filter((k) => !STANDARD_USAGE.has(k)),
    },
    invalid: {
      request: "temperature 5",
      status: invalid.status,
      latencyMs: invalid.latencyMs,
      error: invalid.error,
      body: errorHead,
      errorMentions: errorMarkers.filter((m) =>
        lowered.includes(m.toLowerCase()),
      ),
    },
    tool: {
      status: tool.status,
      latencyMs: tool.latencyMs,
      requestId: tool.requestId,
      error: tool.error,
      model: tool.data.model ?? null,
      finishReason: choice.finish_reason ?? null,
      toolCallReturned: toolCalls.length > 0,
      toolCallIds: toolCalls.map((c) => {
        const callId = rec(c).id;
        return typeof callId === "string" ? idShape(callId) : null;
      }),
      messageKeys: Object.keys(message),
      toolCallKeys: toolCalls.map((c) => Object.keys(rec(c))),
      signals: signalFields(choice),
      errorBody: tool.status === 200 ? null : tool.text.slice(0, 500),
    },
  };
}
