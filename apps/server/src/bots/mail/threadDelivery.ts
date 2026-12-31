import { CommandId, type EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { BotUserTodoId, TaskReport } from "@t3tools/contracts/bots";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { OrchestratorDispatchError } from "../../orchestration-v2/Orchestrator.ts";
import type { ThreadManagementServiceShape } from "../../orchestration-v2/ThreadManagementService.ts";
import * as Mail from "./BotMail.ts";

type ThreadDispatch = ThreadManagementServiceShape["dispatch"];

// Only the explicit deleted/archived refusal is permanent: retrying cannot undelete
// the target. Everything else under OrchestratorDispatchError (SQL contention, id
// allocation, projection reads, provider lookups, recoverable queue refusals) must
// keep the bounded retry path instead of failing the receipt on the first attempt.
const PERMANENT_THREAD_REFUSAL = /(?:is|was) deleted\.|\bis archived(?: or deleted)?\./;

const isDispatchError = Schema.is(OrchestratorDispatchError);

const innermostCause = (error: unknown): unknown => {
  let current = error;
  while (isDispatchError(current)) current = current.cause;
  return current;
};

/**
 * Maps a dispatch failure to its delivery terminality. Permanent is reserved for the
 * explicit deleted/archived target refusal; every other cause stays transient so the
 * receipt keeps its bounded retry budget (DD-951).
 */
const classifyThreadDispatchError = (
  error: OrchestratorDispatchError,
): "permanent" | "transient" => {
  const cause = innermostCause(error);
  return typeof cause === "string" && PERMANENT_THREAD_REFUSAL.test(cause)
    ? "permanent"
    : "transient";
};

export const TASK_REPORT_SUMMARY_MAX_CHARS = 4_000;

export interface FormatTaskReportOptions {
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly outcomeTodoId?: BotUserTodoId | undefined;
}

export const formatTaskReport = (
  report: TaskReport,
  executorName: string,
  options?: FormatTaskReportOptions,
): string => {
  const status =
    report.status === "completed"
      ? "Completed"
      : report.status === "needs_input"
        ? "Needs input"
        : "Failed";
  const metaTags = [
    ...(report.gateVerdict !== undefined ? [`Gate: ${report.gateVerdict.toUpperCase()}`] : []),
    ...(report.failureClass !== undefined ? [`Class: ${report.failureClass}`] : []),
  ];
  const headerStatus = metaTags.length > 0 ? `${status} · ${metaTags.join(" · ")}` : status;
  const taskLineParts = [
    report.rootTaskId === report.taskId
      ? `Task \`${report.taskId}\``
      : `Task \`${report.taskId}\` · root \`${report.rootTaskId}\``,
  ];
  if (report.executorThreadId !== null) {
    const environmentId = options?.environmentId ?? null;
    taskLineParts.push(
      environmentId !== null
        ? formatThreadLink(
            { environmentId, threadId: report.executorThreadId },
            `${executorName} run`,
          )
        : `thread \`${report.executorThreadId}\``,
    );
  }
  const summary =
    report.summary.length > TASK_REPORT_SUMMARY_MAX_CHARS
      ? `${report.summary.slice(0, TASK_REPORT_SUMMARY_MAX_CHARS).trimEnd()}…\n\n${
          report.executorThreadId !== null
            ? `_Summary truncated (${report.summary.length} chars). Read the full output with \`t3_thread_read({ threadId: "${report.executorThreadId}" })\`._`
            : `_Summary truncated (${report.summary.length} chars)._`
        }`
      : report.summary;
  const sections = [
    `**Task Report** from ${executorName} · ${headerStatus}\n${taskLineParts.join(" · ")}`,
    summary,
  ];
  if (report.questions.length > 0) {
    sections.push(
      `**Questions**\n${report.questions.map((question) => `- ${question}`).join("\n")}`,
    );
  }
  if (report.artifacts.length > 0) {
    sections.push(
      report.artifacts
        .map((artifact) => {
          const title =
            artifact.title !== undefined && artifact.title.length > 0
              ? artifact.title
              : artifact.url;
          return `- [${title}](${artifact.url})`;
        })
        .join("\n"),
    );
  }
  if (report.status === "needs_input") {
    sections.push(`Answer with a new delegated task and inReplyTo \`${report.taskId}\`.`);
  }
  if (options?.outcomeTodoId !== undefined) {
    sections.push(
      `Linked outcome todo: \`${options.outcomeTodoId}\` (call \`bot_todo_complete\` with 1-line verified evidence when delivering to the user).`,
    );
  }
  return sections.join("\n\n");
};

const defaultExecutorName = (receipt: Mail.DelegatedTaskReceipt): Effect.Effect<string> =>
  Effect.succeed(receipt.executorName ?? receipt.toBotId);

const noEnvironmentId = (): Effect.Effect<EnvironmentId | undefined> => Effect.undefined;

export const makeThreadDelivery =
  (
    dispatch: ThreadDispatch,
    resolveExecutorName: (
      receipt: Mail.DelegatedTaskReceipt,
    ) => Effect.Effect<string> = defaultExecutorName,
    resolveEnvironmentId: () => Effect.Effect<EnvironmentId | undefined> = noEnvironmentId,
  ) =>
  (receipt: Mail.DelegatedTaskReceipt): Effect.Effect<Mail.DelegatedTaskDeliveryOutcome> => {
    const replyTo = receipt.replyTo;
    if (replyTo.kind !== "thread") return Effect.succeed(Mail.deliveryOk);
    return Effect.flatMap(
      Effect.zip(resolveExecutorName(receipt), resolveEnvironmentId()),
      ([executorName, environmentId]) =>
        dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`bot-mail-receipt:${receipt.mailId}`),
          threadId: replyTo.threadId,
          messageId: MessageId.make(`bot-mail:${receipt.mailId}`),
          text: formatTaskReport(receipt.report, executorName, {
            environmentId,
            ...(receipt.outcomeTodoId === undefined
              ? {}
              : { outcomeTodoId: receipt.outcomeTodoId }),
          }),
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "system",
          creationSource: "server",
        }).pipe(
          Effect.as(Mail.deliveryOk),
          Effect.catchTags({
            OrchestratorDispatchError: (error) =>
              classifyThreadDispatchError(error) === "permanent"
                ? Effect.succeed(Mail.deliveryPermanent("The target thread is unwritable."))
                : Effect.succeed(
                    Mail.deliveryTransient("Thread delivery failed; it will be retried."),
                  ),
            // A rejected dispatch commits nothing: the target thread is deleted or
            // unwritable for this exact command id, and retrying it cannot change that.
            OrchestratorCommandRejectedError: () =>
              Effect.succeed(Mail.deliveryPermanent("The target thread rejected the receipt.")),
            OrchestratorCommandPreviouslyRejectedError: () =>
              Effect.succeed(Mail.deliveryPermanent("The target thread rejected the receipt.")),
          }),
          Effect.catchCause((cause) =>
            Effect.logError("Delegated task thread delivery failed", cause).pipe(
              Effect.as(Mail.deliveryTransient("Thread delivery failed unexpectedly.")),
            ),
          ),
        ),
    );
  };
