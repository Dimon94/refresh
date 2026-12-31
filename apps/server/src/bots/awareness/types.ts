import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { BotAutonomyMode, type BotId } from "@t3tools/contracts/bots";
import * as Schema from "effect/Schema";

export const DEFAULT_SNAPSHOT_BUDGET_CHARS = 2400;
export const DEFAULT_DELTA_BUDGET_CHARS = 1400;
export const DEFAULT_WORK_SESSION_STALLED_MS = 5 * 60_000;
export const DEFAULT_DELEGATED_TASK_STALLED_MS = 10 * 60_000;
export const DEFAULT_SUBAGENT_STALLED_MS = 5 * 60_000;
export const DEFAULT_BACKGROUND_RUN_STALLED_MS = 10 * 60_000;
export const DEFAULT_INITIAL_RECENT_WINDOW_MS = 30 * 60_000;

export const MAX_ACTIVE_DELEGATED_TASKS = 12;
export const MAX_ACTIVE_WORK_SESSIONS = 12;
export const MAX_ACTIVE_BACKGROUND_RUNS = 8;
export const MAX_ACTIVE_SUBAGENTS = 12;
export const MAX_RECENT_EVENTS = 8;
export const MAX_BOARD_NEEDS_ACTION = 6;
export const MAX_BOARD_IN_PROGRESS = 8;
export const MAX_BOARD_BACKLOG = 4;

export const BotAwarenessDelegatedTask = Schema.Struct({
  taskId: Schema.String,
  rootTaskId: Schema.String,
  direction: Schema.Literals(["outgoing", "incoming"]),
  peerBotId: Schema.String,
  peerBotName: Schema.String,
  state: Schema.Literals(["running", "pending"]),
  runId: Schema.String,
  executorThreadId: Schema.NullOr(Schema.String),
  startedAt: Schema.String,
  elapsedSec: Schema.Number,
  stalled: Schema.Boolean,
  stalledReason: Schema.NullOr(Schema.String),
});
export type BotAwarenessDelegatedTask = typeof BotAwarenessDelegatedTask.Type;

export const BotAwarenessWorkSession = Schema.Struct({
  threadId: Schema.String,
  title: Schema.String,
  relation: Schema.Literals(["launched", "handed_to"]),
  status: Schema.String,
  activeRunId: Schema.NullOr(Schema.String),
  activityPhase: Schema.NullOr(Schema.Literals(["thinking", "tool"])),
  activityLabel: Schema.NullOr(Schema.String),
  pendingRequestKind: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  idleSec: Schema.Number,
  stalled: Schema.Boolean,
  stalledReason: Schema.NullOr(Schema.String),
  contextUsagePct: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  contextHigh: Schema.optionalKey(Schema.Boolean),
  lastError: Schema.NullOr(Schema.String),
});
export type BotAwarenessWorkSession = typeof BotAwarenessWorkSession.Type;

export const BotAwarenessBackgroundRun = Schema.Struct({
  runId: Schema.String,
  triggerKind: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  startedAt: Schema.String,
  elapsedSec: Schema.Number,
  stalled: Schema.Boolean,
  stalledReason: Schema.NullOr(Schema.String),
});
export type BotAwarenessBackgroundRun = typeof BotAwarenessBackgroundRun.Type;

export const BotAwarenessSubagent = Schema.Struct({
  subagentId: Schema.String,
  title: Schema.String,
  status: Schema.String,
  childThreadId: Schema.NullOr(Schema.String),
  progress: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  idleSec: Schema.Number,
  stalled: Schema.Boolean,
  stalledReason: Schema.NullOr(Schema.String),
});
export type BotAwarenessSubagent = typeof BotAwarenessSubagent.Type;

export const BotAwarenessRecentEventKind = Schema.Literals([
  "delegated_task",
  "work_session",
  "background_run",
]);
export type BotAwarenessRecentEventKind = typeof BotAwarenessRecentEventKind.Type;

export const BotAwarenessRecentEvent = Schema.Struct({
  eventId: Schema.String,
  kind: BotAwarenessRecentEventKind,
  entityId: Schema.String,
  status: Schema.String,
  failureClass: Schema.optionalKey(Schema.NullOr(Schema.String)),
  summary: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  occurredAt: Schema.String,
});
export type BotAwarenessRecentEvent = typeof BotAwarenessRecentEvent.Type;

export const BotAwarenessCounts = Schema.Struct({
  openCommitments: Schema.Number,
  pendingInbox: Schema.Number,
  openUserTodos: Schema.optionalKey(Schema.Number),
});
export type BotAwarenessCounts = typeof BotAwarenessCounts.Type;

export const BotAwarenessBoardItem = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  lane: Schema.Literals(["backlog", "needs_action", "in_progress", "done"]),
  priority: Schema.Number,
  projectName: Schema.NullOr(Schema.String),
  blockerKind: Schema.NullOr(Schema.String),
  blockerSummary: Schema.NullOr(Schema.String),
  progressDone: Schema.Number,
  progressTotal: Schema.Number,
  activeStage: Schema.optionalKey(Schema.NullOr(Schema.String)),
  activityLabel: Schema.NullOr(Schema.String),
  linkedThreadId: Schema.NullOr(Schema.String),
  elapsedSec: Schema.Number,
  stalled: Schema.Boolean,
  contextUsagePct: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  contextHigh: Schema.optionalKey(Schema.Boolean),
});
export type BotAwarenessBoardItem = typeof BotAwarenessBoardItem.Type;

export const BotAwarenessBoardCounts = Schema.Struct({
  needsAction: Schema.Number,
  inProgress: Schema.Number,
  backlog: Schema.Number,
  doneToday: Schema.Number,
  stalled: Schema.Number,
});
export type BotAwarenessBoardCounts = typeof BotAwarenessBoardCounts.Type;

export const BotAwarenessBoardSummary = Schema.Struct({
  counts: BotAwarenessBoardCounts,
  needsAction: Schema.Array(BotAwarenessBoardItem),
  inProgress: Schema.Array(BotAwarenessBoardItem),
  backlog: Schema.Array(BotAwarenessBoardItem),
  recentDone: Schema.Array(BotAwarenessBoardItem),
});
export type BotAwarenessBoardSummary = typeof BotAwarenessBoardSummary.Type;

export const BotLiveAwarenessSnapshot = Schema.Struct({
  capturedAt: Schema.String,
  activeDelegatedTasks: Schema.Array(BotAwarenessDelegatedTask),
  activeWorkSessions: Schema.Array(BotAwarenessWorkSession),
  activeBackgroundRuns: Schema.Array(BotAwarenessBackgroundRun),
  activeSubagents: Schema.Array(BotAwarenessSubagent),
  recentEvents: Schema.Array(BotAwarenessRecentEvent),
  counts: BotAwarenessCounts,
  autonomyMode: Schema.optionalKey(BotAutonomyMode),
  board: Schema.optionalKey(BotAwarenessBoardSummary),
  hotMemoryRevision: Schema.optionalKey(Schema.String),
});
export type BotLiveAwarenessSnapshot = typeof BotLiveAwarenessSnapshot.Type;

export interface BotAwarenessTurnInput {
  readonly botId: BotId;
  readonly threadId: ThreadId;
  readonly providerThreadId: string | null;
  readonly latestCompactionItemId: string | null;
  readonly ordinal: number;
  readonly forceSnapshot?: boolean;
}

export interface BotAwarenessTurnResult {
  readonly mode: "snapshot" | "delta" | "noop";
  readonly text: string | undefined;
  readonly reanchored: boolean;
  readonly compactionReanchored?: boolean;
  readonly memoryChanged?: boolean;
  readonly todosChanged?: boolean;
}

export interface BotAwarenessCursor {
  readonly threadId: ThreadId;
  readonly botId: BotId;
  readonly providerThreadId: string | null;
  readonly lastCompactionItemId: string | null;
  readonly snapshot: BotLiveAwarenessSnapshot;
  readonly lastEventAt: string;
  readonly updatedAt: string;
}

export type BotAwarenessDeltaCategory =
  | "delegated_task"
  | "work_session"
  | "background_run"
  | "subagent"
  | "board_item";

export interface BotAwarenessDeltaItem {
  readonly category: BotAwarenessDeltaCategory;
  readonly id: string;
  readonly label: string;
  readonly detail: string;
  readonly threadId: string | null;
}

export interface BotAwarenessCountDelta {
  readonly openCommitments?: { readonly prev: number; readonly next: number };
  readonly pendingInbox?: { readonly prev: number; readonly next: number };
  readonly openUserTodos?: { readonly prev: number; readonly next: number };
  readonly autonomyMode?: { readonly prev: BotAutonomyMode; readonly next: BotAutonomyMode };
  readonly boardNeedsAction?: { readonly prev: number; readonly next: number };
  readonly boardInProgress?: { readonly prev: number; readonly next: number };
  readonly boardBacklog?: { readonly prev: number; readonly next: number };
  readonly boardDoneToday?: { readonly prev: number; readonly next: number };
}

export interface BotAwarenessDelta {
  readonly added: ReadonlyArray<BotAwarenessDeltaItem>;
  readonly changed: ReadonlyArray<BotAwarenessDeltaItem>;
  readonly resolved: ReadonlyArray<BotAwarenessDeltaItem>;
  readonly recentEvents: ReadonlyArray<BotAwarenessRecentEvent>;
  readonly counts: BotAwarenessCountDelta | null;
}

export type StallCheckInput =
  | {
      readonly kind: "work_session";
      readonly activeRunId: string | null;
      readonly status: string;
      readonly pendingRequestKind: string | null;
      readonly updatedAtMs: number;
      readonly nowMs: number;
      readonly thresholdMs?: number;
    }
  | {
      readonly kind: "delegated_task";
      readonly state: string;
      readonly lastActivityAtMs: number;
      readonly pendingRequestKind?: string | null;
      readonly nowMs: number;
      readonly thresholdMs?: number;
    }
  | {
      readonly kind: "background_run" | "subagent";
      readonly active: boolean;
      readonly lastActivityAtMs: number;
      readonly nowMs: number;
      readonly thresholdMs?: number;
    };

export interface StallCheckResult {
  readonly stalled: boolean;
  readonly reason: string | null;
  readonly idleSec: number;
}
