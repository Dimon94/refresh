import {
  isBotConversationThread,
  isBotGroupThread,
  TASK_CHAIN_QUERY_TOOL,
  type BotRunId,
} from "@t3tools/contracts/bots";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Layer from "effect/Layer";

import { ToolApprovalPolicy } from "../../orchestration-v2/ToolApprovalPolicy.ts";

const runningByThread = new Map<
  ThreadId,
  { runId: BotRunId; claimed: boolean; tools: readonly string[]; commitmentId: string | undefined }
>();

const MAX_QUIET_BOT_RUN_THREADS = 500;
const quietBotRunThreads = new Set<ThreadId>();

export function markBotRunThreadQuiet(threadId: ThreadId): void {
  quietBotRunThreads.delete(threadId);
  quietBotRunThreads.add(threadId);
  if (quietBotRunThreads.size > MAX_QUIET_BOT_RUN_THREADS) {
    const oldest = quietBotRunThreads.values().next().value;
    if (oldest !== undefined) quietBotRunThreads.delete(oldest);
  }
}

export function isBotRunThreadQuiet(threadId: ThreadId): boolean {
  return quietBotRunThreads.has(threadId);
}

export function registerBotRunThread(
  threadId: ThreadId,
  runId: BotRunId,
  claimed = false,
  tools: readonly string[] = [],
  commitmentId?: string,
) {
  runningByThread.set(threadId, { runId, claimed, tools, commitmentId });
  return () => runningByThread.delete(threadId);
}

export function botRunEnvForThread(threadId: ThreadId): Record<string, string> {
  const runId = runningByThread.get(threadId)?.runId;
  return runId === undefined ? {} : { REFRESH_BOT_RUN_ID: runId };
}

export function isClaimToolApproved(threadId: ThreadId, tool: string, args: unknown): boolean {
  const run = runningByThread.get(threadId);
  if (
    tool === TASK_CHAIN_QUERY_TOOL &&
    (run !== undefined || isBotConversationThread(threadId) || isBotGroupThread(threadId))
  ) {
    return true;
  }
  if (!run?.claimed || !args || typeof args !== "object" || Array.isArray(args)) return false;
  if (
    ("runId" in args && args.runId !== run.runId) ||
    ("threadId" in args && args.threadId !== threadId)
  )
    return false;
  if (tool !== "refresh_bots") return run.tools.includes(tool);
  if (!("action" in args)) return false;
  if (args.action === "runStart" || args.action === "runFinish") return true;
  if (run.commitmentId !== undefined) {
    if (args.action === "commitments") return true;
    if (args.action === "fulfill" || args.action === "cancel")
      return "input" in args && args.input === run.commitmentId;
  }
  return (
    args.action === "emit" &&
    run.tools.includes(tool) &&
    "topic" in args &&
    args.topic === "refresh.inbox"
  );
}

function isClaimThread(threadId: ThreadId) {
  return runningByThread.get(threadId)?.claimed === true;
}

export const botToolApprovalPolicyLayer = Layer.succeed(ToolApprovalPolicy, {
  envForThread: botRunEnvForThread,
  isToolApproved: isClaimToolApproved,
  isClaimThread,
});
