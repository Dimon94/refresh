import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { BotAutonomyMode, DEFAULT_BOT_AUTONOMY_MODE, type BotId } from "@t3tools/contracts/bots";
import {
  orchestrationV2SubagentDisplayStatus,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as BotDatabase from "../BotDatabase.ts";
import { classifyBotFailure, parseBotFailureClass } from "../failureTaxonomy.ts";
import { readStructuredMemoryRevision } from "../memory/StructuredMemoryService.ts";
import * as BotAwarenessStore from "./BotAwarenessStore.ts";
import { extractContextUsagePct, isContextHigh } from "./contextUsage.ts";
import {
  compactAwarenessText,
  computeAwarenessDelta,
  detectStalled,
  renderAwarenessDelta,
  renderAwarenessSnapshot,
} from "./diff.ts";
import {
  DEFAULT_DELEGATED_TASK_STALLED_MS,
  DEFAULT_DELTA_BUDGET_CHARS,
  DEFAULT_INITIAL_RECENT_WINDOW_MS,
  DEFAULT_SNAPSHOT_BUDGET_CHARS,
  DEFAULT_WORK_SESSION_STALLED_MS,
  MAX_ACTIVE_BACKGROUND_RUNS,
  MAX_ACTIVE_DELEGATED_TASKS,
  MAX_ACTIVE_SUBAGENTS,
  MAX_ACTIVE_WORK_SESSIONS,
  MAX_BOARD_BACKLOG,
  MAX_BOARD_IN_PROGRESS,
  MAX_BOARD_NEEDS_ACTION,
  MAX_RECENT_EVENTS,
  type BotAwarenessBackgroundRun,
  type BotAwarenessBoardItem,
  type BotAwarenessBoardSummary,
  type BotAwarenessDelegatedTask,
  type BotAwarenessRecentEvent,
  type BotAwarenessSubagent,
  type BotAwarenessTurnInput,
  type BotAwarenessTurnResult,
  type BotAwarenessWorkSession,
  type BotLiveAwarenessSnapshot,
} from "./types.ts";

const ACTIVE_WORK_SESSION_STATUSES = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

const TERMINAL_WORK_SESSION_STATUSES = new Set(["completed", "failed", "interrupted", "cancelled"]);

const ACTIVE_SUBAGENT_STATUSES = new Set(["pending", "running", "waiting"]);

const decodeThreadId = Schema.decodeUnknownOption(ThreadId);
const decodeTriggerKind = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ kind: Schema.String })),
);

const isoFromMillis = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

function parseIsoMillis(value: string | null | undefined, fallbackMs: number): number {
  if (value == null) return fallbackMs;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : fallbackMs;
}

interface ActiveDelegatedTaskRow {
  readonly id: string;
  readonly root_task_id: string;
  readonly from_bot_id: string;
  readonly to_bot_id: string;
  readonly run_id: string;
  readonly state: "running" | "pending";
  readonly created_at: string;
  readonly peer_bot_name: string | null;
  readonly executor_thread_id: string | null;
}

interface RecentDelegatedTaskRow {
  readonly id: string;
  readonly from_bot_id: string;
  readonly to_bot_id: string;
  readonly state: "delivered" | "failed" | "closed";
  readonly receipt_status: string | null;
  readonly receipt_summary: string | null;
  readonly failure_reason: string | null;
  readonly failure_class: string | null;
  readonly occurred_at: string;
  readonly peer_bot_name: string | null;
  readonly executor_thread_id: string | null;
}

interface WorkSessionLinkRow {
  readonly thread_id: string;
  readonly relation: "launched" | "handed_to";
  readonly at: string;
}

interface ActiveBackgroundRunRow {
  readonly id: string;
  readonly trigger_json: string;
  readonly thread_id: string | null;
  readonly started_at: string;
}

interface RecentBackgroundRunRow {
  readonly id: string;
  readonly trigger_json: string;
  readonly thread_id: string | null;
  readonly status: "succeeded" | "errored" | "timed_out" | "silent_failure";
  readonly finish_summary: string | null;
  readonly error_reason: string | null;
  readonly failure_class: string | null;
  readonly ended_at: string;
}

interface BoardAwarenessRow {
  readonly id: string;
  readonly title: string;
  readonly lane: "backlog" | "needs_action" | "in_progress" | "done" | "archived";
  readonly priority: number;
  readonly project_id: string | null;
  readonly blocker_kind: string | null;
  readonly blocker_summary: string | null;
  readonly steps_json: string;
  readonly linked_thread_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
}

const decodeBoardSteps = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        status: Schema.String,
        parallelGroup: Schema.optionalKey(Schema.String),
        stageSkill: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
);
const decodeAutonomyMode = Schema.decodeUnknownOption(BotAutonomyMode);

function formatActiveStepStage(
  steps: ReadonlyArray<{
    readonly status: string;
    readonly parallelGroup?: string | undefined;
    readonly stageSkill?: string | undefined;
  }>,
): string | null {
  const target =
    steps.find((step) => step.status === "running" && (step.parallelGroup || step.stageSkill)) ??
    steps.find((step) => step.status === "pending" && (step.parallelGroup || step.stageSkill));
  if (!target) return null;
  const parts = [target.parallelGroup?.trim(), target.stageSkill?.trim()].filter(
    (part): part is string => Boolean(part && part.length > 0),
  );
  return parts.length > 0 ? compactAwarenessText(parts.join("/"), 40) : null;
}

function startOfUtcDayIso(nowMs: number): string {
  const parts = DateTime.toPartsUtc(DateTime.makeUnsafe(nowMs));
  return DateTime.formatIso(
    DateTime.makeUnsafe({
      year: parts.year,
      month: parts.month,
      day: parts.day,
    }),
  );
}

const hasActivity = (snapshot: BotLiveAwarenessSnapshot) =>
  snapshot.activeDelegatedTasks.length > 0 ||
  snapshot.activeWorkSessions.length > 0 ||
  snapshot.activeBackgroundRuns.length > 0 ||
  snapshot.activeSubagents.length > 0 ||
  snapshot.recentEvents.length > 0 ||
  snapshot.board !== undefined;

export class BotAwarenessService extends Context.Service<
  BotAwarenessService,
  {
    readonly collectSnapshot: (input: {
      readonly botId: BotId;
      readonly threadId: ThreadId;
      readonly recentSinceIso?: string;
    }) => Effect.Effect<BotLiveAwarenessSnapshot>;
    readonly renderForTurn: (input: BotAwarenessTurnInput) => Effect.Effect<BotAwarenessTurnResult>;
    readonly clearCursor: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/bots/awareness/BotAwarenessService") {}

const make = Effect.gen(function* () {
  const sql = yield* BotDatabase.BotDatabase;
  const store = yield* BotAwarenessStore.BotAwarenessStore;
  const projectionStore = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);

  const collectSnapshot = Effect.fn("BotAwarenessService.collectSnapshot")(function* (input: {
    readonly botId: BotId;
    readonly threadId: ThreadId;
    readonly recentSinceIso?: string;
    readonly probeForActivity?: boolean;
  }) {
    const nowMs = yield* Clock.currentTimeMillis;
    const capturedAt = isoFromMillis(nowMs);
    const recentSinceIso =
      input.recentSinceIso ?? isoFromMillis(nowMs - DEFAULT_INITIAL_RECENT_WINDOW_MS);
    const recentSinceMs = parseIsoMillis(recentSinceIso, nowMs - DEFAULT_INITIAL_RECENT_WINDOW_MS);

    const todayStartIso = startOfUtcDayIso(nowMs);

    const sourceQueries = [
      sql<ActiveDelegatedTaskRow>`
          SELECT
            t.id,
            COALESCE(t.root_task_id, t.id) AS root_task_id,
            t.from_bot_id,
            t.to_bot_id,
            t.run_id,
            t.state,
            t.created_at,
            peer.name AS peer_bot_name,
            r.thread_id AS executor_thread_id
          FROM delegated_tasks t
          LEFT JOIN bots peer
            ON peer.id = CASE WHEN t.from_bot_id = ${input.botId} THEN t.to_bot_id ELSE t.from_bot_id END
          LEFT JOIN bot_runs r ON r.id = t.run_id
          WHERE (t.from_bot_id = ${input.botId} OR t.to_bot_id = ${input.botId})
            AND t.state IN ('running', 'pending')
          ORDER BY t.created_at DESC, t.id DESC
          LIMIT 24
        `,
      sql<RecentDelegatedTaskRow>`
          SELECT
            t.id,
            t.from_bot_id,
            t.to_bot_id,
            t.state,
            t.receipt_status,
            t.receipt_summary,
            t.failure_reason,
            t.failure_class,
            COALESCE(t.completed_at, t.created_at) AS occurred_at,
            peer.name AS peer_bot_name,
            r.thread_id AS executor_thread_id
          FROM delegated_tasks t
          LEFT JOIN bots peer
            ON peer.id = CASE WHEN t.from_bot_id = ${input.botId} THEN t.to_bot_id ELSE t.from_bot_id END
          LEFT JOIN bot_runs r ON r.id = t.run_id
          WHERE (t.from_bot_id = ${input.botId} OR t.to_bot_id = ${input.botId})
            AND t.state IN ('delivered', 'failed', 'closed')
            AND COALESCE(t.completed_at, t.created_at) >= ${recentSinceIso}
          ORDER BY COALESCE(t.completed_at, t.created_at) DESC, t.id DESC
          LIMIT 16
        `,
      sql<WorkSessionLinkRow>`
          SELECT thread_id, relation, at
          FROM bot_thread_links
          WHERE bot_id = ${input.botId}
            AND relation IN ('launched', 'handed_to')
          ORDER BY at DESC, thread_id DESC
          LIMIT 40
        `,
      sql<ActiveBackgroundRunRow>`
          SELECT id, trigger_json, thread_id, started_at
          FROM bot_runs
          WHERE bot_id = ${input.botId} AND status = 'running'
          ORDER BY started_at DESC, id DESC
          LIMIT 12
        `,
      sql<RecentBackgroundRunRow>`
          SELECT id, trigger_json, thread_id, status, finish_summary, error_reason, failure_class, ended_at
          FROM bot_runs
          WHERE bot_id = ${input.botId}
            AND ended_at IS NOT NULL
            AND ended_at >= ${recentSinceIso}
            AND (
              status IN ('errored', 'timed_out', 'silent_failure')
              OR (
                status = 'succeeded'
                AND COALESCE(quiet, 0) = 0
                AND TRIM(COALESCE(finish_summary, '')) <> ''
                AND TRIM(COALESCE(finish_summary, '')) <> '[NO_REPLY]'
              )
            )
          ORDER BY ended_at DESC, id DESC
          LIMIT 12
        `,
    ] as const;
    const boardQuery = sql<BoardAwarenessRow>`
          SELECT
            id, title, lane, priority, project_id, blocker_kind, blocker_summary,
            steps_json, linked_thread_id, created_at, updated_at, completed_at
          FROM bot_board_items
          WHERE bot_id = ${input.botId}
            AND (
              lane IN ('needs_action', 'in_progress', 'backlog')
              OR (lane = 'done' AND COALESCE(completed_at, updated_at) >= ${todayStartIso})
            )
          ORDER BY priority ASC, updated_at DESC, id DESC
          LIMIT 64
        `;
    const presence = sql`
      EXISTS (${sourceQueries[0]}) OR EXISTS (${sourceQueries[1]}) OR
      EXISTS (${sourceQueries[2]}) OR EXISTS (${sourceQueries[3]}) OR
      EXISTS (${sourceQueries[4]}) OR EXISTS (${boardQuery})
    `;
    const metadata = (probe: boolean) => sql<{
      readonly open_commitments: number;
      readonly pending_inbox: number;
      readonly open_user_todos: number;
      readonly autonomy_mode: string | null;
      readonly has_activity: number;
    }>`
          SELECT
            (SELECT COUNT(*) FROM bot_commitments
              WHERE bot_id = ${input.botId} AND status = 'open') AS open_commitments,
            (SELECT COUNT(*) FROM topic_messages m
              WHERE m.topic = 'refresh.inbox'
                AND NOT EXISTS (SELECT 1 FROM desk_decisions d WHERE d.message_id = m.id)
                AND (
                  (json_extract(m.source_json, '$.kind') = 'bot_run' AND json_extract(m.source_json, '$.botId') = ${input.botId})
                  OR EXISTS (SELECT 1 FROM bot_commitments c WHERE c.bot_id = ${input.botId} AND c.inbox_id = m.id)
                )) AS pending_inbox,
            (SELECT COUNT(*) FROM bot_user_todos
              WHERE bot_id = ${input.botId} AND status IN ('in_progress', 'waiting', 'pending')) AS open_user_todos,
            (SELECT autonomy_mode FROM bots WHERE id = ${input.botId}) AS autonomy_mode,
            ${probe ? presence : sql`1`} AS has_activity
        `;

    const common = Effect.all(
      [
        (input.probeForActivity === true
          ? metadata(true).pipe(Effect.catchTags({ SqlError: () => metadata(false) }))
          : metadata(false)
        ).pipe(Effect.orDie),
        readStructuredMemoryRevision(sql, input.botId).pipe(Effect.orElseSucceed(() => undefined)),
        Option.match(projectionStore, {
          onNone: () => Effect.succeed([] as ReadonlyArray<OrchestrationV2Subagent>),
          onSome: (storeV2) =>
            storeV2
              .getThreadRecords(input.threadId, ["subagents"], { omitSettledSubagents: true })
              .pipe(
                Effect.map((records) => records.subagents),
                Effect.orElseSucceed((): ReadonlyArray<OrchestrationV2Subagent> => []),
              ),
        }),
      ],
      { concurrency: "unbounded" },
    );
    const details = () =>
      Effect.all(
        [
          sql.batch(sourceQueries).pipe(Effect.orDie),
          boardQuery.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<BoardAwarenessRow>)),
        ],
        { concurrency: "unbounded" },
      );
    const [
      [metadataRows, hotMemoryRevision, subagents],
      [[activeTaskRows, recentTaskRows, workSessionLinks, activeRunRows, recentRunRows], boardRows],
    ] = yield* input.probeForActivity === true
      ? Effect.flatMap(common, (values) =>
          values[0][0]?.has_activity === 0
            ? Effect.succeed([
                values,
                [[[], [], [], [], []], []] as Effect.Success<ReturnType<typeof details>>,
              ] as const)
            : Effect.map(details(), (rows) => [values, rows] as const),
        )
      : Effect.all([common, details()], { concurrency: "unbounded" });

    const metadataRow = metadataRows[0];
    const resolvedAutonomyMode = Option.getOrElse(
      decodeAutonomyMode(metadataRow?.autonomy_mode),
      () => DEFAULT_BOT_AUTONOMY_MODE,
    );
    const baseSnapshot = {
      capturedAt,
      counts: {
        openCommitments: metadataRow?.open_commitments ?? 0,
        pendingInbox: metadataRow?.pending_inbox ?? 0,
        openUserTodos: metadataRow?.open_user_todos ?? 0,
      },
      ...(resolvedAutonomyMode !== DEFAULT_BOT_AUTONOMY_MODE
        ? { autonomyMode: resolvedAutonomyMode }
        : {}),
      ...(hotMemoryRevision !== undefined ? { hotMemoryRevision } : {}),
    };
    if (metadataRow?.has_activity === 0 && subagents.length === 0) {
      return {
        ...baseSnapshot,
        activeDelegatedTasks: [],
        activeWorkSessions: [],
        activeBackgroundRuns: [],
        activeSubagents: [],
        recentEvents: [],
      } satisfies BotLiveAwarenessSnapshot;
    }

    const candidateThreadIds = new Map<string, ThreadId>();
    const collectCandidateThread = (raw: string | null) => {
      if (raw === null || candidateThreadIds.has(raw)) return;
      const decoded = decodeThreadId(raw);
      if (Option.isSome(decoded)) candidateThreadIds.set(raw, decoded.value);
    };
    for (const row of workSessionLinks) collectCandidateThread(row.thread_id);
    for (const row of activeTaskRows) collectCandidateThread(row.executor_thread_id);
    for (const row of activeRunRows) collectCandidateThread(row.thread_id);
    for (const row of boardRows) collectCandidateThread(row.linked_thread_id);

    const shellEntries = Option.isSome(projectionStore)
      ? yield* Effect.forEach(
          Array.from(candidateThreadIds.values()),
          (tid) =>
            projectionStore.value.getThreadShell(tid).pipe(
              Effect.orElseSucceed((): OrchestrationV2ThreadShell | null => null),
              Effect.map((shell) => [tid, shell] as const),
            ),
          { concurrency: 8 },
        )
      : [];
    const shellsByThreadId = new Map<string, OrchestrationV2ThreadShell | null>(shellEntries);

    const activeContextThreadIds = Array.from(shellsByThreadId.entries())
      .filter(([, shell]) => {
        if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) return false;
        const isSettled = shell.settledOverride === "settled" || shell.settledAt !== null;
        return (
          !isSettled &&
          (shell.activeRunId !== null ||
            shell.pendingRuntimeRequest !== null ||
            ACTIVE_WORK_SESSION_STATUSES.has(shell.status))
        );
      })
      .map(([tid]) => tid as ThreadId);

    const contextUsageEntries = Option.isSome(projectionStore)
      ? yield* Effect.forEach(
          activeContextThreadIds,
          (tid) =>
            projectionStore.value.getThreadRecords(tid, ["providerThreads", "providerTurns"]).pipe(
              Effect.map(
                (records) =>
                  [tid, extractContextUsagePct(shellsByThreadId.get(tid), records)] as const,
              ),
              Effect.orElseSucceed(() => [tid, null] as const),
            ),
          { concurrency: 8 },
        )
      : [];
    const contextUsagePctByThreadId = new Map<string, number | null>(contextUsageEntries);

    const activeDelegatedTasks: Array<BotAwarenessDelegatedTask> = activeTaskRows.map((row) => {
      const direction = row.from_bot_id === input.botId ? "outgoing" : "incoming";
      const peerBotId = direction === "outgoing" ? row.to_bot_id : row.from_bot_id;
      const startedAtMs = parseIsoMillis(row.created_at, nowMs);
      const executorShell =
        row.executor_thread_id === null
          ? null
          : (shellsByThreadId.get(row.executor_thread_id) ?? null);
      const lastActivityAtMs =
        executorShell !== null ? DateTime.toEpochMillis(executorShell.updatedAt) : startedAtMs;
      const stall = detectStalled({
        kind: "delegated_task",
        state: row.state,
        lastActivityAtMs,
        pendingRequestKind: executorShell?.pendingRuntimeRequest?.kind ?? null,
        nowMs,
        thresholdMs:
          executorShell !== null
            ? DEFAULT_WORK_SESSION_STALLED_MS
            : DEFAULT_DELEGATED_TASK_STALLED_MS,
      });
      return {
        taskId: row.id,
        rootTaskId: row.root_task_id,
        direction,
        peerBotId,
        peerBotName: compactAwarenessText(row.peer_bot_name ?? peerBotId, 48),
        state: row.state,
        runId: row.run_id,
        executorThreadId: row.executor_thread_id,
        startedAt: row.created_at,
        elapsedSec: Math.max(0, Math.floor((nowMs - startedAtMs) / 1000)),
        stalled: stall.stalled,
        stalledReason: stall.reason,
      };
    });
    activeDelegatedTasks.sort(
      (a, b) =>
        Number(b.stalled) - Number(a.stalled) ||
        b.startedAt.localeCompare(a.startedAt) ||
        b.taskId.localeCompare(a.taskId),
    );

    const activeWorkSessions: Array<BotAwarenessWorkSession> = [];
    const recentEvents: Array<BotAwarenessRecentEvent> = [];

    for (const link of workSessionLinks) {
      const shell = shellsByThreadId.get(link.thread_id) ?? null;
      if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) continue;
      const isSettled = shell.settledOverride === "settled" || shell.settledAt !== null;
      const isActive =
        !isSettled &&
        (shell.activeRunId !== null ||
          shell.pendingRuntimeRequest !== null ||
          ACTIVE_WORK_SESSION_STATUSES.has(shell.status));

      if (isActive) {
        const updatedAtMs = DateTime.toEpochMillis(shell.updatedAt);
        const pendingRequestKind = shell.pendingRuntimeRequest?.kind ?? null;
        const stall = detectStalled({
          kind: "work_session",
          activeRunId: shell.activeRunId,
          status: shell.status,
          pendingRequestKind,
          updatedAtMs,
          nowMs,
        });
        const contextUsagePct = contextUsagePctByThreadId.get(shell.id) ?? null;
        const contextHigh = isContextHigh(contextUsagePct);
        activeWorkSessions.push({
          threadId: shell.id,
          title: compactAwarenessText(shell.title || shell.id, 80),
          relation: link.relation,
          status: shell.status,
          activeRunId: shell.activeRunId,
          activityPhase: shell.activityPhase ?? null,
          activityLabel:
            shell.activityLabel != null ? compactAwarenessText(shell.activityLabel, 80) : null,
          pendingRequestKind,
          updatedAt: DateTime.formatIso(shell.updatedAt),
          idleSec: stall.idleSec,
          stalled: stall.stalled,
          stalledReason: stall.reason,
          ...(contextUsagePct !== null ? { contextUsagePct } : {}),
          ...(contextHigh ? { contextHigh: true } : {}),
          lastError: shell.lastError != null ? compactAwarenessText(shell.lastError, 120) : null,
        });
      } else if (TERMINAL_WORK_SESSION_STATUSES.has(shell.status)) {
        const eventAt = shell.latestRunCompletedAt ?? shell.updatedAt;
        const eventAtMs = DateTime.toEpochMillis(eventAt);
        if (eventAtMs >= recentSinceMs) {
          const eventAtIso = DateTime.formatIso(eventAt);
          const failureClass =
            shell.status === "failed" || shell.lastError != null
              ? classifyBotFailure({ status: shell.status, reason: shell.lastError })
              : null;
          recentEvents.push({
            eventId: `work_session:${shell.id}:${shell.status}:${shell.latestRunId ?? eventAtIso}`,
            kind: "work_session",
            entityId: shell.id,
            status: shell.status,
            ...(failureClass !== null ? { failureClass } : {}),
            summary: compactAwarenessText(
              shell.lastError
                ? `${shell.title || shell.id}: ${shell.lastError}`
                : shell.title || shell.id,
              120,
            ),
            threadId: shell.id,
            occurredAt: eventAtIso,
          });
        }
      } else if (shell.lastError != null) {
        const eventAtMs = DateTime.toEpochMillis(shell.updatedAt);
        if (eventAtMs >= recentSinceMs) {
          const eventAtIso = DateTime.formatIso(shell.updatedAt);
          recentEvents.push({
            eventId: `work_session:${shell.id}:failed:${shell.latestRunId ?? eventAtIso}`,
            kind: "work_session",
            entityId: shell.id,
            status: "failed",
            failureClass: classifyBotFailure({ status: "failed", reason: shell.lastError }),
            summary: compactAwarenessText(`${shell.title || shell.id}: ${shell.lastError}`, 120),
            threadId: shell.id,
            occurredAt: eventAtIso,
          });
        }
      }
    }
    activeWorkSessions.sort(
      (a, b) =>
        Number(b.stalled) - Number(a.stalled) ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        b.threadId.localeCompare(a.threadId),
    );

    const activeBackgroundRuns: Array<BotAwarenessBackgroundRun> = activeRunRows.map((row) => {
      const startedAtMs = parseIsoMillis(row.started_at, nowMs);
      const runShell =
        row.thread_id === null ? null : (shellsByThreadId.get(row.thread_id) ?? null);
      const lastActivityAtMs =
        runShell !== null ? DateTime.toEpochMillis(runShell.updatedAt) : startedAtMs;
      const stall = detectStalled({
        kind: "background_run",
        active: true,
        lastActivityAtMs,
        nowMs,
      });
      const triggerKind = Option.match(decodeTriggerKind(row.trigger_json), {
        onNone: () => "unknown",
        onSome: (parsed) => parsed.kind,
      });
      return {
        runId: row.id,
        triggerKind,
        threadId: row.thread_id,
        startedAt: row.started_at,
        elapsedSec: Math.max(0, Math.floor((nowMs - startedAtMs) / 1000)),
        stalled: stall.stalled,
        stalledReason: stall.reason,
      };
    });
    activeBackgroundRuns.sort(
      (a, b) =>
        Number(b.stalled) - Number(a.stalled) ||
        b.startedAt.localeCompare(a.startedAt) ||
        b.runId.localeCompare(a.runId),
    );

    const activeSubagents: Array<BotAwarenessSubagent> = [];
    for (const subagent of subagents) {
      const displayStatus = orchestrationV2SubagentDisplayStatus(subagent);
      if (!ACTIVE_SUBAGENT_STATUSES.has(displayStatus)) continue;
      const updatedAtMs = DateTime.toEpochMillis(subagent.updatedAt);
      const stall = detectStalled({
        kind: "subagent",
        active: true,
        lastActivityAtMs: updatedAtMs,
        nowMs,
      });
      activeSubagents.push({
        subagentId: subagent.id,
        title: compactAwarenessText(subagent.title ?? subagent.prompt ?? subagent.id, 80),
        status: displayStatus,
        childThreadId: subagent.childThreadId,
        progress: subagent.progress != null ? compactAwarenessText(subagent.progress, 80) : null,
        updatedAt: DateTime.formatIso(subagent.updatedAt),
        idleSec: stall.idleSec,
        stalled: stall.stalled,
        stalledReason: stall.reason,
      });
    }
    activeSubagents.sort(
      (a, b) =>
        Number(b.stalled) - Number(a.stalled) ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        b.subagentId.localeCompare(a.subagentId),
    );

    for (const row of recentTaskRows) {
      const direction = row.from_bot_id === input.botId ? "->" : "<-";
      const peer = compactAwarenessText(
        row.peer_bot_name ?? (row.from_bot_id === input.botId ? row.to_bot_id : row.from_bot_id),
        40,
      );
      const status =
        row.state === "failed"
          ? "failed"
          : row.receipt_status && row.receipt_status.trim().length > 0
            ? row.receipt_status.trim()
            : row.state;
      const detail = row.failure_reason ?? row.receipt_summary ?? `${direction} ${peer}`;
      const failureClass =
        parseBotFailureClass(row.failure_class) ??
        (row.state === "failed" ||
        status === "errored" ||
        status === "timed_out" ||
        status === "silent_failure"
          ? classifyBotFailure({ status, reason: row.failure_reason ?? row.receipt_summary })
          : null);
      recentEvents.push({
        eventId: `delegated_task:${row.id}:${row.state}:${status}`,
        kind: "delegated_task",
        entityId: row.id,
        status,
        ...(failureClass !== null ? { failureClass } : {}),
        summary: compactAwarenessText(`${direction} ${peer}: ${detail}`, 120),
        threadId: row.executor_thread_id,
        occurredAt: row.occurred_at,
      });
    }

    for (const row of recentRunRows) {
      const triggerKind = Option.match(decodeTriggerKind(row.trigger_json), {
        onNone: () => "unknown",
        onSome: (parsed) => parsed.kind,
      });
      const isFailure = row.status !== "succeeded";
      const failureClass = isFailure
        ? (parseBotFailureClass(row.failure_class) ??
          classifyBotFailure({ status: row.status, reason: row.error_reason }))
        : null;
      const detail = isFailure
        ? row.error_reason?.trim() || row.status
        : row.finish_summary?.trim() || row.status;
      recentEvents.push({
        eventId: `background_run:${row.id}:${row.status}`,
        kind: "background_run",
        entityId: row.id,
        status: row.status,
        ...(failureClass !== null ? { failureClass } : {}),
        summary: compactAwarenessText(`trigger=${triggerKind}: ${detail}`, 120),
        threadId: row.thread_id,
        occurredAt: row.ended_at,
      });
    }

    const dedupedEvents = new Map<string, BotAwarenessRecentEvent>();
    for (const event of recentEvents) {
      if (!dedupedEvents.has(event.eventId)) dedupedEvents.set(event.eventId, event);
    }
    const sortedRecentEvents = Array.from(dedupedEvents.values())
      .sort(
        (a, b) => b.occurredAt.localeCompare(a.occurredAt) || b.eventId.localeCompare(a.eventId),
      )
      .slice(0, MAX_RECENT_EVENTS);

    const boardNeedsAction: Array<BotAwarenessBoardItem> = [];
    const boardInProgress: Array<BotAwarenessBoardItem> = [];
    const boardBacklog: Array<BotAwarenessBoardItem> = [];
    const boardDoneToday: Array<BotAwarenessBoardItem> = [];
    let boardStalledCount = 0;

    for (const row of boardRows) {
      if (row.lane === "archived") continue;
      const shell = row.linked_thread_id
        ? (shellsByThreadId.get(row.linked_thread_id) ?? null)
        : null;
      const steps = Option.getOrElse(decodeBoardSteps(row.steps_json), () => []);
      const progressDone = steps.filter((s) => s.status === "completed").length;
      const progressTotal = steps.length;
      const activeStage = formatActiveStepStage(steps);
      const createdAtMs = parseIsoMillis(row.created_at, nowMs);
      const updatedAtMs = shell
        ? DateTime.toEpochMillis(shell.updatedAt)
        : parseIsoMillis(row.updated_at, nowMs);
      let effectiveLane: "backlog" | "needs_action" | "in_progress" | "done" = row.lane;
      let blockerKind = row.blocker_kind;
      let blockerSummary = row.blocker_summary;
      let stalled = row.blocker_kind === "stalled";

      if (effectiveLane === "in_progress" && shell !== null) {
        const pendingRequestKind = shell.pendingRuntimeRequest?.kind ?? null;
        const stall = detectStalled({
          kind: "work_session",
          activeRunId: shell.activeRunId,
          status: shell.status,
          pendingRequestKind,
          updatedAtMs,
          nowMs,
        });
        if (pendingRequestKind !== null) {
          effectiveLane = "needs_action";
          blockerKind =
            pendingRequestKind === "permission" ||
            pendingRequestKind === "command" ||
            pendingRequestKind === "file-change"
              ? "approval"
              : "decision";
          blockerSummary = blockerSummary ?? `waiting:${pendingRequestKind}`;
          stalled = true;
        } else if (stall.stalled) {
          effectiveLane = "needs_action";
          blockerKind = blockerKind ?? "stalled";
          blockerSummary = blockerSummary ?? "no_progress";
          stalled = true;
        }
      }
      if (stalled) boardStalledCount += 1;

      const contextUsagePct =
        row.linked_thread_id != null
          ? (contextUsagePctByThreadId.get(row.linked_thread_id) ?? null)
          : null;
      const contextHigh = effectiveLane === "in_progress" && isContextHigh(contextUsagePct);

      const mapped: BotAwarenessBoardItem = {
        id: row.id,
        title: compactAwarenessText(row.title, 80),
        lane: effectiveLane,
        priority: row.priority,
        projectName: row.project_id ?? (shell?.projectId ? String(shell.projectId) : null),
        blockerKind,
        blockerSummary: blockerSummary ? compactAwarenessText(blockerSummary, 80) : null,
        progressDone,
        progressTotal,
        ...(activeStage !== null ? { activeStage } : {}),
        activityLabel: shell?.activityLabel ? compactAwarenessText(shell.activityLabel, 60) : null,
        linkedThreadId: row.linked_thread_id,
        elapsedSec: Math.max(0, Math.floor((nowMs - createdAtMs) / 1000)),
        stalled,
        ...(contextUsagePct !== null ? { contextUsagePct } : {}),
        ...(contextHigh ? { contextHigh: true } : {}),
      };
      if (effectiveLane === "needs_action") boardNeedsAction.push(mapped);
      else if (effectiveLane === "in_progress") boardInProgress.push(mapped);
      else if (effectiveLane === "backlog") boardBacklog.push(mapped);
      else boardDoneToday.push(mapped);
    }

    const hasBoardContent =
      boardNeedsAction.length > 0 ||
      boardInProgress.length > 0 ||
      boardBacklog.length > 0 ||
      boardDoneToday.length > 0;
    const boardSummary: BotAwarenessBoardSummary | undefined = hasBoardContent
      ? {
          counts: {
            needsAction: boardNeedsAction.length,
            inProgress: boardInProgress.length,
            backlog: boardBacklog.length,
            doneToday: boardDoneToday.length,
            stalled: boardStalledCount,
          },
          needsAction: boardNeedsAction.slice(0, MAX_BOARD_NEEDS_ACTION),
          inProgress: boardInProgress.slice(0, MAX_BOARD_IN_PROGRESS),
          backlog: boardBacklog.slice(0, MAX_BOARD_BACKLOG),
          recentDone: boardDoneToday.slice(0, 2),
        }
      : undefined;

    return {
      ...baseSnapshot,
      activeDelegatedTasks: activeDelegatedTasks.slice(0, MAX_ACTIVE_DELEGATED_TASKS),
      activeWorkSessions: activeWorkSessions.slice(0, MAX_ACTIVE_WORK_SESSIONS),
      activeBackgroundRuns: activeBackgroundRuns.slice(0, MAX_ACTIVE_BACKGROUND_RUNS),
      activeSubagents: activeSubagents.slice(0, MAX_ACTIVE_SUBAGENTS),
      recentEvents: sortedRecentEvents,
      ...(boardSummary !== undefined ? { board: boardSummary } : {}),
    } satisfies BotLiveAwarenessSnapshot;
  });

  const renderForTurn = Effect.fn("BotAwarenessService.renderForTurn")(function* (
    input: BotAwarenessTurnInput,
  ) {
    const cursor = yield* store.readCursor(input.threadId);
    const compactionChanged =
      input.latestCompactionItemId !== null &&
      (cursor === null
        ? input.ordinal > 1
        : cursor.lastCompactionItemId !== input.latestCompactionItemId);
    const shouldReanchor =
      input.ordinal === 1 ||
      input.forceSnapshot === true ||
      cursor === null ||
      cursor.botId !== input.botId ||
      cursor.providerThreadId !== input.providerThreadId ||
      cursor.lastCompactionItemId !== input.latestCompactionItemId;

    const snapshot = yield* collectSnapshot({
      botId: input.botId,
      threadId: input.threadId,
      probeForActivity: cursor === null || !hasActivity(cursor.snapshot),
      ...(shouldReanchor ? {} : { recentSinceIso: cursor.lastEventAt }),
    });

    const nextLastEventAt = snapshot.recentEvents.reduce(
      (latest, event) => (event.occurredAt > latest ? event.occurredAt : latest),
      snapshot.capturedAt,
    );

    if (shouldReanchor) {
      const text = renderAwarenessSnapshot(snapshot, DEFAULT_SNAPSHOT_BUDGET_CHARS);
      yield* store.saveCursor({
        threadId: input.threadId,
        botId: input.botId,
        providerThreadId: input.providerThreadId,
        lastCompactionItemId: input.latestCompactionItemId,
        snapshot,
        lastEventAt: nextLastEventAt,
        updatedAt: snapshot.capturedAt,
      });
      return {
        mode: "snapshot",
        text,
        reanchored: true,
        ...(compactionChanged ? { compactionReanchored: true } : {}),
      } satisfies BotAwarenessTurnResult;
    }

    const previous = cursor.snapshot;
    const memoryChanged = previous.hotMemoryRevision !== snapshot.hotMemoryRevision;
    if (
      !memoryChanged &&
      !hasActivity(previous) &&
      !hasActivity(snapshot) &&
      previous.autonomyMode === snapshot.autonomyMode &&
      previous.counts.openCommitments === snapshot.counts.openCommitments &&
      previous.counts.pendingInbox === snapshot.counts.pendingInbox &&
      previous.counts.openUserTodos === snapshot.counts.openUserTodos
    ) {
      return { mode: "noop", text: undefined, reanchored: false } satisfies BotAwarenessTurnResult;
    }
    const delta = computeAwarenessDelta(cursor.snapshot, snapshot, snapshot.recentEvents);
    const text = renderAwarenessDelta(delta, DEFAULT_DELTA_BUDGET_CHARS);
    const todosChanged = delta.counts?.openUserTodos !== undefined;
    if (text === undefined && !memoryChanged && !todosChanged) {
      return {
        mode: "noop",
        text: undefined,
        reanchored: false,
      } satisfies BotAwarenessTurnResult;
    }

    // Preserve same-timestamp seen event ids so an immediate next turn never re-emits them.
    const carriedEvents = new Map<string, BotAwarenessRecentEvent>();
    for (const event of delta.recentEvents) carriedEvents.set(event.eventId, event);
    for (const event of cursor.snapshot.recentEvents) {
      if (event.occurredAt >= nextLastEventAt && !carriedEvents.has(event.eventId)) {
        carriedEvents.set(event.eventId, event);
      }
    }
    const storedSnapshot: BotLiveAwarenessSnapshot = {
      ...snapshot,
      recentEvents: Array.from(carriedEvents.values())
        .sort(
          (a, b) => b.occurredAt.localeCompare(a.occurredAt) || b.eventId.localeCompare(a.eventId),
        )
        .slice(0, MAX_RECENT_EVENTS),
    };

    yield* store.saveCursor({
      threadId: input.threadId,
      botId: input.botId,
      providerThreadId: input.providerThreadId,
      lastCompactionItemId: input.latestCompactionItemId,
      snapshot: storedSnapshot,
      lastEventAt: nextLastEventAt,
      updatedAt: snapshot.capturedAt,
    });

    return {
      mode: text === undefined ? "noop" : "delta",
      text,
      reanchored: false,
      ...(memoryChanged ? { memoryChanged: true } : {}),
      ...(todosChanged ? { todosChanged: true } : {}),
    } satisfies BotAwarenessTurnResult;
  });

  const clearCursor = Effect.fn("BotAwarenessService.clearCursor")(function* (threadId: ThreadId) {
    yield* store.clearCursor(threadId);
  });

  return BotAwarenessService.of({
    collectSnapshot,
    renderForTurn,
    clearCursor,
  });
});

export const layer = Layer.effect(BotAwarenessService, make).pipe(
  Layer.provide(BotAwarenessStore.layer),
);
