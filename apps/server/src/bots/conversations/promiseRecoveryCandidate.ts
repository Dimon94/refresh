import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { botHomeProjectId, parseBotConversationThreadId } from "@t3tools/contracts/bots";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";

const IMMEDIATE_PROMISE =
  /(?:^(?:(?:好的?|收到|明白)[，。！、：,:!]?\s*)?(?:我(?:来|先)?(?:现在就?|马上|立即|这就|立刻|接下来就)|(?:现在就?|马上|这就|立即)去?)(?:去|先|来)?(?:查|核实|确认|验证|检查|处理|做|跑|执行|修复)|(?:^|\b)(?:i(?:['’]ll| will)|let me)\s+(?:now\s+|immediately\s+|go\s+)?(?:check|look up|look into|find out|verify|confirm|inspect|run|do|fix|investigate)\b)/iu;
const CONDITIONAL_OR_WAITING =
  /[?？]|\b(?:if|unless|once|when|waiting|wait|later|tomorrow|next (?:time|week)|already|permission|approval)\b|(?:如果|要是|之后再|等到|等你|等我|请你|待你|稍后|以后|明天|下次|已经|批准|授权|审批)/iu;

const BLOCKING_ITEMS = [
  "notification",
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
  "thread_created",
  "user_input_request",
  "approval_request",
  "secret_request",
  "link_request",
  "handoff_request",
  "feedback_request",
  "run_interrupt_request",
  "proposed_plan",
  "todo_list",
  "compaction",
  "handoff",
  "fork",
  "error",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

export const readCandidate = Effect.fn("BotPromiseRecovery.readCandidate")(function* (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  runId: RunId,
) {
  const bot = parseBotConversationThreadId(threadId);
  if (bot === null) return undefined;
  const thread = yield* projections.getThreadShell(threadId);
  if (
    thread === null ||
    thread.latestRunId !== runId ||
    thread.handoffBlocked === true ||
    thread.pendingRuntimeRequest !== null ||
    (thread.pendingGuestMessageCount ?? 0) > 0 ||
    (thread.runningSubagentCount ?? 0) > 0 ||
    thread.hasActionableProposedPlan ||
    thread.projectId !== botHomeProjectId(bot.botId) ||
    thread.lineage.parentThreadId !== null ||
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.interactionMode !== "default" ||
    thread.runtimeMode !== "approval-required"
  )
    return undefined;

  const {
    runs: [run],
  } = yield* projections.getThreadRecords(threadId, ["runs"], {
    runIds: [runId],
  });
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  if (
    run === undefined ||
    run.status !== "completed" ||
    run.completedAt === null ||
    now - DateTime.toEpochMillis(run.completedAt) > 15_000 ||
    run.rootNodeId === null ||
    run.activeAttemptId === null ||
    run.providerThreadId === null ||
    run.permissionDenied === true ||
    run.outputSchema !== undefined ||
    run.delegatedTaskId !== undefined ||
    run.usageLimitContinuationOfRunId !== undefined ||
    run.restartContinuationOfRunId !== undefined ||
    run.manualContinuationOfRunId !== undefined ||
    !Equal.equals(thread.modelSelection, run.modelSelection)
  )
    return undefined;

  const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
    messageIds: [run.userMessageId],
  });
  const user = messages[0];
  if (
    user?.role !== "user" ||
    user.createdBy !== "user" ||
    (user.creationSource !== "web" && user.creationSource !== "mobile") ||
    user.context?.guest !== undefined ||
    user.scheduledTaskId !== undefined ||
    user.notification !== undefined ||
    user.workflowScript === true ||
    user.attachments.length !== 0 ||
    user.text.length > 2_400 ||
    user.text.trim().length === 0 ||
    user.text.trimStart().startsWith("/")
  )
    return undefined;

  const [answer, ...otherMessages] = yield* projections.getTurnItemTail(threadId, {
    runIds: [run.id],
    types: ["assistant_message", "user_message"],
    limit: 3,
  });
  if (
    answer?.type !== "assistant_message" ||
    answer.status !== "completed" ||
    answer.streaming ||
    answer.text.length > 3_000 ||
    answer.nodeId !== run.rootNodeId ||
    answer.delivery === "async" ||
    answer.phase === "commentary" ||
    otherMessages.some((item) => item.type === "user_message" && item.messageId !== user.id)
  )
    return undefined;
  const tail =
    answer.text
      .trim()
      .split(/\n\s*\n/u)
      .at(-1)
      ?.trim() ?? "";
  if (tail.length > 280 || !IMMEDIATE_PROMISE.test(tail) || CONDITIONAL_OR_WAITING.test(tail))
    return undefined;

  // A long transcript can conceal an earlier steer or action. Treat it as ambiguous.
  if (otherMessages.length === 2) return undefined;

  const blockers = yield* projections.getTurnItemTail(threadId, {
    runIds: [run.id],
    types: BLOCKING_ITEMS,
    limit: 1,
  });
  if (blockers.length !== 0) return undefined;

  const { attempts, providerTurns, providerThreads } = yield* projections.getThreadRecords(
    threadId,
    ["attempts", "providerTurns", "providerThreads"],
    {
      attemptIds: [run.activeAttemptId],
      providerTurnAttemptId: run.activeAttemptId,
      providerTurnThreadIds: [run.providerThreadId],
      providerThreadIds: [run.providerThreadId],
    },
  );
  const attempt = attempts[0];
  if (
    attempt?.status !== "completed" ||
    attempt.reason !== "initial" ||
    attempt.startedModes?.runtimeMode !== thread.runtimeMode ||
    attempt.startedModes?.interactionMode !== thread.interactionMode ||
    !providerTurns.some(
      (turn) =>
        turn.id === answer.providerTurnId &&
        turn.status === "completed" &&
        turn.nodeId === run.rootNodeId &&
        turn.promptDropped !== true,
    ) ||
    providerThreads[0] === undefined ||
    (providerThreads[0].pendingBackgroundTasks?.length ?? 0) > 0
  )
    return undefined;

  return { user: user.text, answer: answer.text };
});
