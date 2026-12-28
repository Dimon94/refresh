import type { InboxPayload } from "@t3tools/contracts/bots";
import * as Effect from "effect/Effect";

import type { TopicBus } from "../contract/services.ts";
import type { DelegatedTaskReceipt } from "../mail/BotMail.ts";

const MAX_TITLE_LENGTH = 160;
// Questions are stored twice; at 3 UTF-8 bytes per character the total stays under TopicBus's 64 KB.
const MAX_DETAIL_LENGTH = 4_000;
const MAX_BASIS_LENGTH = 4_000;
const MAX_QUESTION_LENGTH = 500;
const MAX_QUESTIONS = 20;

// JSON escapes control characters and lone surrogates to 6 bytes each, which breaks the bound above.
const cleanText = (value: string): string => value.replace(/[^\P{Cc}\n\t]/gu, "").toWellFormed();

const truncateText = (value: string, maxLength: number): string =>
  value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;

const compactLine = (value: string, maxLength = MAX_TITLE_LENGTH): string => {
  const firstLine = value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "";
  return firstLine.length <= maxLength ? firstLine : `${firstLine.slice(0, maxLength - 1)}…`;
};

const buildNeedsInputInboxPayload = (
  receipt: DelegatedTaskReceipt,
  executorName: string,
): InboxPayload | null => {
  if (receipt.replyTo.kind !== "thread" || receipt.report.status !== "needs_input") {
    return null;
  }
  const { report } = receipt;
  const summary = cleanText(report.summary).trim();
  const boundedQuestions = report.questions
    .slice(0, MAX_QUESTIONS)
    .map((q) => truncateText(cleanText(q), MAX_QUESTION_LENGTH));
  const firstQuestion = boundedQuestions.map((q) => q.trim()).find((q) => q.length > 0);
  const title =
    (firstQuestion ? compactLine(firstQuestion) : compactLine(summary)) ||
    `${executorName} needs your decision`;
  const detail = truncateText(summary || firstQuestion || title, MAX_DETAIL_LENGTH);
  const basisParts: Array<string> = [];
  if (boundedQuestions.length > 0) {
    basisParts.push(boundedQuestions.map((q) => `- ${q}`).join("\n"));
  }
  if (report.artifacts.length > 0) {
    basisParts.push(
      report.artifacts
        .map((artifact) => (artifact.title ? `${artifact.title}: ${artifact.url}` : artifact.url))
        .join("\n"),
    );
  }
  const basis = truncateText(
    basisParts.length > 0 ? cleanText(basisParts.join("\n\n")) : detail,
    MAX_BASIS_LENGTH,
  );
  const proposedAction =
    firstQuestion !== undefined
      ? `Adopt to let ${executorName} continue with this plan, or reject with your guidance.`
      : `Adopt to let ${executorName} continue, or reject with your guidance.`;

  return {
    title,
    detail,
    basis,
    proposedAction,
    anchorThreadId: receipt.replyTo.threadId,
    proposerBotId: report.executorBotId,
    proposerName: executorName,
    task: {
      taskId: report.taskId,
      rootTaskId: report.rootTaskId,
      executorBotId: report.executorBotId,
      executorName,
      executorThreadId: report.executorThreadId,
      executorRunId: report.executorRunId,
      questions: boundedQuestions,
    },
  };
};

/**
 * Idempotently creates a single Inbox Item anchored to the human-facing conversation
 * when a human-requested Delegated Task finishes with `needs_input`.
 * Bot-requested tasks (`replyTo.kind !== "thread"`) never create an Inbox Item here.
 */
export const recordHumanNeedsInputInboxCard = Effect.fn(
  "InboxCardIntake.recordHumanNeedsInputInboxCard",
)(function* (
  bus: Pick<TopicBus["Service"], "emit">,
  receipt: DelegatedTaskReceipt,
  executorName: string,
) {
  if (receipt.replyTo.kind !== "thread") return null;
  const payload = buildNeedsInputInboxPayload(receipt, executorName);
  if (payload === null) return null;
  return yield* bus
    .emit(
      { kind: "host" },
      {
        topic: "refresh.inbox",
        dedupeKey: `task-needs-input:${receipt.report.taskId}`,
        payload,
      },
    )
    .pipe(Effect.orDie);
});
