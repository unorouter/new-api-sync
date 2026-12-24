import type { Finding, RuleId } from "ai-model-verifier";

const NO_COUNT: ReadonlySet<string> = new Set([
  "own",
  "unmeasured",
  "unanswered",
]);

/**
 * GPT sold as Gemini. Honest relays estimate usage or add a prompt, so one sign
 * never says anything. No trusted Gemini lane showed two (2026-12-24).
 */
export function judgeGptBehindGemini(
  countState: string | undefined,
  replyIds: readonly string[],
  hiddenPrompt: boolean,
): Finding<RuleId> | null {
  const gptIds = replyIds.filter((id) => id.startsWith("resp_")).length;
  const signs = [
    ...(countState && !NO_COUNT.has(countState)
      ? [`token counts are not Gemini's (${countState})`]
      : []),
    ...(gptIds > 0
      ? [`${gptIds} of ${replyIds.length} reply ids are GPT's`]
      : []),
    ...(gptIds > 0 && gptIds < replyIds.length
      ? ["other replies carry another provider's ids"]
      : []),
    ...(hiddenPrompt ? ["adds a hidden prompt"] : []),
  ];
  if (signs.length === 0) return null;
  const suspect = signs.length > 1;
  return {
    rule: "tokenizer-family",
    layer: "evidence",
    severity: "note",
    reason: `${suspect ? "looks like GPT behind a Gemini name" : "one sign only"}: ${signs.join(", ")}`,
    data: {
      gptBehindGemini: suspect,
      countState,
      gptIds,
      replies: replyIds.length,
      hiddenPrompt,
    },
  };
}
