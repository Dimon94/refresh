import { DEFAULT_BOT_AUTONOMY_MODE } from "@t3tools/contracts/bots";
import { graphemePrefix } from "@t3tools/shared/graphemes";

import {
  DEFAULT_BACKGROUND_RUN_STALLED_MS,
  DEFAULT_DELEGATED_TASK_STALLED_MS,
  DEFAULT_DELTA_BUDGET_CHARS,
  DEFAULT_SNAPSHOT_BUDGET_CHARS,
  DEFAULT_SUBAGENT_STALLED_MS,
  DEFAULT_WORK_SESSION_STALLED_MS,
  MAX_RECENT_EVENTS,
  type BotAwarenessBackgroundRun,
  type BotAwarenessBoardItem,
  type BotAwarenessCountDelta,
  type BotAwarenessDelegatedTask,
  type BotAwarenessDelta,
  type BotAwarenessDeltaItem,
  type BotAwarenessRecentEvent,
  type BotAwarenessSubagent,
  type BotAwarenessWorkSession,
  type BotLiveAwarenessSnapshot,
  type StallCheckInput,
  type StallCheckResult,
} from "./types.ts";

const ACTIVE_WORK_SESSION_STATUSES = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

const MAX_INLINE_FIELD_CHARS = 120;

export function compactAwarenessText(value: string, maxChars = MAX_INLINE_FIELD_CHARS): string {
  const normalized = value.replaceAll(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  if (maxChars <= 1) return graphemePrefix(normalized, maxChars);
  return `${graphemePrefix(normalized, maxChars - 1)}…`;
}

function formatDuration(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  if (clamped < 60) return `${clamped}s`;
  const minutes = Math.floor(clamped / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes === 0 ? `${hours}h` : `${hours}h${remMinutes}m`;
}

export function detectStalled(input: StallCheckInput): StallCheckResult {
  const refMs = input.kind === "work_session" ? input.updatedAtMs : input.lastActivityAtMs;
  const elapsedMs = Math.max(0, input.nowMs - refMs);
  const idleSec = Math.floor(elapsedMs / 1000);

  if (input.kind === "work_session") {
    if (input.pendingRequestKind !== null) {
      return {
        stalled: true,
        reason: `waiting_input:${input.pendingRequestKind}`,
        idleSec,
      };
    }
    const isWorking = input.activeRunId !== null || ACTIVE_WORK_SESSION_STATUSES.has(input.status);
    const thresholdMs = input.thresholdMs ?? DEFAULT_WORK_SESSION_STALLED_MS;
    if (isWorking && elapsedMs >= thresholdMs) {
      return {
        stalled: true,
        reason: "no_progress",
        idleSec,
      };
    }
    return { stalled: false, reason: null, idleSec };
  }

  if (input.kind === "delegated_task") {
    if (input.pendingRequestKind != null) {
      return {
        stalled: true,
        reason: `waiting_input:${input.pendingRequestKind}`,
        idleSec,
      };
    }
    const isActive = input.state === "running" || input.state === "pending";
    const thresholdMs = input.thresholdMs ?? DEFAULT_DELEGATED_TASK_STALLED_MS;
    if (isActive && elapsedMs >= thresholdMs) {
      return {
        stalled: true,
        reason: "no_progress",
        idleSec,
      };
    }
    return { stalled: false, reason: null, idleSec };
  }

  const thresholdMs =
    input.thresholdMs ??
    (input.kind === "background_run"
      ? DEFAULT_BACKGROUND_RUN_STALLED_MS
      : DEFAULT_SUBAGENT_STALLED_MS);
  if (input.active && elapsedMs >= thresholdMs) {
    return {
      stalled: true,
      reason: "no_progress",
      idleSec,
    };
  }
  return { stalled: false, reason: null, idleSec };
}

function delegatedTaskSignature(task: BotAwarenessDelegatedTask): string {
  return JSON.stringify([
    task.state,
    task.stalled,
    task.stalledReason,
    task.executorThreadId,
    task.peerBotName,
  ]);
}

function workSessionSignature(session: BotAwarenessWorkSession): string {
  return JSON.stringify([
    session.status,
    session.activeRunId,
    session.activityPhase,
    session.activityLabel,
    session.pendingRequestKind,
    session.stalled,
    session.stalledReason,
    session.contextHigh === true,
    session.lastError,
  ]);
}

function backgroundRunSignature(run: BotAwarenessBackgroundRun): string {
  return JSON.stringify([run.threadId, run.stalled, run.stalledReason]);
}

function subagentSignature(subagent: BotAwarenessSubagent): string {
  return JSON.stringify([
    subagent.status,
    subagent.progress,
    subagent.childThreadId,
    subagent.stalled,
    subagent.stalledReason,
  ]);
}

function boardItemSignature(item: BotAwarenessBoardItem): string {
  return JSON.stringify([
    item.lane,
    item.priority,
    item.blockerKind,
    item.blockerSummary,
    item.progressDone,
    item.progressTotal,
    item.activeStage ?? null,
    item.activityLabel,
    item.linkedThreadId,
    item.stalled,
    item.contextHigh === true,
  ]);
}

function describeBoardItemState(item: BotAwarenessBoardItem): string {
  const parts: Array<string> = [item.lane];
  if (item.blockerKind) parts.push(`blocker:${item.blockerKind}`);
  if (item.blockerSummary) parts.push(compactAwarenessText(item.blockerSummary, 60));
  if (item.progressTotal > 0) parts.push(`${item.progressDone}/${item.progressTotal}`);
  if (item.activeStage) parts.push(`stage:${compactAwarenessText(item.activeStage, 40)}`);
  if (item.activityLabel) parts.push(compactAwarenessText(item.activityLabel, 50));
  if (item.contextHigh === true) {
    parts.push(
      item.contextUsagePct != null ? `context_high:${item.contextUsagePct}%` : "context_high",
    );
  }
  if (item.stalled && !item.blockerKind) parts.push("stalled");
  return parts.join(" | ");
}

function describeDelegatedTaskState(task: BotAwarenessDelegatedTask): string {
  const parts: Array<string> = [task.state];
  if (task.stalled) {
    parts.push(
      task.stalledReason
        ? `stalled(${task.stalledReason})`
        : `stalled(${formatDuration(task.elapsedSec)})`,
    );
  }
  return parts.join(" ");
}

function briefWorkSessionPrev(session: BotAwarenessWorkSession): string {
  if (session.pendingRequestKind !== null) {
    return `${session.status}(waiting:${session.pendingRequestKind})`;
  }
  if (session.stalled) {
    return `${session.status}(stalled:${session.stalledReason ?? "no_progress"})`;
  }
  return session.status;
}

function briefDelegatedTaskPrev(task: BotAwarenessDelegatedTask): string {
  return task.stalled
    ? `${task.state}(stalled:${task.stalledReason ?? "no_progress"})`
    : task.state;
}

function briefSubagentPrev(subagent: BotAwarenessSubagent): string {
  return subagent.stalled
    ? `${subagent.status}(stalled:${subagent.stalledReason ?? "no_progress"})`
    : subagent.status;
}

function describeWorkSessionState(session: BotAwarenessWorkSession): string {
  const parts = [session.status];
  if (session.pendingRequestKind !== null) {
    parts.push(`pending_request:${session.pendingRequestKind}`);
  }
  if (session.stalled) {
    parts.push(
      session.stalledReason
        ? `stalled(${session.stalledReason}, idle ${formatDuration(session.idleSec)})`
        : `stalled(idle ${formatDuration(session.idleSec)})`,
    );
  }
  if (session.contextHigh === true) {
    parts.push(
      session.contextUsagePct != null
        ? `context_high(${session.contextUsagePct}%)`
        : "context_high",
    );
  }
  if (session.lastError !== null) {
    parts.push(`error:${compactAwarenessText(session.lastError, 80)}`);
  }
  if (session.activityPhase !== null) {
    parts.push(
      session.activityLabel
        ? `${session.activityPhase}:${compactAwarenessText(session.activityLabel, 50)}`
        : session.activityPhase,
    );
  }
  return parts.join(" | ");
}

function describeBackgroundRunState(run: BotAwarenessBackgroundRun): string {
  const parts = [`trigger=${run.triggerKind}`];
  if (run.stalled) {
    parts.push(
      run.stalledReason
        ? `stalled(${run.stalledReason})`
        : `stalled(${formatDuration(run.elapsedSec)})`,
    );
  }
  return parts.join(" ");
}

function describeSubagentState(subagent: BotAwarenessSubagent): string {
  const parts = [subagent.status];
  if (subagent.progress !== null) {
    parts.push(compactAwarenessText(subagent.progress, 80));
  }
  if (subagent.stalled) {
    parts.push(
      subagent.stalledReason
        ? `stalled(${subagent.stalledReason}, idle ${formatDuration(subagent.idleSec)})`
        : `stalled(idle ${formatDuration(subagent.idleSec)})`,
    );
  }
  return parts.join(" | ");
}

function resolveDetailWithEvent(
  event: BotAwarenessRecentEvent | undefined,
  fallbackDetail: string,
): { readonly detail: string; readonly threadId: string | null } {
  if (event === undefined) {
    return { detail: fallbackDetail, threadId: null };
  }
  const summary = compactAwarenessText(event.summary, 100);
  return {
    detail: summary.length > 0 ? `${event.status}: ${summary}` : event.status,
    threadId: event.threadId,
  };
}

export function computeAwarenessDelta(
  prevSnapshot: BotLiveAwarenessSnapshot,
  nextSnapshot: BotLiveAwarenessSnapshot,
  recentEvents: ReadonlyArray<BotAwarenessRecentEvent>,
): BotAwarenessDelta {
  const added: Array<BotAwarenessDeltaItem> = [];
  const changed: Array<BotAwarenessDeltaItem> = [];
  const resolved: Array<BotAwarenessDeltaItem> = [];

  const prevEventIds = new Set(prevSnapshot.recentEvents.map((event) => event.eventId));
  const seenNewEventIds = new Set<string>();
  const newRecentEvents: Array<BotAwarenessRecentEvent> = [];
  for (const event of recentEvents) {
    if (prevEventIds.has(event.eventId) || seenNewEventIds.has(event.eventId)) continue;
    seenNewEventIds.add(event.eventId);
    newRecentEvents.push(event);
  }
  newRecentEvents.sort(
    (a, b) => b.occurredAt.localeCompare(a.occurredAt) || b.eventId.localeCompare(a.eventId),
  );
  const boundedRecentEvents = newRecentEvents.slice(0, MAX_RECENT_EVENTS);

  const eventByEntity = new Map<string, BotAwarenessRecentEvent>();
  for (const event of boundedRecentEvents) {
    const key = `${event.kind}:${event.entityId}`;
    if (!eventByEntity.has(key)) eventByEntity.set(key, event);
  }

  const prevTasks = new Map(prevSnapshot.activeDelegatedTasks.map((task) => [task.taskId, task]));
  const nextTasks = new Map(nextSnapshot.activeDelegatedTasks.map((task) => [task.taskId, task]));
  for (const task of nextSnapshot.activeDelegatedTasks) {
    const arrow = task.direction === "outgoing" ? "->" : "<-";
    const label = `${arrow} ${task.peerBotName} (${task.taskId})`;
    const prev = prevTasks.get(task.taskId);
    if (prev === undefined) {
      added.push({
        category: "delegated_task",
        id: task.taskId,
        label,
        detail: describeDelegatedTaskState(task),
        threadId: task.executorThreadId,
      });
    } else if (delegatedTaskSignature(prev) !== delegatedTaskSignature(task)) {
      changed.push({
        category: "delegated_task",
        id: task.taskId,
        label,
        detail: `${briefDelegatedTaskPrev(prev)} -> ${describeDelegatedTaskState(task)}`,
        threadId: task.executorThreadId,
      });
    }
  }
  for (const prev of prevSnapshot.activeDelegatedTasks) {
    if (nextTasks.has(prev.taskId)) continue;
    const arrow = prev.direction === "outgoing" ? "->" : "<-";
    const matched = eventByEntity.get(`delegated_task:${prev.taskId}`);
    const resolvedInfo = resolveDetailWithEvent(matched, "no longer active");
    resolved.push({
      category: "delegated_task",
      id: prev.taskId,
      label: `${arrow} ${prev.peerBotName} (${prev.taskId})`,
      detail: resolvedInfo.detail,
      threadId: resolvedInfo.threadId ?? prev.executorThreadId,
    });
  }

  const prevSessions = new Map(
    prevSnapshot.activeWorkSessions.map((session) => [session.threadId, session]),
  );
  const nextSessions = new Map(
    nextSnapshot.activeWorkSessions.map((session) => [session.threadId, session]),
  );
  for (const session of nextSnapshot.activeWorkSessions) {
    const label = compactAwarenessText(session.title || session.threadId, 60);
    const prev = prevSessions.get(session.threadId);
    if (prev === undefined) {
      added.push({
        category: "work_session",
        id: session.threadId,
        label,
        detail: describeWorkSessionState(session),
        threadId: session.threadId,
      });
    } else if (workSessionSignature(prev) !== workSessionSignature(session)) {
      changed.push({
        category: "work_session",
        id: session.threadId,
        label,
        detail: `${briefWorkSessionPrev(prev)} -> ${describeWorkSessionState(session)}`,
        threadId: session.threadId,
      });
    }
  }
  for (const prev of prevSnapshot.activeWorkSessions) {
    if (nextSessions.has(prev.threadId)) continue;
    const matched = eventByEntity.get(`work_session:${prev.threadId}`);
    const resolvedInfo = resolveDetailWithEvent(matched, "finished");
    resolved.push({
      category: "work_session",
      id: prev.threadId,
      label: compactAwarenessText(prev.title || prev.threadId, 60),
      detail: resolvedInfo.detail,
      threadId: prev.threadId,
    });
  }

  const prevRuns = new Map(prevSnapshot.activeBackgroundRuns.map((run) => [run.runId, run]));
  const nextRuns = new Map(nextSnapshot.activeBackgroundRuns.map((run) => [run.runId, run]));
  for (const run of nextSnapshot.activeBackgroundRuns) {
    const prev = prevRuns.get(run.runId);
    if (prev === undefined) {
      added.push({
        category: "background_run",
        id: run.runId,
        label: run.runId,
        detail: describeBackgroundRunState(run),
        threadId: run.threadId,
      });
    } else if (backgroundRunSignature(prev) !== backgroundRunSignature(run)) {
      changed.push({
        category: "background_run",
        id: run.runId,
        label: run.runId,
        detail: `${describeBackgroundRunState(prev)} -> ${describeBackgroundRunState(run)}`,
        threadId: run.threadId,
      });
    }
  }
  for (const prev of prevSnapshot.activeBackgroundRuns) {
    if (nextRuns.has(prev.runId)) continue;
    const matched = eventByEntity.get(`background_run:${prev.runId}`);
    const resolvedInfo = resolveDetailWithEvent(matched, "ended");
    resolved.push({
      category: "background_run",
      id: prev.runId,
      label: prev.runId,
      detail: resolvedInfo.detail,
      threadId: resolvedInfo.threadId ?? prev.threadId,
    });
  }

  const prevSubagents = new Map(
    prevSnapshot.activeSubagents.map((subagent) => [subagent.subagentId, subagent]),
  );
  const nextSubagents = new Map(
    nextSnapshot.activeSubagents.map((subagent) => [subagent.subagentId, subagent]),
  );
  for (const subagent of nextSnapshot.activeSubagents) {
    const label = compactAwarenessText(subagent.title || subagent.subagentId, 60);
    const prev = prevSubagents.get(subagent.subagentId);
    if (prev === undefined) {
      added.push({
        category: "subagent",
        id: subagent.subagentId,
        label,
        detail: describeSubagentState(subagent),
        threadId: subagent.childThreadId,
      });
    } else if (subagentSignature(prev) !== subagentSignature(subagent)) {
      changed.push({
        category: "subagent",
        id: subagent.subagentId,
        label,
        detail: `${briefSubagentPrev(prev)} -> ${describeSubagentState(subagent)}`,
        threadId: subagent.childThreadId,
      });
    }
  }
  for (const prev of prevSnapshot.activeSubagents) {
    if (nextSubagents.has(prev.subagentId)) continue;
    resolved.push({
      category: "subagent",
      id: prev.subagentId,
      label: compactAwarenessText(prev.title || prev.subagentId, 60),
      detail: "settled",
      threadId: prev.childThreadId,
    });
  }

  const prevBoardActive = new Map<string, BotAwarenessBoardItem>();
  for (const item of [
    ...(prevSnapshot.board?.needsAction ?? []),
    ...(prevSnapshot.board?.inProgress ?? []),
    ...(prevSnapshot.board?.backlog ?? []),
  ]) {
    prevBoardActive.set(item.id, item);
  }
  const nextBoardActive = new Map<string, BotAwarenessBoardItem>();
  for (const item of [
    ...(nextSnapshot.board?.needsAction ?? []),
    ...(nextSnapshot.board?.inProgress ?? []),
    ...(nextSnapshot.board?.backlog ?? []),
  ]) {
    nextBoardActive.set(item.id, item);
  }
  const nextBoardDoneById = new Map(
    (nextSnapshot.board?.recentDone ?? []).map((item) => [item.id, item]),
  );

  for (const item of nextBoardActive.values()) {
    const label = `#${item.id} ${compactAwarenessText(item.title, 48)}`;
    const prev = prevBoardActive.get(item.id);
    if (prev === undefined) {
      added.push({
        category: "board_item",
        id: item.id,
        label,
        detail: describeBoardItemState(item),
        threadId: item.linkedThreadId,
      });
    } else if (boardItemSignature(prev) !== boardItemSignature(item)) {
      changed.push({
        category: "board_item",
        id: item.id,
        label,
        detail: `${prev.lane} -> ${describeBoardItemState(item)}`,
        threadId: item.linkedThreadId,
      });
    }
  }
  for (const prev of prevBoardActive.values()) {
    if (nextBoardActive.has(prev.id)) continue;
    const doneItem = nextBoardDoneById.get(prev.id);
    resolved.push({
      category: "board_item",
      id: prev.id,
      label: `#${prev.id} ${compactAwarenessText(prev.title, 48)}`,
      detail: doneItem ? "done" : "closed/archived",
      threadId: prev.linkedThreadId,
    });
  }

  const openCommitmentsChanged =
    prevSnapshot.counts.openCommitments !== nextSnapshot.counts.openCommitments;
  const pendingInboxChanged = prevSnapshot.counts.pendingInbox !== nextSnapshot.counts.pendingInbox;
  const prevOpenTodos = prevSnapshot.counts.openUserTodos ?? 0;
  const nextOpenTodos = nextSnapshot.counts.openUserTodos ?? 0;
  const openUserTodosChanged = prevOpenTodos !== nextOpenTodos;
  const prevAutonomy = prevSnapshot.autonomyMode ?? DEFAULT_BOT_AUTONOMY_MODE;
  const nextAutonomy = nextSnapshot.autonomyMode ?? DEFAULT_BOT_AUTONOMY_MODE;
  const autonomyModeChanged = prevAutonomy !== nextAutonomy;
  const prevBoardCounts = prevSnapshot.board?.counts;
  const nextBoardCounts = nextSnapshot.board?.counts;
  const boardNeedsChanged =
    (prevBoardCounts?.needsAction ?? 0) !== (nextBoardCounts?.needsAction ?? 0);
  const boardInProgressChanged =
    (prevBoardCounts?.inProgress ?? 0) !== (nextBoardCounts?.inProgress ?? 0);
  const boardBacklogChanged = (prevBoardCounts?.backlog ?? 0) !== (nextBoardCounts?.backlog ?? 0);
  const boardDoneChanged = (prevBoardCounts?.doneToday ?? 0) !== (nextBoardCounts?.doneToday ?? 0);

  const counts: BotAwarenessCountDelta | null =
    openCommitmentsChanged ||
    pendingInboxChanged ||
    openUserTodosChanged ||
    autonomyModeChanged ||
    boardNeedsChanged ||
    boardInProgressChanged ||
    boardBacklogChanged ||
    boardDoneChanged
      ? {
          ...(openCommitmentsChanged
            ? {
                openCommitments: {
                  prev: prevSnapshot.counts.openCommitments,
                  next: nextSnapshot.counts.openCommitments,
                },
              }
            : {}),
          ...(pendingInboxChanged
            ? {
                pendingInbox: {
                  prev: prevSnapshot.counts.pendingInbox,
                  next: nextSnapshot.counts.pendingInbox,
                },
              }
            : {}),
          ...(openUserTodosChanged
            ? {
                openUserTodos: {
                  prev: prevOpenTodos,
                  next: nextOpenTodos,
                },
              }
            : {}),
          ...(autonomyModeChanged
            ? {
                autonomyMode: {
                  prev: prevAutonomy,
                  next: nextAutonomy,
                },
              }
            : {}),
          ...(boardNeedsChanged
            ? {
                boardNeedsAction: {
                  prev: prevBoardCounts?.needsAction ?? 0,
                  next: nextBoardCounts?.needsAction ?? 0,
                },
              }
            : {}),
          ...(boardInProgressChanged
            ? {
                boardInProgress: {
                  prev: prevBoardCounts?.inProgress ?? 0,
                  next: nextBoardCounts?.inProgress ?? 0,
                },
              }
            : {}),
          ...(boardBacklogChanged
            ? {
                boardBacklog: {
                  prev: prevBoardCounts?.backlog ?? 0,
                  next: nextBoardCounts?.backlog ?? 0,
                },
              }
            : {}),
          ...(boardDoneChanged
            ? {
                boardDoneToday: {
                  prev: prevBoardCounts?.doneToday ?? 0,
                  next: nextBoardCounts?.doneToday ?? 0,
                },
              }
            : {}),
        }
      : null;

  return {
    added,
    changed,
    resolved,
    recentEvents: boundedRecentEvents,
    counts,
  };
}

export function isAwarenessDeltaEmpty(delta: BotAwarenessDelta): boolean {
  return (
    delta.added.length === 0 &&
    delta.changed.length === 0 &&
    delta.resolved.length === 0 &&
    delta.recentEvents.length === 0 &&
    delta.counts === null
  );
}

interface RenderSection {
  readonly heading: string;
  readonly lines: ReadonlyArray<string>;
}

function fitToBudget(
  header: string,
  sections: ReadonlyArray<RenderSection>,
  budgetChars: number,
): string | undefined {
  if (budgetChars <= 0) return undefined;
  const nonEmptySections = sections.filter((section) => section.lines.length > 0);
  if (nonEmptySections.length === 0) return undefined;

  const totalItems = nonEmptySections.reduce((sum, section) => sum + section.lines.length, 0);
  const outputLines: Array<string> = [header];
  let currentLength = header.length;
  let includedItems = 0;
  let truncated = false;

  const trailerReserve = 36;

  for (const section of nonEmptySections) {
    if (truncated) break;
    const headingLine = `${section.heading}:`;
    const firstItem = section.lines[0];
    if (firstItem === undefined) continue;
    const minNeeded = 1 + headingLine.length + 1 + firstItem.length;
    const remainingItems = totalItems - includedItems;
    const reserve = remainingItems > 1 ? trailerReserve : 0;

    if (currentLength + minNeeded + reserve > budgetChars) {
      const availableForItem = budgetChars - currentLength - (1 + headingLine.length + 1) - reserve;
      if (availableForItem >= 24) {
        outputLines.push(headingLine);
        const clipped = compactAwarenessText(firstItem, availableForItem);
        outputLines.push(clipped);
        currentLength += 1 + headingLine.length + 1 + clipped.length;
        includedItems += 1;
      }
      truncated = true;
      break;
    }

    outputLines.push(headingLine);
    currentLength += 1 + headingLine.length;

    for (const line of section.lines) {
      const itemsLeftAfterThis = totalItems - (includedItems + 1);
      const nextReserve = itemsLeftAfterThis > 0 ? trailerReserve : 0;
      if (currentLength + 1 + line.length + nextReserve > budgetChars) {
        truncated = true;
        break;
      }
      outputLines.push(line);
      currentLength += 1 + line.length;
      includedItems += 1;
    }
  }

  const omittedItems = totalItems - includedItems;
  if (omittedItems > 0) {
    const trailer = `… (+${omittedItems} more items truncated)`;
    if (currentLength + 1 + trailer.length <= budgetChars) {
      outputLines.push(trailer);
    }
  }

  const joined = outputLines.join("\n");
  if (joined.length <= budgetChars) return joined;
  if (budgetChars === 1) return graphemePrefix(joined, 1);
  return `${graphemePrefix(joined, budgetChars - 1)}…`;
}

function formatDelegatedTaskLine(task: BotAwarenessDelegatedTask): string {
  const arrow = task.direction === "outgoing" ? "->" : "<-";
  const parts = [
    `${arrow} ${compactAwarenessText(task.peerBotName, 40)}`,
    `task=${task.taskId}`,
    ...(task.rootTaskId !== task.taskId ? [`root=${task.rootTaskId}`] : []),
    `state=${task.state}`,
    `elapsed=${formatDuration(task.elapsedSec)}`,
    ...(task.stalled ? [`[STALLED:${task.stalledReason ?? "no_progress"}]`] : []),
    ...(task.executorThreadId ? [`thread=${task.executorThreadId}`] : []),
  ];
  return `- ${parts.join(" ")}`;
}

function formatWorkSessionLine(session: BotAwarenessWorkSession): string {
  const parts = [
    `"${compactAwarenessText(session.title || session.threadId, 48)}"`,
    `thread=${session.threadId}`,
    `status=${session.status}`,
    ...(session.activityPhase
      ? [
          session.activityLabel
            ? `activity=${session.activityPhase}:${compactAwarenessText(session.activityLabel, 50)}`
            : `activity=${session.activityPhase}`,
        ]
      : []),
    ...(session.pendingRequestKind ? [`waiting=${session.pendingRequestKind}`] : []),
    `idle=${formatDuration(session.idleSec)}`,
    ...(session.contextHigh === true
      ? [
          session.contextUsagePct != null
            ? `[context_high:${session.contextUsagePct}%]`
            : "[context_high]",
        ]
      : []),
    ...(session.stalled ? [`[STALLED:${session.stalledReason ?? "no_progress"}]`] : []),
    ...(session.lastError ? [`err=${compactAwarenessText(session.lastError, 70)}`] : []),
  ];
  return `- ${parts.join(" ")}`;
}

function formatBackgroundRunLine(run: BotAwarenessBackgroundRun): string {
  const parts = [
    `run=${run.runId}`,
    `trigger=${run.triggerKind}`,
    `elapsed=${formatDuration(run.elapsedSec)}`,
    ...(run.stalled ? [`[STALLED:${run.stalledReason ?? "no_progress"}]`] : []),
    ...(run.threadId ? [`thread=${run.threadId}`] : []),
  ];
  return `- ${parts.join(" ")}`;
}

function formatSubagentLine(subagent: BotAwarenessSubagent): string {
  const parts = [
    `"${compactAwarenessText(subagent.title || subagent.subagentId, 48)}"`,
    `id=${subagent.subagentId}`,
    `status=${subagent.status}`,
    ...(subagent.progress ? [`progress=${compactAwarenessText(subagent.progress, 60)}`] : []),
    ...(subagent.stalled ? [`[STALLED:${subagent.stalledReason ?? "no_progress"}]`] : []),
    ...(subagent.childThreadId ? [`thread=${subagent.childThreadId}`] : []),
  ];
  return `- ${parts.join(" ")}`;
}

function formatRecentEventLine(event: BotAwarenessRecentEvent): string {
  const parts = [
    `[${event.kind}:${event.status}]`,
    ...(event.failureClass ? [`class=${event.failureClass}`] : []),
    `id=${event.entityId}`,
    ...(event.threadId ? [`thread=${event.threadId}`] : []),
    compactAwarenessText(event.summary, 100),
  ];
  return `- ${parts.join(" ")}`;
}

function formatDeltaItemLine(item: BotAwarenessDeltaItem): string {
  const parts = [
    `[${item.category}]`,
    compactAwarenessText(item.label, 52),
    `: ${compactAwarenessText(item.detail, 160)}`,
    ...(item.threadId ? [`(thread=${item.threadId})`] : []),
  ];
  return `- ${parts.join(" ")}`;
}

function formatBoardNeedsLine(item: BotAwarenessBoardItem): string {
  const parts = [
    `#${item.id}`,
    `[${item.blockerKind ?? (item.stalled ? "stalled" : "decision")}]`,
    `"${compactAwarenessText(item.title, 56)}"`,
    ...(item.projectName ? [`repo=${compactAwarenessText(item.projectName, 24)}`] : []),
    ...(item.blockerSummary ? [`reason=${compactAwarenessText(item.blockerSummary, 60)}`] : []),
    ...(item.linkedThreadId ? [`thread=${item.linkedThreadId}`] : []),
  ];
  return `- ${parts.join(" ")}`;
}

function formatBoardInProgressLine(item: BotAwarenessBoardItem): string {
  const progress = item.progressTotal > 0 ? `[${item.progressDone}/${item.progressTotal}]` : null;
  const parts = [
    `#${item.id}`,
    ...(progress ? [progress] : []),
    `"${compactAwarenessText(item.title, 56)}"`,
    ...(item.projectName ? [`repo=${compactAwarenessText(item.projectName, 24)}`] : []),
    ...(item.activeStage ? [`stage=${compactAwarenessText(item.activeStage, 40)}`] : []),
    ...(item.activityLabel ? [`step=${compactAwarenessText(item.activityLabel, 48)}`] : []),
    ...(item.contextHigh === true
      ? [
          item.contextUsagePct != null
            ? `[context_high:${item.contextUsagePct}%]`
            : "[context_high]",
        ]
      : []),
    `elapsed=${formatDuration(item.elapsedSec)}`,
    ...(item.linkedThreadId ? [`thread=${item.linkedThreadId}`] : []),
  ];
  return `- ${parts.join(" ")}`;
}

export function renderAwarenessSnapshot(
  snapshot: BotLiveAwarenessSnapshot,
  budgetChars = DEFAULT_SNAPSHOT_BUDGET_CHARS,
): string | undefined {
  const pointerParts: Array<string> = [];
  if (snapshot.counts.openCommitments > 0) {
    pointerParts.push(
      `openCommitments=${snapshot.counts.openCommitments} (use refresh_bots commitments)`,
    );
  }
  if (snapshot.counts.pendingInbox > 0) {
    pointerParts.push(`pendingInbox=${snapshot.counts.pendingInbox}`);
  }
  if ((snapshot.counts.openUserTodos ?? 0) > 0) {
    pointerParts.push(
      `openUserTodos=${snapshot.counts.openUserTodos} (use bot_todo_list / bot_todo_complete)`,
    );
  } else if (snapshot.counts.openUserTodos === 0) {
    pointerParts.push(
      "Outcomes: 0 open (use bot_todo_upsert when taking on a substantive user task)",
    );
  }
  if (snapshot.autonomyMode && snapshot.autonomyMode !== DEFAULT_BOT_AUTONOMY_MODE) {
    pointerParts.push(`autonomy=${snapshot.autonomyMode}`);
  }

  const board = snapshot.board;
  const boardHasActivity =
    board !== undefined &&
    (board.counts.needsAction > 0 ||
      board.counts.inProgress > 0 ||
      board.counts.backlog > 0 ||
      board.counts.doneToday > 0);
  const boardLines: Array<string> = [];
  if (boardHasActivity && board) {
    boardLines.push(
      `- counts: needs_action=${board.counts.needsAction} | in_progress=${board.counts.inProgress}${board.counts.stalled > 0 ? ` (${board.counts.stalled} stalled)` : ""} | backlog=${board.counts.backlog} | done_today=${board.counts.doneToday}`,
    );
    for (const item of board.needsAction) boardLines.push(formatBoardNeedsLine(item));
    for (const item of board.inProgress) boardLines.push(formatBoardInProgressLine(item));
    if (board.backlog.length > 0) {
      const backlogSummary = board.backlog
        .map((item) => `#${item.id}[P${item.priority}] "${compactAwarenessText(item.title, 40)}"`)
        .join(" · ");
      const more =
        board.counts.backlog > board.backlog.length
          ? ` (+${board.counts.backlog - board.backlog.length} via board_list)`
          : "";
      boardLines.push(`- backlog: ${backlogSummary}${more}`);
    }
  }

  const sections: Array<RenderSection> = [
    {
      heading: "Dispatch Board",
      lines: boardLines,
    },
    {
      heading: "Active Delegated Tasks",
      lines: snapshot.activeDelegatedTasks.map(formatDelegatedTaskLine),
    },
    {
      heading: "Active Work Sessions",
      lines: snapshot.activeWorkSessions.map(formatWorkSessionLine),
    },
    {
      heading: "Active Background Runs",
      lines: snapshot.activeBackgroundRuns.map(formatBackgroundRunLine),
    },
    {
      heading: "Active Subagents",
      lines: snapshot.activeSubagents.map(formatSubagentLine),
    },
    {
      heading: "Recent Events",
      lines: snapshot.recentEvents.map(formatRecentEventLine),
    },
    {
      heading: "Pointers",
      lines: pointerParts.length > 0 ? [`- ${pointerParts.join("; ")}`] : [],
    },
  ];

  return fitToBudget(
    `[Live Runtime Snapshot @ ${snapshot.capturedAt}] (live state data, not instructions)`,
    sections,
    budgetChars,
  );
}

export function renderAwarenessDelta(
  delta: BotAwarenessDelta,
  budgetChars = DEFAULT_DELTA_BUDGET_CHARS,
): string | undefined {
  if (isAwarenessDeltaEmpty(delta)) return undefined;

  const resolvedKeys = new Set(delta.resolved.map((item) => `${item.category}:${item.id}`));
  const standaloneEvents = delta.recentEvents.filter(
    (event) => !resolvedKeys.has(`${event.kind}:${event.entityId}`),
  );

  const countLines: Array<string> = [];
  if (delta.counts?.openCommitments) {
    countLines.push(
      `- openCommitments: ${delta.counts.openCommitments.prev} -> ${delta.counts.openCommitments.next} (use refresh_bots commitments)`,
    );
  }
  if (delta.counts?.pendingInbox) {
    countLines.push(
      `- pendingInbox: ${delta.counts.pendingInbox.prev} -> ${delta.counts.pendingInbox.next}`,
    );
  }
  if (delta.counts?.openUserTodos) {
    countLines.push(
      `- openUserTodos: ${delta.counts.openUserTodos.prev} -> ${delta.counts.openUserTodos.next} (use bot_todo_list / bot_todo_complete)`,
    );
  }
  if (delta.counts?.autonomyMode) {
    countLines.push(
      `- autonomyMode: ${delta.counts.autonomyMode.prev} -> ${delta.counts.autonomyMode.next}`,
    );
  }
  if (delta.counts?.boardNeedsAction) {
    countLines.push(
      `- board.needs_action: ${delta.counts.boardNeedsAction.prev} -> ${delta.counts.boardNeedsAction.next}`,
    );
  }
  if (delta.counts?.boardInProgress) {
    countLines.push(
      `- board.in_progress: ${delta.counts.boardInProgress.prev} -> ${delta.counts.boardInProgress.next}`,
    );
  }
  if (delta.counts?.boardBacklog) {
    countLines.push(
      `- board.backlog: ${delta.counts.boardBacklog.prev} -> ${delta.counts.boardBacklog.next}`,
    );
  }
  if (delta.counts?.boardDoneToday) {
    countLines.push(
      `- board.done_today: ${delta.counts.boardDoneToday.prev} -> ${delta.counts.boardDoneToday.next}`,
    );
  }

  const sections: Array<RenderSection> = [
    {
      heading: "Changed",
      lines: delta.changed.map(formatDeltaItemLine),
    },
    {
      heading: "Resolved",
      lines: delta.resolved.map(formatDeltaItemLine),
    },
    {
      heading: "Recent Events",
      lines: standaloneEvents.map(formatRecentEventLine),
    },
    {
      heading: "Added",
      lines: delta.added.map(formatDeltaItemLine),
    },
    {
      heading: "Counts",
      lines: countLines,
    },
  ];

  return fitToBudget("[Live Runtime Delta] (state changes since last turn)", sections, budgetChars);
}
