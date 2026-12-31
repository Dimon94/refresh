export const communicationStyles = {
  concise: "Keep replies concise.",
  conclusion_first: "Lead with the conclusion.",
  conversational: "Use a conversational tone.",
} as const;

export type CommunicationStyle = keyof typeof communicationStyles;
export const communicationStyleIds = Object.keys(communicationStyles) as CommunicationStyle[];

const feedbackPatterns = {
  concise:
    /^(?:(?:please )?(?:keep your (?:replies|answers) concise|be more concise(?: in your replies)?)|(?:请简洁(?:一点|些)?地(?:回答|答复)|(?:回答|回复|答复)请简洁(?:一点|些)?))$/iu,
  conclusion_first:
    /^(?:(?:please )?(?:lead with the conclusion|give me the conclusion first)|请先(?:说|给)(?:结论|重点)|(?:先说|先给)结论)$/iu,
  conversational:
    /^(?:(?:please )?(?:use a (?:more )?conversational tone|be more conversational)|请用(?:更)?口语化的(?:语气|表达)|(?:回答|回复|答复)请口语化(?:一点|些)?)$/iu,
} satisfies Record<CommunicationStyle, RegExp>;

export function matchCommunicationFeedback(text: string): CommunicationStyle | undefined {
  if (text.length > 100 || /[\r\n\u2028\u2029]/u.test(text)) return undefined;
  const sentence = text
    .trim()
    .replace(/[.!。！]$/u, "")
    .replace(/\s+/g, " ");
  return communicationStyleIds.find((style) => feedbackPatterns[style].test(sentence));
}

export type CommunicationFeedback = {
  readonly style: CommunicationStyle;
  readonly at: number;
};

type CommunicationStyleState =
  | { readonly status: "collecting"; readonly at: number }
  | { readonly status: "pending" | "approved" | "rejected" | "revoked" };

type CommunicationStyleStates = Partial<Record<CommunicationStyle, CommunicationStyleState>>;

export type CommunicationGrowth = {
  readonly styles: CommunicationStyleStates;
  lastProposedAt?: number;
};

const MIN_FEEDBACK_GAP_MS = 3 * 86_400_000;
const MAX_FEEDBACK_GAP_MS = 30 * 86_400_000;

export function advanceCommunicationGrowth(
  previous: CommunicationStyleState | undefined,
  feedback: CommunicationFeedback,
  lastProposedAt = -Infinity,
): CommunicationStyleState | undefined {
  if (!previous) return { status: "collecting", at: feedback.at };
  if (previous.status !== "collecting") return undefined;
  const gap = feedback.at - previous.at;
  if (gap > MAX_FEEDBACK_GAP_MS) return { status: "collecting", at: feedback.at };
  return gap >= MIN_FEEDBACK_GAP_MS && feedback.at - lastProposedAt >= MIN_FEEDBACK_GAP_MS
    ? { status: "pending" }
    : undefined;
}

export function communicationStylePrompt(
  growth: CommunicationStyleStates,
  includeRetractions: boolean,
) {
  const approved = communicationStyleIds.filter((style) => growth[style]?.status === "approved");
  const revoked = includeRetractions
    ? communicationStyleIds.filter((style) => growth[style]?.status === "revoked")
    : [];
  return [
    ...(approved.length
      ? [
          "Owner-approved communication preferences. Apply quietly when compatible with the current request, the owner's persona, and standing rules.",
          ...approved.map((style) => `- ${communicationStyles[style]}`),
        ]
      : []),
    ...(revoked.length
      ? [`Disregard earlier approvals for these withdrawn styles: ${revoked.join(", ")}.`]
      : []),
  ].join("\n");
}

export function communicationStyleReview(growth: CommunicationStyleStates) {
  const styles = communicationStyleIds.filter((style) => growth[style]?.status === "approved");
  return styles.length
    ? [
        "Approved communication preferences. Show these only for this requested review.",
        ...styles.map(
          (style) =>
            `- ${communicationStyles[style]} Revoke with !memory {"action":"revoke_growth","id":"${style}"}`,
        ),
      ].join("\n")
    : "";
}
