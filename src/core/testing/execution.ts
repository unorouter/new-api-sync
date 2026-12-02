import { fetchSameHost } from "@core/infra/http";
import { paceUpstreamRequest } from "@core/infra/concurrency";
import { recordReplyCost } from "./probe-cost";
import { recordProbeRequestId } from "./probe-ids";
import { t } from "@server/i18n";
import type {
  RawResult,
  RequestConfig,
  StreamRequestConfig,
  TestExchange,
  ToolCallRequestConfig,
} from "./types";

/** Top-level fields a marketplace needs on every probe (a `provider` pin);
 *  multipart and binary bodies pass through untouched. */
export function mergeProbeBody(
  body: unknown,
  extra?: Record<string, unknown>,
): unknown {
  if (
    !extra ||
    typeof body !== "object" ||
    body === null ||
    Array.isArray(body) ||
    body instanceof FormData ||
    body instanceof ArrayBuffer
  )
    return body;
  return { ...body, ...extra };
}

export interface RetryPolicy<T> {
  attempts?: number;
  backoffMs?: number[];
  shouldRetry?: (result: T) => boolean;
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  isPass: (v: T) => boolean,
  policy?: RetryPolicy<T>,
): Promise<T> {
  const attempts = policy?.attempts ?? 2;
  const backoffMs = policy?.backoffMs ?? [];
  const shouldRetry = policy?.shouldRetry ?? (() => true);
  let last: T = await fn();
  for (let i = 1; i < attempts; i++) {
    if (isPass(last) || !shouldRetry(last)) return last;
    const delay = backoffMs[i - 1];
    if (delay && delay > 0) await new Promise((r) => setTimeout(r, delay));
    last = await fn();
  }
  return last;
}

export const TRANSIENT_RETRY_POLICY: RetryPolicy<TestExchange> = {
  attempts: 3,
  backoffMs: [2000, 4000],
  shouldRetry: (r) => r.status == null || r.status === 429 || r.status >= 500,
};

const errMsg = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

const costField = (cost: number | null): { replyCost?: number } =>
  cost === null ? {} : { replyCost: cost };

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

async function rawPost(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
): Promise<RawResult> {
  const started = Date.now();
  try {
    // FormData (STT multipart) and ArrayBuffer (Cloudflare STT raw audio) must
    // not be JSON-stringified; fetch sets the multipart boundary itself, so drop
    // any json content-type header for FormData.
    const isForm = body instanceof FormData;
    const isBinary = body instanceof ArrayBuffer;
    const sendHeaders = isForm
      ? Object.fromEntries(
          Object.entries(headers).filter(
            ([k]) => k.toLowerCase() !== "content-type",
          ),
        )
      : headers;
    await paceUpstreamRequest(url);
    const response = await fetchSameHost(url, {
      method: "POST",
      headers: sendHeaders,
      body:
        isForm || isBinary
          ? (body as FormData | ArrayBuffer)
          : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const responseHeaders = headersToRecord(response.headers);
    recordProbeRequestId(response.headers, new URL(url).host);
    const contentType = response.headers.get("content-type") ?? "";
    // Image-gen / TTS endpoints (Cloudflare flux/SDXL, melotts/aura) stream raw
    // PNG/JPEG/audio, not JSON. Surface a sentinel so isSuccess can accept a
    // binary 2xx instead of failing the JSON parse (which would null the response
    // and read as no-response).
    const isBinaryMedia =
      contentType.startsWith("image/") || contentType.startsWith("audio/");
    const bodyText = isBinaryMedia ? "" : await response.text();
    const replyCost = recordReplyCost(
      new URL(url).host,
      response.headers,
      bodyText,
    );
    let data: unknown = isBinaryMedia ? { __binaryMedia: true } : null;
    if (!isBinaryMedia)
      try {
        data = bodyText ? JSON.parse(bodyText) : null;
      } catch {
        /* non-JSON */
      }
    return {
      status: response.status,
      data,
      bodyText,
      error: response.ok
        ? null
        : `HTTP ${response.status} ${response.statusText}`,
      latencyMs: Date.now() - started,
      responseHeaders,
      replyCost,
    };
  } catch (err) {
    return {
      status: null,
      data: null,
      bodyText: null,
      error: errMsg(err),
      latencyMs: Date.now() - started,
      responseHeaders: {},
      replyCost: null,
    };
  }
}

function extractErrorMessage(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const d = data as {
    error?: { message?: string; type?: string } | string;
    message?: string;
    type?: string;
  };
  if (typeof d.error === "string") return d.error;
  if (d.error?.message) return d.error.message;
  if (d.error?.type) return d.error.type;
  if (d.message) return d.message;
  if (d.type === "error") return "error response";
  return null;
}

export async function testRequest(
  config: RequestConfig,
  timeoutMs: number,
): Promise<TestExchange> {
  const raw = await rawPost(config.url, config.headers, config.body, timeoutMs);
  const request = {
    url: config.url,
    headers: config.headers,
    body: config.body,
  };
  if (raw.data === null)
    return {
      pass: false,
      request,
      response: raw.bodyText ?? null,
      responseHeaders: raw.responseHeaders,
      ...costField(raw.replyCost),
      error: raw.error ?? t("CORE.TESTER.ERR_NO_RESPONSE"),
      status: raw.status ?? undefined,
      latencyMs: raw.latencyMs,
    };
  const pass =
    raw.status !== null && raw.status < 400 && config.isSuccess(raw.data);
  return {
    pass,
    request,
    response: raw.data,
    responseHeaders: raw.responseHeaders,
    ...costField(raw.replyCost),
    error: pass
      ? undefined
      : (raw.error ??
        extractErrorMessage(raw.data) ??
        t("CORE.TESTER.ERR_BAD_RESPONSE")),
    status: raw.status ?? undefined,
    latencyMs: raw.latencyMs,
  };
}

// SSE tool_call deltas reassembled by index into an OpenAIChatResponse shape so the
// config's grader sees the same structure a non-stream response has.
function assembleOpenAIToolStream(text: string): unknown {
  const calls = new Map<number, { name: string; args: string }>();
  let finish: string | undefined;
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    let d: unknown;
    try {
      d = JSON.parse(payload);
    } catch {
      continue;
    }
    const ch = (
      d as {
        choices?: Array<{
          delta?: {
            tool_calls?: Array<{
              index?: number;
              function?: { name?: string; arguments?: string };
            }>;
          };
          finish_reason?: string;
        }>;
      }
    ).choices?.[0];
    for (const tc of ch?.delta?.tool_calls ?? []) {
      const idx = tc.index ?? 0;
      const cur = calls.get(idx) ?? { name: "", args: "" };
      if (tc.function?.name) cur.name = tc.function.name;
      cur.args += tc.function?.arguments ?? "";
      calls.set(idx, cur);
    }
    if (ch?.finish_reason) finish = ch.finish_reason;
  }
  return {
    choices: [
      {
        finish_reason: finish,
        message: {
          tool_calls: [...calls.values()].map((c) => ({
            function: { name: c.name, arguments: c.args },
          })),
        },
      },
    ],
  };
}

export async function testToolCallRequest(
  config: ToolCallRequestConfig,
  timeoutMs: number,
): Promise<TestExchange> {
  const request = {
    url: config.url,
    headers: config.headers,
    body: config.body,
  };
  if (!config.stream) {
    const raw = await rawPost(
      config.url,
      config.headers,
      config.body,
      timeoutMs,
    );
    if (raw.data === null)
      return {
        pass: false,
        request,
        response: raw.bodyText ?? null,
        responseHeaders: raw.responseHeaders,
        ...costField(raw.replyCost),
        error: raw.error ?? t("CORE.TESTER.ERR_NO_RESPONSE"),
        status: raw.status ?? undefined,
        latencyMs: raw.latencyMs,
      };
    const verdict =
      raw.status !== null && raw.status < 400
        ? config.gradeToolCall(raw.data)
        : { pass: false, parallel: false };
    return {
      pass: verdict.pass,
      toolParallel: verdict.pass ? verdict.parallel : undefined,
      request,
      response: raw.data,
      responseHeaders: raw.responseHeaders,
      ...costField(raw.replyCost),
      error: verdict.pass
        ? undefined
        : (raw.error ??
          extractErrorMessage(raw.data) ??
          t("CORE.TESTER.ERR_TOOL_CALL_MISSING")),
      status: raw.status ?? undefined,
      latencyMs: raw.latencyMs,
    };
  }
  const started = Date.now();
  try {
    await paceUpstreamRequest(config.url);
    const response = await fetchSameHost(config.url, {
      method: "POST",
      headers: config.headers,
      body: JSON.stringify(config.body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const respHeaders = headersToRecord(response.headers);
    const text = await response.text();
    recordProbeRequestId(response.headers, new URL(config.url).host);
    const replyCost = recordReplyCost(
      new URL(config.url).host,
      response.headers,
      text,
    );
    if (!response.ok)
      return {
        pass: false,
        request,
        response: text.slice(0, 500) || null,
        responseHeaders: respHeaders,
        ...costField(replyCost),
        error: `HTTP ${response.status} ${response.statusText}`,
        status: response.status,
        latencyMs: Date.now() - started,
      };
    const verdict = config.gradeToolCall(assembleOpenAIToolStream(text));
    return {
      pass: verdict.pass,
      toolParallel: verdict.pass ? verdict.parallel : undefined,
      request,
      response: text.slice(0, 1000),
      responseHeaders: respHeaders,
      ...costField(replyCost),
      error: verdict.pass ? undefined : t("CORE.TESTER.ERR_TOOL_CALL_MISSING"),
      status: response.status,
      latencyMs: Date.now() - started,
    };
  } catch (err) {
    return {
      pass: false,
      request,
      response: null,
      responseHeaders: {},
      error: errMsg(err),
      latencyMs: Date.now() - started,
    };
  }
}

export interface ReasoningProbe {
  status?: number;
  reasoningChars: number;
  reasoningTokens: number | null;
  /** The reasoning itself, so two probes with different prompts can be compared. */
  reasoningText: string;
  contentChars: number;
  error?: string;
}

/** Reads a whole OpenAI or Gemini stream and counts reasoning against answer text. */
export async function testReasoningRequest(
  config: StreamRequestConfig,
  timeoutMs: number,
): Promise<ReasoningProbe> {
  const out: ReasoningProbe = {
    reasoningChars: 0,
    reasoningTokens: null,
    reasoningText: "",
    contentChars: 0,
  };
  try {
    await paceUpstreamRequest(config.url);
    const response = await fetchSameHost(config.url, {
      method: "POST",
      headers: config.headers,
      body: JSON.stringify(config.body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    out.status = response.status;
    const text = await response.text();
    recordProbeRequestId(response.headers, new URL(config.url).host);
    recordReplyCost(new URL(config.url).host, response.headers, text);
    if (!response.ok) return { ...out, error: text.slice(0, 200) };
    let answer = "";
    for (const line of text.split("\n")) {
      if (!line.startsWith("data: {")) continue;
      try {
        const frame = JSON.parse(line.slice(6));
        const parts = frame.candidates?.[0]?.content?.parts;
        if (Array.isArray(parts)) {
          for (const part of parts) {
            if (part.thought) out.reasoningText += String(part.text ?? "");
            else answer += String(part.text ?? "");
          }
          const thoughts = frame.usageMetadata?.thoughtsTokenCount;
          if (typeof thoughts === "number") out.reasoningTokens = thoughts;
          continue;
        }
        const delta = frame.choices?.[0]?.delta ?? {};
        out.reasoningText += String(
          delta.reasoning_content ?? delta.reasoning ?? "",
        );
        answer += String(delta.content ?? "");
        const tokens = frame.usage?.completion_tokens_details?.reasoning_tokens;
        if (typeof tokens === "number") out.reasoningTokens = tokens;
      } catch {}
    }
    // Relays that fold thinking into the text still prove it thinks.
    const inline = answer.match(/<think>([\s\S]*?)(<\/think>|$)/);
    out.reasoningText += inline?.[1] ?? "";
    out.reasoningChars = out.reasoningText.length;
    out.contentChars = answer.length - (inline?.[0].length ?? 0);
    return out;
  } catch (err) {
    // A stream cut off mid-read is unmeasured, not a 200 that never thought.
    return { ...out, status: undefined, error: errMsg(err) };
  }
}

export async function testStreamRequest(
  config: StreamRequestConfig,
  timeoutMs: number,
): Promise<TestExchange> {
  const reqInfo = {
    url: config.url,
    headers: config.headers,
    body: config.body,
  };
  const started = Date.now();
  const elapsed = () => Date.now() - started;
  const fail = (extra: Partial<TestExchange>): TestExchange => ({
    pass: false,
    request: reqInfo,
    response: null,
    responseHeaders: {},
    latencyMs: elapsed(),
    ...extra,
  });
  try {
    await paceUpstreamRequest(config.url);
    const response = await fetchSameHost(config.url, {
      method: "POST",
      headers: config.headers,
      body: JSON.stringify(config.body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const respHeaders = headersToRecord(response.headers);
    recordProbeRequestId(response.headers, new URL(config.url).host);
    if (!response.ok || !response.body) {
      const errBody = await response.text().catch(() => "");
      return fail({
        response: errBody || null,
        responseHeaders: respHeaders,
        error: t("CORE.TESTER.ERR_HTTP_STATUS", { status: response.status }),
        status: response.status,
      });
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "",
      foundMarker = false;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.includes(config.completionMarker)) {
        foundMarker = true;
        reader.cancel();
        break;
      }
      if (buffer.startsWith("{") && buffer.includes('"error"')) {
        reader.cancel();
        return fail({
          response: buffer.slice(0, 500),
          responseHeaders: respHeaders,
          error: t("CORE.TESTER.ERR_STREAM"),
          status: response.status,
        });
      }
    }
    // Some OpenAI-shaped upstreams close the stream after the finished choice
    // without the [DONE] sentinel; the gateway ends such a stream normally at EOF.
    const replyCost = recordReplyCost(
      new URL(config.url).host,
      response.headers,
      buffer,
    );
    const complete =
      foundMarker ||
      (config.completionMarker === "data: [DONE]" &&
        /"finish_reason":\s*"[a-z_]+"/.test(buffer));
    return {
      pass: complete,
      request: reqInfo,
      response: buffer.slice(0, 500),
      responseHeaders: respHeaders,
      ...costField(replyCost),
      error: complete ? undefined : t("CORE.TESTER.ERR_STREAM_NO_MARKER"),
      status: response.status,
      latencyMs: elapsed(),
    };
  } catch (err) {
    return fail({ error: errMsg(err) });
  }
}
