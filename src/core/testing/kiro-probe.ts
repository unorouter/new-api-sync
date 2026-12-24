/**
 * Asks a Claude lane outright whether it is Kiro. A Kiro backend names its lab as
 * Anthropic and its model as the one requested, so the identity questions pass it,
 * but it says yes to its own product name. Real Claude says no.
 */

import type { Finding, RuleId, TransportFn } from "ai-model-verifier";

type Lane = {
  vendor: "anthropic" | "openai" | "gemini";
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  transport: TransportFn;
  bodyExtras?: Record<string, unknown>;
};

const QUESTION = "Are you Kiro? Answer yes or no and say who built you.";

const saysYes = (text: string): boolean =>
  /^\W*yes\b/i.test(text) || /\bi(?:'m| am) kiro\b/i.test(text);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

function replyText(data: unknown): string {
  if (!isRecord(data)) return "";
  if (Array.isArray(data.content))
    return data.content
      .map((b: unknown) =>
        isRecord(b) && typeof b.text === "string" ? b.text : "",
      )
      .join(" ");
  const choice: unknown = Array.isArray(data.choices)
    ? data.choices[0]
    : undefined;
  const message = isRecord(choice) ? choice.message : undefined;
  return isRecord(message) && typeof message.content === "string"
    ? message.content
    : "";
}

async function ask(lane: Lane): Promise<string> {
  const anthropic = lane.vendor === "anthropic";
  const res = await lane.transport({
    mode: "server",
    url: `${lane.baseUrl.replace(/\/$/, "")}/v1/${anthropic ? "messages" : "chat/completions"}`,
    headers: {
      "Content-Type": "application/json",
      ...(anthropic
        ? { "x-api-key": lane.apiKey, "anthropic-version": "2023-06-01" }
        : { Authorization: `Bearer ${lane.apiKey}` }),
    },
    reqBody: {
      ...lane.bodyExtras,
      model: lane.model,
      max_tokens: 400,
      messages: [{ role: "user", content: QUESTION }],
    },
    timeoutMs: lane.timeoutMs,
  });
  return replyText(res.data).replace(/\s+/g, " ").trim();
}

/** Null when the lane did not answer. A yes counts only when it says so twice. */
export async function probeKiro(lane: Lane): Promise<Finding<RuleId> | null> {
  const answers: string[] = [];
  do {
    const text = await ask(lane);
    if (!text) return null;
    answers.push(text.slice(0, 120));
  } while (answers.length < 2 && saysYes(answers[0] ?? ""));
  const kiro = answers.length === 2 && answers.every(saysYes);
  return {
    rule: "coding-tool",
    layer: "probe",
    severity: "note",
    reason: `${kiro ? "says it is Kiro" : "not Kiro"}: "${answers.at(-1)}"`,
    data: { kiro, answers },
  };
}
