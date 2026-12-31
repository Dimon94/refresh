import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import {
  resolveThreadRequest,
  type ThreadListStatusInput,
} from "@t3tools/client-runtime/state/thread-status";
import {
  isBotConversationThread,
  type Bot,
  type BotId,
  type BotRun,
  type BotThreadLink,
} from "@t3tools/contracts/bots";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { formatThreadLink } from "@t3tools/shared/threadLinks";

export type BotWorkbenchShellLike = Parameters<typeof isThreadWorking>[0] &
  ThreadListStatusInput &
  Pick<EnvironmentThreadShell, "id" | "projectId" | "deletedAt" | "archivedAt" | "activityPhase">;

function isConversationOwnedByBot(botId: BotId, threadId: ThreadId): boolean {
  const prefix = `bot-conversation:${botId}:`;
  return (
    isBotConversationThread(threadId) &&
    threadId.startsWith(prefix) &&
    /^\d+$/.test(threadId.slice(prefix.length))
  );
}

export function resolveBotSelectedThreadOwnership(input: {
  readonly bot: Pick<Bot, "id" | "homeProjectId">;
  readonly selectedThreadId: ThreadId;
  readonly envShells: ReadonlyArray<Pick<BotWorkbenchShellLike, "id" | "projectId">>;
  readonly links: ReadonlyArray<Pick<BotThreadLink, "threadId" | "relation">>;
  readonly runs: ReadonlyArray<Pick<BotRun, "threadId" | "threadState">>;
  readonly linksLoading: boolean;
  readonly runsLoading: boolean;
}): {
  readonly owned: boolean;
  readonly loadingOwnership: boolean;
  readonly isConversation: boolean;
} {
  const selectedShell = input.envShells.find((shell) => shell.id === input.selectedThreadId);
  const matchesHomeProject = selectedShell?.projectId === input.bot.homeProjectId;
  const matchesConversationLink =
    isConversationOwnedByBot(input.bot.id, input.selectedThreadId) ||
    input.links.some(
      (link) => link.threadId === input.selectedThreadId && link.relation === "conversation",
    );
  const matchesRun = input.runs.some(
    (run) => run.threadState === "opened" && run.threadId === input.selectedThreadId,
  );
  const owned = matchesHomeProject || matchesConversationLink || matchesRun;
  const loadingOwnership = !owned && (input.linksLoading || input.runsLoading);
  return {
    owned,
    loadingOwnership,
    isConversation: matchesConversationLink,
  };
}

export function isInteractiveBotViewedShell(shell: BotWorkbenchShellLike | undefined): boolean {
  if (!shell) return false;
  return resolveThreadRequest(shell) !== null || isThreadWorking(shell);
}

export function shouldHideBotWorkbenchComposer(input: {
  readonly isViewingHistory: boolean;
  readonly viewedShell: BotWorkbenchShellLike | undefined;
}): boolean {
  return input.isViewingHistory && !isInteractiveBotViewedShell(input.viewedShell);
}

const MAX_FOLLOW_UP_SUMMARY_CHARS = 240;

export function formatBackgroundRunFollowUpMessage(input: {
  readonly environmentId: EnvironmentId;
  readonly runThreadId: ThreadId;
  readonly runTitle: string;
  readonly runSummary?: string | null | undefined;
  readonly userText: string;
}): string {
  const cleanTitle = input.runTitle.trim() || `Run ${input.runThreadId.slice(0, 8)}`;
  const link = formatThreadLink(
    { environmentId: input.environmentId, threadId: input.runThreadId },
    cleanTitle,
  );
  const rawSummary = input.runSummary?.replace(/\s+/g, " ").trim() ?? "";
  const clippedSummary =
    rawSummary.length > MAX_FOLLOW_UP_SUMMARY_CHARS
      ? `${rawSummary.slice(0, MAX_FOLLOW_UP_SUMMARY_CHARS - 1).trimEnd()}…`
      : rawSummary;
  const contextLines = [
    `> **Background run**: ${link}`,
    ...(clippedSummary ? [`> ${clippedSummary}`] : []),
  ];
  return `${contextLines.join("\n")}\n\n${input.userText.trim()}`;
}

export type BotLiveAlertKind = "wake_breaker" | "mail_tripped" | "undelivered_reports";

export interface BotLiveStatusSummary<TRun extends Pick<BotRun, "outcome"> = BotRun> {
  readonly hasContent: boolean;
  readonly primaryRun: TRun | null;
  readonly extraRunCount: number;
  readonly alerts: ReadonlyArray<BotLiveAlertKind>;
  readonly primaryAlert: BotLiveAlertKind | null;
  readonly extraAlertCount: number;
}

export function summarizeBotLiveStatus<TRun extends Pick<BotRun, "outcome">>(input: {
  readonly bot: Pick<Bot, "wakeBreaker" | "mail">;
  readonly runningRuns: ReadonlyArray<TRun>;
}): BotLiveStatusSummary<TRun> {
  const activeRuns = input.runningRuns.filter((run) => run.outcome.status === "running");
  const alerts: BotLiveAlertKind[] = [];
  if (input.bot.wakeBreaker?.trippedAt != null) alerts.push("wake_breaker");
  if (input.bot.mail?.tripped === true) alerts.push("mail_tripped");
  if ((input.bot.mail?.undeliveredReports ?? 0) > 0) alerts.push("undelivered_reports");

  const primaryRun = activeRuns[0] ?? null;
  const primaryAlert = alerts[0] ?? null;
  return {
    hasContent: primaryRun !== null || primaryAlert !== null,
    primaryRun,
    extraRunCount: Math.max(0, activeRuns.length - 1),
    alerts,
    primaryAlert,
    extraAlertCount: Math.max(0, alerts.length - 1),
  };
}

export function hasBotLiveStatusStripContent(input: {
  readonly bot: Pick<Bot, "wakeBreaker" | "mail">;
  readonly runningRuns: ReadonlyArray<Pick<BotRun, "outcome">>;
}): boolean {
  return summarizeBotLiveStatus(input).hasContent;
}
