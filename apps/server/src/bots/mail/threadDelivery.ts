import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { TaskReport } from "@t3tools/contracts/bots";
import type { WorkSessionDeliveryEnvelope } from "../workSessions/WorkSessionService.ts";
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

export const formatTaskReport = (report: TaskReport, executorName: string): string => {
  const status =
    report.status === "completed"
      ? "Completed"
      : report.status === "needs_input"
        ? "Needs input"
        : "Failed";
  const sections = [`**Task Report** from ${executorName} · ${status}`, report.summary];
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
  return sections.join("\n\n");
};

const defaultExecutorName = (receipt: Mail.DelegatedTaskReceipt): Effect.Effect<string> =>
  Effect.succeed(receipt.executorName ?? receipt.toBotId);

export const makeWorkSessionThreadDelivery =
  (dispatch: ThreadDispatch) =>
  (envelope: WorkSessionDeliveryEnvelope): Effect.Effect<Mail.DelegatedTaskDeliveryOutcome> => {
    const replyTo = envelope.replyTo;
    if (replyTo.kind !== "thread") return Effect.succeed(Mail.deliveryOk);
    return dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`work-session-report:${envelope.taskId}`),
      threadId: replyTo.threadId,
      messageId: MessageId.make(`work-session:${envelope.taskId}`),
      text: formatTaskReport(envelope.report, envelope.executorName),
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
            : Effect.succeed(Mail.deliveryTransient("Thread delivery failed; it will be retried.")),
        OrchestratorCommandRejectedError: () =>
          Effect.succeed(Mail.deliveryPermanent("The target thread rejected the report.")),
        OrchestratorCommandPreviouslyRejectedError: () =>
          Effect.succeed(Mail.deliveryPermanent("The target thread rejected the report.")),
      }),
      Effect.catchCause((cause) =>
        Effect.logError("Work session thread delivery failed", cause).pipe(
          Effect.as(Mail.deliveryTransient("Thread delivery failed unexpectedly.")),
        ),
      ),
    );
  };

export const makeThreadDelivery =
  (
    dispatch: ThreadDispatch,
    resolveExecutorName: (
      receipt: Mail.DelegatedTaskReceipt,
    ) => Effect.Effect<string> = defaultExecutorName,
  ) =>
  (receipt: Mail.DelegatedTaskReceipt): Effect.Effect<Mail.DelegatedTaskDeliveryOutcome> => {
    const replyTo = receipt.replyTo;
    if (replyTo.kind !== "thread") return Effect.succeed(Mail.deliveryOk);
    return Effect.flatMap(resolveExecutorName(receipt), (executorName) =>
      dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`bot-mail-receipt:${receipt.mailId}`),
        threadId: replyTo.threadId,
        messageId: MessageId.make(`bot-mail:${receipt.mailId}`),
        text: formatTaskReport(receipt.report, executorName),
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
