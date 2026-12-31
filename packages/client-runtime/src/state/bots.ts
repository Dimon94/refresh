import {
  applyBotGroupRoomStreamEvent,
  DEFAULT_BOT_AUTONOMY_MODE,
  isBotConversationThread,
  isBotGroupThread,
  type Bot,
  type BotAutonomyMode,
  type BotGroupRoomStreamEvent,
  type BotGroupSnapshot,
  type BotId,
  type TopicMessage,
  type BotRun,
  StructuredMemoryKind,
  type StructuredMemoryRecord,
} from "@t3tools/contracts/bots";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { type ActivityPhase } from "@t3tools/contracts/orchestrationV2";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type * as Atom from "effect/reactivity/Atom";
import { mSource, msg, part, plural, type M, type Msg } from "gt-i18n";

export const BOT_AUTONOMY_MODES: readonly BotAutonomyMode[] = ["manual", "supervised", "auto"];

export function resolveBotAutonomyMode(bot: Pick<Bot, "autonomyMode">): BotAutonomyMode {
  return bot.autonomyMode ?? DEFAULT_BOT_AUTONOMY_MODE;
}

export const botAutonomyModeConfig: Record<
  BotAutonomyMode,
  { readonly label: string | Msg; readonly description: string | Msg }
> = {
  manual: {
    label: msg({ context: "Bot autonomy mode" })`Manual`,
    description: msg(
      "Asks for your confirmation before dispatching work or running consequential actions.",
    ),
  },
  supervised: {
    label: msg({ context: "Bot autonomy mode" })`Supervised`,
    description: msg(
      "Executes work automatically, then pauses for your sign-off before final delivery.",
    ),
  },
  auto: {
    label: msg({ context: "Bot autonomy mode" })`Auto`,
    description: msg("Advances autonomously within your standing rules and owner boundaries."),
  },
};

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  resolveThreadRequest,
  type ThreadListRowStatusInput,
} from "./threadStatus.ts";

export function groupBotRuns(runs: readonly BotRun[]) {
  const localDay = new Intl.DateTimeFormat("en-CA");
  const groups: BotRun[][] = [];
  let previousKey: string | undefined;
  for (const run of runs) {
    const key =
      run.trigger.kind === "schedule" &&
      run.outcome.status === "skipped_precheck" &&
      run.threadId === null &&
      run.outputCount === 0 &&
      (run.coalescedCount ?? 1) === 1 &&
      (!run.notificationDisposition || run.notificationDisposition === "none") &&
      run.outcome.reason.trim()
        ? JSON.stringify([
            run.botId,
            run.trigger.scheduleId,
            run.templateVersion,
            localDay.format(Date.parse(run.startedAt)),
            run.outcome.reason,
          ])
        : undefined;
    if (key && previousKey === key) groups.at(-1)!.push(run);
    else groups.push([run]);
    previousKey = key;
  }
  return groups;
}

export function botRunSchedule(run: BotRun, schedules: Bot["schedules"]) {
  const { trigger } = run;
  return trigger.kind === "schedule"
    ? schedules.find((s) => s.id === trigger.scheduleId)
    : undefined;
}

export function botRunReason(reason: string, m: M) {
  switch (reason) {
    case "No work found.":
      return m(msg("No work found."));
    case "Precheck is unavailable for this task.":
      return m(msg("Precheck is unavailable for this task."));
    case "Precheck failed or timed out.":
      return m(msg("Precheck failed or timed out."));
    default:
      return reason;
  }
}

export function botRunDetails(run: BotRun, m: M) {
  const { outcome } = run;
  if ("reason" in outcome) return botRunReason(outcome.reason, m);
  return outcome.status === "succeeded" && !run.quiet && outcome.summary.trim() !== "[NO_REPLY]"
    ? outcome.summary
    : null;
}

export function inboxRunTarget(message: TopicMessage) {
  if (message.source.kind === "bot_run") {
    return { botId: message.source.botId, runId: message.source.botRunId };
  }
  return message.source.kind === "host" ? message.source.run : null;
}

export type BotConversationShellSummary = Pick<
  EnvironmentThreadShell,
  | "id"
  | "deletedAt"
  | "archivedAt"
  | "settledOverride"
  | "itemCount"
  | "visibleItemCount"
  | "latestUserMessageAt"
  | "latestRun"
>;

export function isEmptyBotConversationThread(
  shell: Pick<
    BotConversationShellSummary,
    "id" | "itemCount" | "visibleItemCount" | "latestUserMessageAt" | "latestRun"
  >,
): boolean {
  return (
    isBotConversationThread(shell.id) &&
    shell.itemCount === 0 &&
    shell.visibleItemCount === 0 &&
    shell.latestUserMessageAt === null &&
    shell.latestRun === null
  );
}

function isEmptyBotGroupThread(
  shell: Pick<
    BotConversationShellSummary,
    "id" | "itemCount" | "visibleItemCount" | "latestUserMessageAt" | "latestRun"
  >,
): boolean {
  return (
    isBotGroupThread(shell.id) &&
    shell.itemCount === 0 &&
    shell.visibleItemCount === 0 &&
    shell.latestUserMessageAt === null &&
    shell.latestRun === null
  );
}

export function isBotBackgroundRunThread(
  thread: Pick<EnvironmentThreadShell, "id" | "projectId">,
  botHomeProjectIds: { readonly has: (projectId: EnvironmentThreadShell["projectId"]) => boolean },
): boolean {
  if (!botHomeProjectIds.has(thread.projectId)) return false;
  if (isBotConversationThread(thread.id) || isBotGroupThread(thread.id)) return false;
  // Explicitly launched MCP work sessions targeting a Bot home folder stay visible as work threads.
  if (thread.id.startsWith("mcp:launch:")) return false;
  return true;
}

export function resolveBotMainConversationTarget(
  bot: Pick<Bot, "id" | "conversationThreadId">,
  shells: ReadonlyArray<BotConversationShellSummary>,
): { readonly botId: BotId; readonly threadId: ThreadId | null } {
  return {
    botId: bot.id,
    threadId: resolveBotActiveThreadId(bot, shells),
  };
}

export function resolveBotActiveThreadId(
  bot: Pick<Bot, "conversationThreadId">,
  shells: ReadonlyArray<BotConversationShellSummary>,
): ThreadId | null {
  const currentId = bot.conversationThreadId;
  if (currentId === null) return null;
  const shell = shells.find((candidate) => candidate.id === currentId);
  if (!shell) return null;
  if (
    shell.deletedAt !== null ||
    shell.archivedAt !== null ||
    shell.settledOverride === "settled" ||
    isEmptyBotConversationThread(shell)
  ) {
    return null;
  }
  return shell.id;
}

export type BotPresenceBucket = "running" | "todo" | "idle";
export type BotTodoKind = "waiting" | "error" | "unseen";

export type BotPresenceThreadShell = BotConversationShellSummary &
  ThreadListRowStatusInput &
  Pick<
    EnvironmentThreadShell,
    "projectId" | "title" | "updatedAt" | "activityPhase" | "activityLabel"
  > & {
    readonly lastVisitedAt?: string | null | undefined;
  };

interface BotPresenceBase {
  readonly bot: Bot;
  readonly threadId: ThreadId | null;
  readonly updatedAt: string | null;
  /** Independent of the highest-priority card label and assigned-only counter. */
  readonly hasExecutingRun: boolean;
}

export interface BotRunningPresence extends BotPresenceBase {
  readonly bucket: "running";
  readonly activityPhase: ActivityPhase;
  readonly activityLabel: string | null;
}

export interface BotTodoPresence extends BotPresenceBase {
  readonly bucket: "todo";
  readonly todoKind: BotTodoKind;
  readonly activityLabel: string | null;
}

export interface BotIdlePresence extends BotPresenceBase {
  readonly bucket: "idle";
}

export type BotPresenceEntry = BotRunningPresence | BotTodoPresence | BotIdlePresence;

export function presenceToAvatarState(entry: BotPresenceEntry | undefined) {
  if (!entry) return "idle";
  switch (entry.bucket) {
    case "running":
      return entry.activityPhase === "tool" ? "working" : "thinking";
    case "todo":
      return entry.todoKind;
    case "idle":
      return entry.bot.mail?.paused ? "error" : "idle";
  }
}

export function presenceToAvatarProps(entry: BotPresenceEntry | undefined) {
  const activityState =
    entry?.hasExecutingRun && entry.bucket !== "running" ? "working" : presenceToAvatarState(entry);
  return {
    activityState,
    backgroundRunning: activityState === "thinking" && entry?.hasExecutingRun === true,
  } as const;
}

export function resolveBotOpenThreadId(
  entry: BotPresenceEntry,
  shells: ReadonlyArray<BotConversationShellSummary>,
): ThreadId | null {
  return resolveBotMainConversationTarget(entry.bot, shells).threadId;
}

export interface BotPresenceSlice<T> {
  readonly all: ReadonlyArray<T>;
  readonly visible: ReadonlyArray<T>;
  readonly overflow: ReadonlyArray<T>;
  readonly overflowCount: number;
  readonly total: number;
}

export interface BotAssignedSessionSummary {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly activityLabel: string | null;
  readonly updatedAt: string;
}

export interface BotPinnedPresence {
  readonly entry: BotPresenceEntry;
  /** Number of active Refresh sessions assigned or delegated by this Bot. */
  readonly runningCount: number;
  /** Active Refresh sessions assigned or delegated by this Bot, newest first. */
  readonly assignedRunningSessions: ReadonlyArray<BotAssignedSessionSummary>;
  readonly pendingRun?: Pick<BotRun, "id" | "startedAt" | "outcome"> & {
    readonly endedAt?: string | null;
  };
  readonly healthError?: string;
}

export type PinnedBotCardPrimaryState =
  | { readonly kind: "disabled" }
  | { readonly kind: "waiting"; readonly label: string | null }
  | {
      readonly kind: "error";
      readonly detail: string | null;
      readonly isHealthError: boolean;
    }
  | {
      readonly kind: "pending_run";
      readonly runId: NonNullable<BotPinnedPresence["pendingRun"]>["id"];
      readonly startedAt: NonNullable<BotPinnedPresence["pendingRun"]>["startedAt"];
    }
  | { readonly kind: "unseen"; readonly label: string | null }
  | {
      readonly kind: "assigned_running";
      readonly count: number;
      readonly sessionTitle: string | null;
    }
  | {
      readonly kind: "self_running";
      readonly phase: ActivityPhase;
      readonly label: string | null;
    }
  | { readonly kind: "delegation_paused" }
  | { readonly kind: "idle" };

export interface PinnedBotCardModel {
  readonly statusIcon: BotTodoKind | null;
  readonly primary: PinnedBotCardPrimaryState;
  /**
   * Top-right assigned-session count shown only when it adds distinct information
   * that does not duplicate the primary subtitle.
   */
  readonly headerAssignedRunningCount: number;
  readonly secondaryHealthError: string | null;
  readonly secondaryPendingRun: BotPinnedPresence["pendingRun"] | null;
}

export function resolvePinnedBotCardModel(pinned: BotPinnedPresence): PinnedBotCardModel {
  const { entry, runningCount, assignedRunningSessions, pendingRun, healthError } = pinned;
  const bot = entry.bot;

  if (bot.status !== "enabled") {
    return {
      statusIcon: null,
      primary: { kind: "disabled" },
      headerAssignedRunningCount: runningCount,
      secondaryHealthError: null,
      secondaryPendingRun: null,
    };
  }

  if (entry.bucket === "todo" && entry.todoKind === "waiting") {
    return {
      statusIcon: "waiting",
      primary: { kind: "waiting", label: entry.activityLabel },
      headerAssignedRunningCount: runningCount,
      secondaryHealthError: healthError ?? null,
      secondaryPendingRun: pendingRun ?? null,
    };
  }

  if (entry.bucket === "todo" && entry.todoKind === "error") {
    return {
      statusIcon: "error",
      primary: {
        kind: "error",
        detail: healthError ?? entry.activityLabel,
        isHealthError: healthError !== undefined,
      },
      headerAssignedRunningCount: runningCount,
      secondaryHealthError: null,
      secondaryPendingRun: pendingRun ?? null,
    };
  }

  if (pendingRun !== undefined) {
    return {
      statusIcon: "error",
      primary: {
        kind: "pending_run",
        runId: pendingRun.id,
        startedAt: pendingRun.startedAt,
      },
      headerAssignedRunningCount: runningCount,
      secondaryHealthError: healthError ?? null,
      secondaryPendingRun: null,
    };
  }

  if (healthError !== undefined) {
    return {
      statusIcon: "error",
      primary: {
        kind: "error",
        detail: healthError,
        isHealthError: true,
      },
      headerAssignedRunningCount: runningCount,
      secondaryHealthError: null,
      secondaryPendingRun: null,
    };
  }

  if (entry.bucket === "todo" && entry.todoKind === "unseen") {
    return {
      statusIcon: "unseen",
      primary: { kind: "unseen", label: entry.activityLabel },
      headerAssignedRunningCount: runningCount,
      secondaryHealthError: null,
      secondaryPendingRun: null,
    };
  }

  if (runningCount > 0) {
    const sessionTitle = assignedRunningSessions[0]?.title.trim() || null;
    return {
      statusIcon: null,
      primary: {
        kind: "assigned_running",
        count: runningCount,
        sessionTitle,
      },
      headerAssignedRunningCount: sessionTitle !== null ? runningCount : 0,
      secondaryHealthError: null,
      secondaryPendingRun: null,
    };
  }

  if (entry.bucket === "running") {
    return {
      statusIcon: null,
      primary: {
        kind: "self_running",
        phase: entry.activityPhase,
        label: entry.activityLabel,
      },
      headerAssignedRunningCount: 0,
      secondaryHealthError: null,
      secondaryPendingRun: null,
    };
  }

  if (bot.mail?.paused) {
    return {
      statusIcon: null,
      primary: { kind: "delegation_paused" },
      headerAssignedRunningCount: 0,
      secondaryHealthError: null,
      secondaryPendingRun: null,
    };
  }

  return {
    statusIcon: null,
    primary: { kind: "idle" },
    headerAssignedRunningCount: 0,
    secondaryHealthError: null,
    secondaryPendingRun: null,
  };
}

export interface BotPresenceProjection {
  readonly pinned: ReadonlyArray<BotPinnedPresence>;
  readonly running: BotPresenceSlice<BotRunningPresence>;
  readonly idle: BotPresenceSlice<BotIdlePresence>;
  readonly todos: BotPresenceSlice<BotTodoPresence>;
  readonly byBotId: ReadonlyMap<BotId, BotPresenceEntry>;
}

export interface ProjectBotPresenceOptions {
  readonly runningCap?: number;
  readonly idleCap?: number;
  readonly todoCap?: number;
}

const DEFAULT_PRESENCE_CAP = 3;

const TODO_KIND_PRIORITY: Record<BotTodoKind, number> = {
  waiting: 0,
  error: 1,
  unseen: 2,
};

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function makeSlice<T>(items: ReadonlyArray<T>, cap: number): BotPresenceSlice<T> {
  const safeCap = Math.max(0, cap);
  const visible = items.slice(0, safeCap);
  const overflow = items.slice(safeCap);
  return {
    all: items,
    visible,
    overflow,
    overflowCount: overflow.length,
    total: items.length,
  };
}

function isAssignedRefreshSessionRunning(shell: BotPresenceThreadShell): boolean {
  if (shell.settledOverride === "settled") return false;
  if (resolveThreadRequest(shell) !== null) return false;
  const status = resolveThreadListRowStatus(shell);
  if (status === "working" || status === "preparing") return true;
  return (
    status === "waiting" &&
    shell.runtime?.status === "running" &&
    shell.blockedOnThreadWait === true
  );
}

function collectAssignedRunningSessions(
  bot: Pick<Bot, "conversationThreadId" | "homeProjectId" | "assignedThreadIds">,
  shellsById: ReadonlyMap<ThreadId, BotPresenceThreadShell>,
): ReadonlyArray<BotAssignedSessionSummary> {
  if (!bot.assignedThreadIds?.length) return [];
  const seen = new Set<ThreadId>();
  const active: Array<BotAssignedSessionSummary> = [];
  for (const threadId of bot.assignedThreadIds) {
    if (seen.has(threadId)) continue;
    seen.add(threadId);
    if (threadId === bot.conversationThreadId) continue;
    const shell = shellsById.get(threadId);
    if (!shell || shell.projectId === bot.homeProjectId) continue;
    if (!isAssignedRefreshSessionRunning(shell)) continue;
    active.push({
      threadId: shell.id,
      title: shell.title.trim(),
      activityLabel: shell.activityLabel?.trim() || null,
      updatedAt: shell.updatedAt,
    });
  }
  active.sort(
    (left, right) =>
      parseTimestampMs(right.updatedAt) - parseTimestampMs(left.updatedAt) ||
      left.threadId.localeCompare(right.threadId),
  );
  return active;
}

function newestShell(
  shells: ReadonlyArray<BotPresenceThreadShell>,
): BotPresenceThreadShell | undefined {
  let best: BotPresenceThreadShell | undefined;
  let bestMs = -1;
  for (const shell of shells) {
    const ms = parseTimestampMs(shell.updatedAt);
    if (best === undefined || ms > bestMs) {
      best = shell;
      bestMs = ms;
    }
  }
  return best;
}

function resolveBotHealthError(
  bot: Bot,
  resolve: M,
): { readonly reason: string; readonly updatedAt: string | null } | null {
  if (bot.wakeBreaker?.trippedAt != null) {
    return {
      reason:
        bot.wakeBreaker.trippedReason?.trim() ||
        resolve(
          msg`Background runs paused (${{ limit: bot.wakeBreaker.maxRunsPerHour }}/hr limit reached)`,
        ),
      updatedAt: bot.wakeBreaker.trippedAt,
    };
  }
  if (bot.mail?.tripped === true) {
    return {
      reason: resolve(msg("Delegated tasks paused after error")),
      updatedAt: null,
    };
  }
  const undelivered = bot.mail?.undeliveredReports ?? 0;
  if (undelivered > 0) {
    const base = resolve(
      msg`${plural(
        { count: undelivered },
        {
          one: part`${{ count: undelivered }} undelivered task report`,
          other: part`${{ count: undelivered }} undelivered task reports`,
        },
      )}`,
    );
    const detail = bot.mail?.lastUndeliveredReason?.trim();
    return {
      reason: detail ? `${base}: ${detail}` : base,
      updatedAt: null,
    };
  }
  return null;
}

type PresenceRun = Pick<BotRun, "botId" | "threadId" | "startedAt" | "outcome"> &
  Partial<Pick<BotRun, "id" | "endedAt" | "threadState" | "startReceivedAt" | "finishReceivedAt">>;

function isPendingRunActionable(
  pendingRun: NonNullable<BotPinnedPresence["pendingRun"]>,
  botShells: ReadonlyArray<BotPresenceThreadShell>,
  acknowledgedPendingRunIds?: ReadonlySet<string>,
): boolean {
  if (acknowledgedPendingRunIds?.has(pendingRun.id)) return false;
  const failedAtMs = parseTimestampMs(pendingRun.endedAt ?? pendingRun.startedAt);
  if (failedAtMs <= 0) return true;
  for (const shell of botShells) {
    if (parseTimestampMs(shell.lastVisitedAt) >= failedAtMs) return false;
    if (parseTimestampMs(shell.latestUserMessageAt) > failedAtMs) return false;
    if (
      shell.latestRun?.status === "completed" &&
      parseTimestampMs(shell.latestRun.completedAt ?? shell.latestRun.startedAt) > failedAtMs
    ) {
      return false;
    }
    const lastResultMs = shell.source?.lastResultAt?.epochMilliseconds;
    if (lastResultMs !== undefined && lastResultMs > failedAtMs) return false;
  }
  return true;
}

export function projectBotPresence(input: {
  readonly bots: ReadonlyArray<Bot>;
  readonly shells: ReadonlyArray<BotPresenceThreadShell>;
  readonly runningRuns?: ReadonlyArray<PresenceRun>;
  readonly acknowledgedPendingRunIds?: ReadonlySet<string>;
  readonly options?: ProjectBotPresenceOptions;
  readonly resolveMessage?: M;
}): BotPresenceProjection {
  const resolve = input.resolveMessage ?? mSource;
  const runningCap = input.options?.runningCap ?? DEFAULT_PRESENCE_CAP;
  const idleCap = input.options?.idleCap ?? DEFAULT_PRESENCE_CAP;
  const todoCap = input.options?.todoCap ?? DEFAULT_PRESENCE_CAP;

  const shellsByProject = new Map<string, Array<BotPresenceThreadShell>>();
  const shellsById = new Map<ThreadId, BotPresenceThreadShell>();
  for (const shell of input.shells) {
    if (shell.deletedAt !== null || shell.archivedAt !== null) continue;
    if (isEmptyBotConversationThread(shell) || isEmptyBotGroupThread(shell)) continue;
    shellsById.set(shell.id, shell);
    const list = shellsByProject.get(shell.projectId);
    if (list) list.push(shell);
    else shellsByProject.set(shell.projectId, [shell]);
  }

  const activeRunByBotId = new Map<BotId, PresenceRun>();
  const activeRunsByBotId = new Map<BotId, Array<PresenceRun>>();
  const pendingByBot = new Map<BotId, NonNullable<BotPinnedPresence["pendingRun"]>>();
  for (const run of input.runningRuns ?? []) {
    if (
      run.id &&
      run.threadId === null &&
      (run.outcome.status === "errored" ||
        run.outcome.status === "silent_failure" ||
        run.outcome.status === "timed_out")
    ) {
      pendingByBot.set(run.botId, {
        id: run.id,
        startedAt: run.startedAt,
        ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
        outcome: run.outcome,
      });
    }
    if (run.outcome.status !== "running") continue;
    const list = activeRunsByBotId.get(run.botId);
    if (list) list.push(run);
    else activeRunsByBotId.set(run.botId, [run]);
    const prev = activeRunByBotId.get(run.botId);
    if (!prev || parseTimestampMs(run.startedAt) > parseTimestampMs(prev.startedAt)) {
      activeRunByBotId.set(run.botId, run);
    }
  }

  const pinned: Array<BotPinnedPresence> = [];
  const running: Array<BotRunningPresence> = [];
  const todos: Array<BotTodoPresence> = [];
  const idle: Array<BotIdlePresence> = [];
  const byBotId = new Map<BotId, BotPresenceEntry>();

  for (const bot of input.bots) {
    if (bot.status !== "enabled") continue;
    const candidateMap = new Map<ThreadId, BotPresenceThreadShell>();
    for (const shell of shellsByProject.get(bot.homeProjectId) ?? []) {
      candidateMap.set(shell.id, shell);
    }
    if (bot.conversationThreadId !== null) {
      const direct = shellsById.get(bot.conversationThreadId);
      if (direct) candidateMap.set(direct.id, direct);
    }
    const botShells = [...candidateMap.values()];

    const waitingShells: Array<BotPresenceThreadShell> = [];
    const runningShells: Array<BotPresenceThreadShell> = [];
    const errorShells: Array<BotPresenceThreadShell> = [];
    const unseenShells: Array<BotPresenceThreadShell> = [];

    for (const shell of botShells) {
      if (resolveThreadRequest(shell) !== null) {
        waitingShells.push(shell);
        continue;
      }
      const status = resolveThreadListRowStatus(shell);
      if (status === "working" || status === "preparing") {
        runningShells.push(shell);
        continue;
      }
      if (status === "failed" || status === "limited") {
        errorShells.push(shell);
        continue;
      }
      if (hasUnseenCompletion(shell)) {
        unseenShells.push(shell);
      }
    }

    const activeRun = activeRunByBotId.get(bot.id);
    const activeRuns = activeRunsByBotId.get(bot.id) ?? [];
    const assignedRunningSessions = collectAssignedRunningSessions(bot, shellsById);
    const runningCount = assignedRunningSessions.length;
    const executingShells = runningShells.filter(
      (shell) => shell.runtime?.status === "running" || (!shell.runtime && shell.remoteWorking),
    );
    const toolShell = executingShells.find((shell) => shell.activityPhase === "tool");
    const hasExecutingRun =
      runningCount > 0 ||
      toolShell !== undefined ||
      executingShells.some(
        (shell) => shell.id === bot.conversationThreadId || isBotConversationThread(shell.id),
      ) ||
      activeRuns.some((run) => {
        if (
          !run.threadId ||
          run.finishReceivedAt != null ||
          (run.threadState && run.threadState !== "opened")
        ) {
          return false;
        }
        const shell = shellsById.get(run.threadId);
        // A run row can precede execution. Only trust a start receipt until its shell arrives.
        return shell
          ? shell.runtime?.status === "running" &&
              !shell.blockedOnThreadWait &&
              resolveThreadRequest(shell) === null
          : run.startReceivedAt != null;
      });
    const botHealthError = resolveBotHealthError(bot, resolve);
    const isPinned = bot.pinnedAt != null;
    let entry: BotPresenceEntry;

    if (waitingShells.length > 0) {
      const target = newestShell(waitingShells)!;
      entry = {
        bucket: "todo",
        bot,
        hasExecutingRun,
        todoKind: "waiting",
        activityLabel: target.title.trim() || null,
        threadId: target.id,
        updatedAt: target.updatedAt,
      };
      if (!isPinned) todos.push(entry);
    } else if (runningShells.length > 0 || activeRun !== undefined) {
      const primary = toolShell ?? newestShell(runningShells);
      const activityPhase: ActivityPhase = toolShell ? "tool" : "thinking";
      const activityLabel =
        primary?.activityLabel?.trim() ||
        runningShells.find((shell) => shell.activityLabel?.trim())?.activityLabel?.trim() ||
        null;
      entry = {
        bucket: "running",
        bot,
        hasExecutingRun,
        activityPhase,
        activityLabel,
        threadId: primary?.id ?? activeRun?.threadId ?? bot.conversationThreadId,
        updatedAt: primary?.updatedAt ?? activeRun?.startedAt ?? null,
      };
      if (!isPinned) running.push(entry);
    } else if (errorShells.length > 0) {
      const target = newestShell(errorShells)!;
      entry = {
        bucket: "todo",
        bot,
        hasExecutingRun,
        todoKind: "error",
        activityLabel: target.runtime?.lastError?.trim() || target.title.trim() || null,
        threadId: target.id,
        updatedAt: target.updatedAt,
      };
      if (!isPinned) todos.push(entry);
    } else if (botHealthError !== null) {
      const latest = newestShell(botShells);
      entry = {
        bucket: "todo",
        bot,
        hasExecutingRun,
        todoKind: "error",
        activityLabel: botHealthError.reason,
        threadId: resolveBotActiveThreadId(bot, botShells),
        updatedAt: botHealthError.updatedAt ?? latest?.updatedAt ?? null,
      };
      if (!isPinned) todos.push(entry);
    } else if (unseenShells.length > 0) {
      const target = newestShell(unseenShells)!;
      entry = {
        bucket: "todo",
        bot,
        hasExecutingRun,
        todoKind: "unseen",
        activityLabel: target.title.trim() || null,
        threadId: target.id,
        updatedAt: target.updatedAt,
      };
      if (!isPinned) todos.push(entry);
    } else {
      const latest = newestShell(botShells);
      entry = {
        bucket: "idle",
        bot,
        hasExecutingRun,
        threadId: bot.conversationThreadId,
        updatedAt: latest?.updatedAt ?? null,
      };
      if (!isPinned) idle.push(entry);
    }

    if (isPinned) {
      const candidatePendingRun = pendingByBot.get(bot.id);
      const pendingRun =
        candidatePendingRun &&
        isPendingRunActionable(candidatePendingRun, botShells, input.acknowledgedPendingRunIds)
          ? candidatePendingRun
          : undefined;
      pinned.push({
        entry,
        runningCount,
        assignedRunningSessions,
        ...(pendingRun ? { pendingRun } : {}),
        ...(botHealthError ? { healthError: botHealthError.reason } : {}),
      });
    }
    byBotId.set(bot.id, entry);
  }

  pinned.sort(
    (left, right) =>
      parseTimestampMs(left.entry.bot.pinnedAt) - parseTimestampMs(right.entry.bot.pinnedAt) ||
      left.entry.bot.id.localeCompare(right.entry.bot.id),
  );
  running.sort(
    (left, right) =>
      parseTimestampMs(right.updatedAt) - parseTimestampMs(left.updatedAt) ||
      left.bot.id.localeCompare(right.bot.id),
  );
  todos.sort(
    (left, right) =>
      TODO_KIND_PRIORITY[left.todoKind] - TODO_KIND_PRIORITY[right.todoKind] ||
      parseTimestampMs(right.updatedAt) - parseTimestampMs(left.updatedAt) ||
      left.bot.id.localeCompare(right.bot.id),
  );

  return {
    pinned,
    running: makeSlice(running, runningCap),
    idle: makeSlice(idle, idleCap),
    todos: makeSlice(todos, todoCap),
    byBotId,
  };
}

export function createBotEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:bots",
    tag: WS_METHODS.botsSubscribe,
  });
  const templates = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:templates",
    tag: WS_METHODS.botTemplatesList,
  });
  const template = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:template",
    tag: WS_METHODS.botTemplatesGet,
  });
  const create = createEnvironmentRpcCommand(runtime, {
    label: "bots:create",
    tag: WS_METHODS.botsCreate,
  });
  const update = createEnvironmentRpcCommand(runtime, {
    label: "bots:update",
    tag: WS_METHODS.botsUpdate,
  });
  const setEnabled = createEnvironmentRpcCommand(runtime, {
    label: "bots:set-enabled",
    tag: WS_METHODS.botsSetEnabled,
  });
  const setScheduleEnabled = createEnvironmentRpcCommand(runtime, {
    label: "bots:schedule:set-enabled",
    tag: WS_METHODS.botSchedulesSetEnabled,
  });
  const remove = createEnvironmentRpcCommand(runtime, {
    label: "bots:remove",
    tag: WS_METHODS.botsRemove,
  });
  const resetWakeBreaker = createEnvironmentRpcCommand(runtime, {
    label: "bots:reset-wake-breaker",
    tag: WS_METHODS.botsResetWakeBreaker,
  });
  const openConversation = createEnvironmentRpcCommand(runtime, {
    label: "bots:open-conversation",
    tag: WS_METHODS.botsOpenConversation,
  });
  const resetConversation = createEnvironmentRpcCommand(runtime, {
    label: "bots:reset-conversation",
    tag: WS_METHODS.botsResetConversation,
  });
  const clearConversation = createEnvironmentRpcCommand(runtime, {
    label: "bots:clear-conversation",
    tag: WS_METHODS.botsClearConversation,
  });
  const listThreads = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:threads",
    tag: WS_METHODS.botsListThreads,
  });
  const importTemplate = createEnvironmentRpcCommand(runtime, {
    label: "bots:import-template",
    tag: WS_METHODS.botTemplatesImport,
    onSuccess: ({ environmentId }, registry, result) =>
      Effect.sync(() => {
        registry.refresh(templates({ environmentId, input: {} }));
        registry.refresh(template({ environmentId, input: { templateId: result.id } }));
      }),
  });
  const runs = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:bots:runs",
    tag: WS_METHODS.botRunsSubscribe,
  });
  const runningRuns = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:bots:running-runs",
    tag: WS_METHODS.botRunsSubscribeRunning,
  });
  const runNow = createEnvironmentRpcCommand(runtime, {
    label: "bots:run-now",
    tag: WS_METHODS.botRunsTrigger,
  });
  const activityRevision = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:bots:activity-revision",
    tag: WS_METHODS.botActivitySubscribe,
  });
  const activityList = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:activity",
    tag: WS_METHODS.botActivityList,
    refreshTrigger: ({ environmentId }) => activityRevision({ environmentId, input: {} }),
  });
  const activityGet = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:activity-detail",
    tag: WS_METHODS.botActivityGet,
    refreshTrigger: ({ environmentId }) => activityRevision({ environmentId, input: {} }),
  });
  const activityUndo = createEnvironmentRpcCommand(runtime, {
    label: "bots:activity-undo",
    tag: WS_METHODS.botActivityUndo,
  });
  const memory = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:memory",
    tag: WS_METHODS.botMemoryList,
  });
  const setMemoryLocked = createEnvironmentRpcCommand(runtime, {
    label: "bots:set-memory-locked",
    tag: WS_METHODS.botMemorySetLocked,
    onSuccess: ({ environmentId, input }, registry) =>
      Effect.sync(() => registry.refresh(memory({ environmentId, input: { botId: input.botId } }))),
  });
  const userProfile = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:user-profile",
    tag: WS_METHODS.botUserProfileGet,
  });
  const setUserProfile = createEnvironmentRpcCommand(runtime, {
    label: "bots:set-user-profile",
    tag: WS_METHODS.botUserProfileSet,
    onSuccess: ({ environmentId }, registry) =>
      Effect.sync(() => registry.refresh(userProfile({ environmentId, input: {} }))),
  });
  const delegatedTaskChain = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:delegated-task-chain",
    tag: WS_METHODS.delegatedTasksChain,
  });
  const delegatedTasks = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:delegated-tasks",
    tag: WS_METHODS.delegatedTasksList,
  });
  const wakeQueueStatus = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:wake-queue-status",
    tag: WS_METHODS.botWakeQueueStatus,
  });
  const structuredMemories = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:structured-memories",
    tag: WS_METHODS.botStructuredMemoryList,
  });
  const searchStructuredMemories = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:structured-memories:search",
    tag: WS_METHODS.botStructuredMemorySearch,
  });
  const confirmStructuredMemory = createEnvironmentRpcCommand(runtime, {
    label: "bots:structured-memory:confirm",
    tag: WS_METHODS.botStructuredMemoryConfirm,
  });
  const supersedeStructuredMemory = createEnvironmentRpcCommand(runtime, {
    label: "bots:structured-memory:supersede",
    tag: WS_METHODS.botStructuredMemorySupersede,
  });
  const revokeStructuredMemory = createEnvironmentRpcCommand(runtime, {
    label: "bots:structured-memory:revoke",
    tag: WS_METHODS.botStructuredMemoryRevoke,
  });
  return {
    handTo: createEnvironmentRpcCommand(runtime, {
      label: "bots:hand-to",
      tag: WS_METHODS.botsHandTo,
    }),
    threadAttribution: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:bots:thread-attribution",
      tag: WS_METHODS.botThreadAttribution,
    }),
    list,
    templates,
    template,
    create,
    update,
    setEnabled,
    setScheduleEnabled,
    remove,
    importTemplate,
    resetWakeBreaker,
    openConversation,
    resetConversation,
    clearConversation,
    listThreads,
    runs,
    run: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:bots:run",
      tag: WS_METHODS.botRunsGet,
      refreshTrigger: ({ environmentId }) => runningRuns({ environmentId, input: {} }),
    }),
    runningRuns,
    runNow,
    activityList,
    activityGet,
    activityUndo,
    memory,
    setMemoryLocked,
    structuredMemories,
    searchStructuredMemories,
    confirmStructuredMemory,
    supersedeStructuredMemory,
    revokeStructuredMemory,
    wakeQueueStatus,
    userProfile,
    setUserProfile,
    delegatedTaskChain,
    delegatedTasks,
    inbox: createInboxEnvironmentAtoms(runtime),
    groups: createBotGroupsEnvironmentAtoms(runtime),
    mentions: createBotMentionsEnvironmentAtoms(runtime),
    todos: createBotTodosEnvironmentAtoms(runtime),
    board: createBotBoardEnvironmentAtoms(runtime),
  };
}

const INITIAL_BOT_GROUP_ROOM_STATE = Symbol("bot-group-room-initial");

export function reduceBotGroupRoomStream<E, R>(
  events: Stream.Stream<BotGroupRoomStreamEvent, E, R>,
): Stream.Stream<BotGroupSnapshot | null, E, R> {
  return events.pipe(
    Stream.scan(
      (): BotGroupSnapshot | null | typeof INITIAL_BOT_GROUP_ROOM_STATE =>
        INITIAL_BOT_GROUP_ROOM_STATE,
      (state, event) =>
        applyBotGroupRoomStreamEvent(state === INITIAL_BOT_GROUP_ROOM_STATE ? null : state, event),
    ),
    Stream.filter(
      (state): state is BotGroupSnapshot | null => state !== INITIAL_BOT_GROUP_ROOM_STATE,
    ),
  );
}

function createBotTodosEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const subscribe = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:bot-todos:list",
    tag: WS_METHODS.botTodosSubscribe,
  });
  const history = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bot-todos:history",
    tag: WS_METHODS.botTodosHistory,
    refreshTrigger: ({ environmentId, input }) =>
      subscribe({ environmentId, input: { botId: input.botId } }),
  });
  const upsert = createEnvironmentRpcCommand(runtime, {
    label: "bot-todos:upsert",
    tag: WS_METHODS.botTodosUpsert,
  });
  const toggle = createEnvironmentRpcCommand(runtime, {
    label: "bot-todos:toggle",
    tag: WS_METHODS.botTodosToggle,
  });
  const dismiss = createEnvironmentRpcCommand(runtime, {
    label: "bot-todos:dismiss",
    tag: WS_METHODS.botTodosDismiss,
  });
  return { subscribe, history, upsert, toggle, dismiss };
}

function createBotMentionsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    mentionsForThread: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:bot-mentions:thread",
      tag: WS_METHODS.botMentionsSubscribeThread,
    }),
    summon: createEnvironmentRpcCommand(runtime, {
      label: "bot-mentions:summon",
      tag: WS_METHODS.botMentionsSummon,
    }),
    retry: createEnvironmentRpcCommand(runtime, {
      label: "bot-mentions:retry",
      tag: WS_METHODS.botMentionsRetry,
    }),
  };
}

function createBotGroupsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:bot-groups:list",
    tag: WS_METHODS.botGroupsSubscribe,
  });
  const room = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:bot-groups:room",
    tag: WS_METHODS.botGroupsSubscribeRoom,
    transform: reduceBotGroupRoomStream,
  });
  const create = createEnvironmentRpcCommand(runtime, {
    label: "bot-groups:create",
    tag: WS_METHODS.botGroupsCreate,
  });
  const update = createEnvironmentRpcCommand(runtime, {
    label: "bot-groups:update",
    tag: WS_METHODS.botGroupsUpdate,
  });
  const archive = createEnvironmentRpcCommand(runtime, {
    label: "bot-groups:archive",
    tag: WS_METHODS.botGroupsArchive,
  });
  const unarchive = createEnvironmentRpcCommand(runtime, {
    label: "bot-groups:unarchive",
    tag: WS_METHODS.botGroupsUnarchive,
  });
  const sendMessage = createEnvironmentRpcCommand(runtime, {
    label: "bot-groups:send-message",
    tag: WS_METHODS.botGroupsSendMessage,
  });
  const cancelQueue = createEnvironmentRpcCommand(runtime, {
    label: "bot-groups:cancel-queue",
    tag: WS_METHODS.botGroupsCancelQueue,
  });
  const clearContext = createEnvironmentRpcCommand(runtime, {
    label: "bot-groups:clear-context",
    tag: WS_METHODS.botGroupsClearContext,
  });
  const revokeLegacyRelay = createEnvironmentRpcCommand(runtime, {
    label: "bot-groups:revoke-legacy-relay",
    tag: WS_METHODS.botGroupsRevokeLegacyRelay,
  });
  return {
    list,
    room,
    create,
    update,
    archive,
    unarchive,
    sendMessage,
    cancelQueue,
    clearContext,
    revokeLegacyRelay,
  };
}

function createBotBoardEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const subscribe = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:bot-board:subscribe",
    tag: WS_METHODS.botBoardSubscribe,
  });
  const snapshot = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bot-board:snapshot",
    tag: WS_METHODS.botBoardSnapshot,
  });
  const create = createEnvironmentRpcCommand(runtime, {
    label: "bot-board:create",
    tag: WS_METHODS.botBoardCreate,
  });
  const update = createEnvironmentRpcCommand(runtime, {
    label: "bot-board:update",
    tag: WS_METHODS.botBoardUpdate,
  });
  const move = createEnvironmentRpcCommand(runtime, {
    label: "bot-board:move",
    tag: WS_METHODS.botBoardMove,
  });
  const approve = createEnvironmentRpcCommand(runtime, {
    label: "bot-board:approve",
    tag: WS_METHODS.botBoardApprove,
  });
  const dismiss = createEnvironmentRpcCommand(runtime, {
    label: "bot-board:dismiss",
    tag: WS_METHODS.botBoardDismiss,
  });
  const archive = createEnvironmentRpcCommand(runtime, {
    label: "bot-board:archive",
    tag: WS_METHODS.botBoardArchive,
  });
  const restore = createEnvironmentRpcCommand(runtime, {
    label: "bot-board:restore",
    tag: WS_METHODS.botBoardRestore,
  });
  return {
    subscribe,
    snapshot,
    create,
    update,
    move,
    approve,
    dismiss,
    archive,
    restore,
  };
}

function createInboxEnvironmentAtoms<R, E>(runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>) {
  const pendingCount = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:inbox:pending-count",
    tag: WS_METHODS.botInboxPendingCount,
  });
  const forThread = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:inbox:thread",
    tag: WS_METHODS.botInboxSubscribeThread,
  });
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:inbox:list",
    tag: WS_METHODS.botInboxList,
    refreshTrigger: ({ environmentId }) => pendingCount({ environmentId, input: {} }),
  });
  const source = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:inbox:source",
    tag: WS_METHODS.botInboxSourceOf,
  });
  const decide = createEnvironmentRpcCommand(runtime, {
    label: "inbox:decide",
    tag: WS_METHODS.botInboxDecide,
  });
  return { list, forThread, source, decide, pendingCount };
}

export function projectStructuredMemory(records: readonly StructuredMemoryRecord[]) {
  const active = new Map<string, StructuredMemoryRecord>();
  const revoked = new Set<string>();
  for (const record of records) {
    if (record.status === "confirmed") active.set(record.key, record);
    if (record.status === "revoked") revoked.add(record.key);
  }
  for (const key of active.keys()) revoked.delete(key);
  const groups = StructuredMemoryKind.literals
    .map((kind) => ({
      kind,
      entries: [...active.values()]
        .filter((item) => item.kind === kind)
        .sort((a, b) => a.key.localeCompare(b.key)),
    }))
    .filter((group) => group.entries.length > 0);
  return { active, groups, retractedKeys: [...revoked].sort() };
}
