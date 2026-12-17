import type { BotRunId, ThreadId } from "@t3tools/contracts";

const runningByThread = new Map<ThreadId, { runId: BotRunId; claimed: boolean }>();

export function registerBotRunThread(threadId: ThreadId, runId: BotRunId, claimed = false) {
  runningByThread.set(threadId, { runId, claimed });
  return () => runningByThread.delete(threadId);
}

export function botRunEnvForThread(threadId: ThreadId): Record<string, string> {
  const runId = runningByThread.get(threadId)?.runId;
  return runId === undefined ? {} : { REFRESH_BOT_RUN_ID: runId };
}

export function isClaimReceipt(threadId: ThreadId, tool: string, args: unknown): boolean {
  const run = runningByThread.get(threadId);
  if (
    !run?.claimed ||
    tool !== "refresh_bots" ||
    !args ||
    typeof args !== "object" ||
    !("action" in args)
  )
    return false;
  return (
    (args.action === "runStart" || args.action === "runFinish") &&
    (!("runId" in args) || args.runId === run.runId)
  );
}

export function isClaimThread(threadId: ThreadId) {
  return runningByThread.get(threadId)?.claimed === true;
}
