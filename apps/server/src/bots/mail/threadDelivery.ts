import { CommandId, MessageId } from "@t3tools/contracts";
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

export const makeThreadDelivery =
  (dispatch: ThreadDispatch) =>
  (receipt: Mail.DelegatedTaskReceipt): Effect.Effect<Mail.DelegatedTaskDeliveryOutcome> => {
    const replyTo = receipt.replyTo;
    if (replyTo.kind !== "thread") return Effect.succeed(Mail.deliveryOk);
    return dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`bot-mail-receipt:${receipt.mailId}`),
      threadId: replyTo.threadId,
      messageId: MessageId.make(`bot-mail:${receipt.mailId}`),
      text:
        `Delegated task reply from your mail ${receipt.mailId} (${receipt.status}):\n` +
        (receipt.summary ?? "The Run ended without a summary."),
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
  };
