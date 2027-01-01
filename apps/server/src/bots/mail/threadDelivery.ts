import { CommandId, type EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import {
  DELEGATED_TASK_STATUS_TOOL,
  type BotUserTodoId,
  type TaskReport,
} from "@t3tools/contracts/bots";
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

export const TASK_REPORT_SUMMARY_MAX_CHARS = 1_500;

export interface FormatTaskReportOptions {
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly outcomeTodoId?: BotUserTodoId | undefined;
}

export interface FormattedTaskReportEntry {
  readonly report: TaskReport;
  readonly executorName: string;
  readonly options?: FormatTaskReportOptions | undefined;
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
  const drillDownHint =
    report.executorThreadId !== null
      ? `Read full details with \`${DELEGATED_TASK_STATUS_TOOL}({ mailId: "${report.taskId}" })\` or \`t3_thread_read({ threadId: "${report.executorThreadId}" })\`.`
      : `Read full details with \`${DELEGATED_TASK_STATUS_TOOL}({ mailId: "${report.taskId}" })\`.`;
  const truncationSuffix = `…\n\n_Summary truncated (${report.summary.length} chars). ${drillDownHint}_`;
  const prefixBudget = Math.max(0, TASK_REPORT_SUMMARY_MAX_CHARS - truncationSuffix.length);
  const summary =
    report.summary.length > TASK_REPORT_SUMMARY_MAX_CHARS
      ? `${report.summary.slice(0, prefixBudget).trimEnd()}${truncationSuffix}`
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
      `Linked outcome todo: \`${options.outcomeTodoId}\` (read the checklist and verify the result before closing).`,
    );
  }
  return sections.join("\n\n");
};

export const formatTaskReportBatch = (entries: ReadonlyArray<FormattedTaskReportEntry>): string => {
  if (entries.length === 0) return "";
  if (entries.length === 1) {
    const [only] = entries;
    return formatTaskReport(only!.report, only!.executorName, only!.options);
  }
  const body = entries
    .map(
      (entry, index) =>
        `### ${index + 1}. ${formatTaskReport(entry.report, entry.executorName, entry.options)}`,
    )
    .join("\n\n---\n\n");
  return `**Task Reports (${entries.length})**\n\n${body}`;
};

const resolveReceiptIds = (
  receipts: ReadonlyArray<Mail.DelegatedTaskReceipt>,
): { readonly commandId: CommandId; readonly messageId: MessageId } => {
  const persistedBatchKey = receipts[0]?.deliveryBatchKey;
  if (persistedBatchKey != null && persistedBatchKey.startsWith("batch:")) {
    const hash = persistedBatchKey.slice("batch:".length);
    return {
      commandId: CommandId.make(`bot-mail-receipt-batch:${hash}`),
      messageId: MessageId.make(`bot-mail-batch:${hash}`),
    };
  }
  if (persistedBatchKey != null && persistedBatchKey.startsWith("single:")) {
    const singleId = persistedBatchKey.slice("single:".length);
    return {
      commandId: CommandId.make(`bot-mail-receipt:${singleId}`),
      messageId: MessageId.make(`bot-mail:${singleId}`),
    };
  }
  if (receipts.length === 1) {
    const only = receipts[0]!;
    return {
      commandId: CommandId.make(`bot-mail-receipt:${only.mailId}`),
      messageId: MessageId.make(`bot-mail:${only.mailId}`),
    };
  }
  const hash = Mail.delegatedTaskBatchKey(receipts.map((receipt) => receipt.mailId)).slice(
    "batch:".length,
  );
  return {
    commandId: CommandId.make(`bot-mail-receipt-batch:${hash}`),
    messageId: MessageId.make(`bot-mail-batch:${hash}`),
  };
};

const defaultExecutorName = (receipt: Mail.DelegatedTaskReceipt): Effect.Effect<string> =>
  Effect.succeed(receipt.executorName ?? receipt.toBotId);

const noEnvironmentId = (): Effect.Effect<EnvironmentId | undefined> => Effect.undefined;

export const makeThreadDelivery = (
  dispatch: ThreadDispatch,
  resolveExecutorName: (
    receipt: Mail.DelegatedTaskReceipt,
  ) => Effect.Effect<string> = defaultExecutorName,
  resolveEnvironmentId: () => Effect.Effect<EnvironmentId | undefined> = noEnvironmentId,
): Mail.ThreadReceiptDelivery => {
  const dispatchReceiptMessage = (input: {
    readonly commandId: CommandId;
    readonly messageId: MessageId;
    readonly threadId: Extract<
      Mail.DelegatedTaskReceipt["replyTo"],
      { kind: "thread" }
    >["threadId"];
    readonly text: string;
  }): Effect.Effect<Mail.DelegatedTaskDeliveryOutcome> =>
    dispatch({
      type: "message.dispatch",
      commandId: input.commandId,
      threadId: input.threadId,
      messageId: input.messageId,
      text: input.text,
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
    );

  const deliverOne = (
    receipt: Mail.DelegatedTaskReceipt,
  ): Effect.Effect<Mail.DelegatedTaskDeliveryOutcome> => {
    const replyTo = receipt.replyTo;
    if (replyTo.kind !== "thread") return Effect.succeed(Mail.deliveryOk);
    const { commandId, messageId } = resolveReceiptIds([receipt]);
    return Effect.flatMap(
      Effect.zip(resolveExecutorName(receipt), resolveEnvironmentId()),
      ([executorName, environmentId]) =>
        dispatchReceiptMessage({
          commandId,
          messageId,
          threadId: replyTo.threadId,
          text: formatTaskReport(receipt.report, executorName, {
            environmentId,
            ...(receipt.outcomeTodoId === undefined
              ? {}
              : { outcomeTodoId: receipt.outcomeTodoId }),
          }),
        }),
    );
  };

  const deliverBatch = (
    receipts: ReadonlyArray<Mail.DelegatedTaskReceipt>,
  ): Effect.Effect<Mail.DelegatedTaskDeliveryOutcome> => {
    if (receipts.length === 0) return Effect.succeed(Mail.deliveryOk);
    if (receipts.length === 1) return deliverOne(receipts[0]!);
    const firstReplyTo = receipts[0]!.replyTo;
    if (firstReplyTo.kind !== "thread") return Effect.succeed(Mail.deliveryOk);
    const { commandId, messageId } = resolveReceiptIds(receipts);
    return Effect.flatMap(
      Effect.zip(Effect.forEach(receipts, resolveExecutorName), resolveEnvironmentId()),
      ([executorNames, environmentId]) =>
        dispatchReceiptMessage({
          commandId,
          messageId,
          threadId: firstReplyTo.threadId,
          text: formatTaskReportBatch(
            receipts.map((receipt, index) => ({
              report: receipt.report,
              executorName: executorNames[index]!,
              options: {
                environmentId,
                ...(receipt.outcomeTodoId === undefined
                  ? {}
                  : { outcomeTodoId: receipt.outcomeTodoId }),
              },
            })),
          ),
        }),
    );
  };

  return Object.assign(deliverOne, { deliverBatch });
};
