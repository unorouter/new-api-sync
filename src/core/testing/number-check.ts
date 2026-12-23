/**
 * lm-detector's number fingerprint on GPT lanes, once bare and once behind a long
 * prompt. A reseller served the real model below about 8.2k prompt tokens; above
 * that, about half of the requests went to a cheap sibling (2026-12-23). A short
 * probe passes it, and so does one long prompt half the time.
 */

import {
  judgeNumberFingerprint,
  runRules,
  type Finding,
  type RuleId,
  type TransportFn,
} from "ai-model-verifier";

type Lane = Omit<Parameters<typeof runRules>[0], "only" | "checks">;

// The bank holds these two as one identity, they answer alike.
const BANK_ALIAS: Record<string, string> = { "gpt-6.1-sol": "gpt-6-astra" };
/** About 12k tokens. */
const LONG_CHARS = 75_000;
const LONG_CONVERSATIONS = 3;
/** Asked on top when exactly one set of numbers mismatched. */
const EXTRA_CONVERSATIONS = 3;
const MISMATCH: ReadonlySet<string> = new Set([
  "family-mismatch",
  "version-mismatch",
]);

const WORDS =
  "the a our every this order invoice report customer team server window garden river market letter engine teacher bridge harbour kitchen meeting schedule budget contract mountain library signal account project was is will has became remained arrived opened closed changed moved grew followed before after under across between near without because while although slowly quickly often later again early quiet narrow bright steady careful local final second public and or but then".split(
    " ",
  );
const pick = () => WORDS[Math.floor(Math.random() * WORDS.length)] ?? "the";

function filler(chars: number): string {
  let out = "";
  while (out.length < chars) {
    const words = Array.from(
      { length: 7 + Math.floor(Math.random() * 12) },
      pick,
    ).join(" ");
    out += `${words.charAt(0).toUpperCase()}${words.slice(1)}. `;
  }
  return out;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

const behindLongPrompt =
  (inner: TransportFn, notes: string): TransportFn =>
  (args) => {
    const body: unknown = args.reqBody;
    if (!isRecord(body) || !Array.isArray(body.messages)) return inner(args);
    const messages = body.messages.map((m: unknown, i) =>
      i === 0 && isRecord(m) && typeof m.content === "string"
        ? {
            ...m,
            content: `Background notes, not needed for the task:\n${notes}\n\nEnd of the notes. The task:\n${m.content}`,
          }
        : m,
    );
    return inner({ ...args, reqBody: { ...body, messages } });
  };

async function judgeOnce(lane: Lane, notes: string | null) {
  const run = await runRules({
    ...lane,
    ...(notes !== null && lane.transport
      ? { transport: behindLongPrompt(lane.transport, notes) }
      : {}),
    only: ["number-fingerprint"],
    checks: { numberFingerprint: true },
  });
  const sample = run.reports.numberFingerprint;
  if (!sample?.analysis) return null;
  const model = (lane.model.split("/").pop() ?? lane.model).replace(/@.*$/, "");
  return judgeNumberFingerprint(BANK_ALIAS[model] ?? model, sample, {
    models: sample.analysis.results.map((r) => ({ id: r.model })),
  });
}

/** One mismatched set of numbers can be chance, two on one lane are another model. */
export async function checkNumbers(lane: Lane): Promise<Finding<RuleId>[]> {
  const seen: string[] = [];
  const judged: unknown[] = [];
  let mismatches = 0;
  for (
    let i = 0;
    mismatches < 2 &&
    i <= LONG_CONVERSATIONS + (mismatches ? EXTRA_CONVERSATIONS : 0);
    i++
  ) {
    const notes = i === 0 ? null : filler(LONG_CHARS);
    const j = await judgeOnce(lane, notes);
    if (j && MISMATCH.has(j.verdict)) mismatches++;
    judged.push({ long: notes !== null, ...j });
    seen.push(
      `${notes === null ? "short" : "long"} ${!j || j.verdict === "unscored" ? "unscored" : `${j.top?.model} ${Math.round((j.top?.probability ?? 0) * 100)}%`}`,
    );
  }
  return [
    {
      rule: "number-fingerprint",
      layer: "evidence",
      severity: mismatches >= 2 ? "fail" : "note",
      reason: `numbers read as ${seen.join(", ")}`,
      data: { mismatches, judged },
    },
  ];
}
