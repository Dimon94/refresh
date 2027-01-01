import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  BotAutonomyMode,
  BotBoardBlockerKind,
  BotBoardItemId,
  BotBoardItemKind,
  BotBoardLane,
  BotBoardPriority,
  BotBoardStep,
  BotGateVerdict,
  BotNotFoundError,
  BotRunId,
  BotValidationError,
  DEFAULT_BOT_AUTONOMY_MODE,
  TaskReportArtifact,
  type BotBoardApproveInput,
  type BotBoardArchiveInput,
  type BotBoardCounts,
  type BotBoardCreateInput,
  type BotBoardDismissInput,
  type BotBoardItem,
  type BotBoardMoveInput,
  type BotBoardRestoreInput,
  type BotBoardSnapshot,
  type BotBoardStepInput,
  type BotBoardUpdateInput,
  type BotId,
} from "@t3tools/contracts/bots";
import type {
  OrchestrationV2PlanArtifact,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as BotDatabase from "../BotDatabase.ts";
import { extractContextUsagePct, isContextHigh } from "../awareness/contextUsage.ts";
import { compactAwarenessText, detectStalled } from "../awareness/diff.ts";
import {
  DEFAULT_DELEGATED_TASK_STALLED_MS,
  DEFAULT_SNAPSHOT_BUDGET_CHARS,
  DEFAULT_WORK_SESSION_STALLED_MS,
} from "../awareness/types.ts";
import { BuiltInDesk, TopicBus } from "../contract/services.ts";
import {
  classifyBotFailure,
  formatFailureSummaryWithClass,
  parseBotFailureClass,
} from "../failureTaxonomy.ts";

const ACTIVE_SESSION_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const TERMINAL_SESSION_STATUSES = new Set(["completed", "failed", "interrupted", "cancelled"]);

const artifactsCodec = Schema.fromJsonString(Schema.Array(TaskReportArtifact));
const stepsCodec = Schema.fromJsonString(Schema.Array(BotBoardStep));
const encodeArtifacts = Schema.encodeSync(artifactsCodec);
const decodeArtifacts = Schema.decodeUnknownOption(artifactsCodec);
const encodeSteps = Schema.encodeSync(stepsCodec);
const decodeSteps = Schema.decodeUnknownOption(stepsCodec);
const decodeThreadId = Schema.decodeUnknownOption(ThreadId);
const decodeProjectId = Schema.decodeUnknownOption(ProjectId);
const decodeAutonomyMode = Schema.decodeUnknownOption(BotAutonomyMode);
const MANUAL_APPROVAL_PREFIX = "Manual mode approval required:";
const SUPERVISED_SIGNOFF_PREFIX = "Supervised sign-off required:";
const decodeTriggerKind = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ kind: Schema.String })),
);
const decodeGateReportMeta = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      gateVerdict: Schema.optionalKey(BotGateVerdict),
      summary: Schema.optionalKey(Schema.String),
    }),
  ),
);
const decodeInboxPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      title: Schema.String,
      detail: Schema.optionalKey(Schema.String),
      proposedAction: Schema.optionalKey(Schema.String),
    }),
  ),
);

const isoFromMillis = (ms: number) => IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(ms)));

function parseIsoMillis(value: string | null | undefined, fallbackMs: number): number {
  if (value == null) return fallbackMs;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : fallbackMs;
}

function startOfUtcDayMillis(nowMs: number): number {
  const parts = DateTime.toPartsUtc(DateTime.makeUnsafe(nowMs));
  return DateTime.toEpochMillis(
    DateTime.makeUnsafe({
      year: parts.year,
      month: parts.month,
      day: parts.day,
    }),
  );
}

function blockerKindForPendingRequest(kind: string): BotBoardBlockerKind {
  return kind === "permission" || kind === "command" || kind === "file-change"
    ? "approval"
    : "decision";
}

function formatShortDuration(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  if (clamped < 60) return `${clamped}s`;
  const minutes = Math.floor(clamped / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem === 0 ? `${hours}h` : `${hours}h${rem}m`;
}

function normalizeSteps(
  inputs: ReadonlyArray<BotBoardStepInput> | undefined,
): readonly BotBoardStep[] {
  if (!inputs || inputs.length === 0) return [];
  return inputs.slice(0, 24).map((step, index) => {
    const parallelGroup = step.parallelGroup?.trim();
    const stageSkill = step.stageSkill?.trim();
    return {
      id: step.id ?? `step-${index + 1}`,
      text: step.text,
      status: step.status ?? "pending",
      ...(parallelGroup ? { parallelGroup } : {}),
      ...(stageSkill ? { stageSkill } : {}),
    };
  });
}

function formatBoardItemActiveStage(steps: ReadonlyArray<BotBoardStep>): string | null {
  const target =
    steps.find((step) => step.status === "running" && (step.parallelGroup || step.stageSkill)) ??
    steps.find((step) => step.status === "pending" && (step.parallelGroup || step.stageSkill));
  if (!target) return null;
  const parts = [target.parallelGroup?.trim(), target.stageSkill?.trim()].filter(
    (part): part is string => Boolean(part && part.length > 0),
  );
  return parts.length > 0 ? compactAwarenessText(parts.join("/"), 40) : null;
}

function extractPlanSteps(
  plans: ReadonlyArray<OrchestrationV2PlanArtifact>,
): readonly BotBoardStep[] {
  for (let i = plans.length - 1; i >= 0; i -= 1) {
    const plan = plans[i];
    if (plan?.kind === "todo_list" && plan.steps.length > 0) {
      return plan.steps.slice(0, 24).map((step) => ({
        id: step.id,
        text: step.text,
        status: step.status,
      }));
    }
  }
  return [];
}

interface BoardRow {
  readonly id: string;
  readonly bot_id: BotId;
  readonly parent_item_id: string | null;
  readonly kind: BotBoardItemKind;
  readonly title: string;
  readonly project_id: string | null;
  readonly branch: string | null;
  readonly lane: BotBoardLane;
  readonly priority: BotBoardPriority;
  readonly blocker_kind: BotBoardBlockerKind | null;
  readonly blocker_summary: string | null;
  readonly outcome_summary: string | null;
  readonly artifacts_json: string;
  readonly steps_json: string;
  readonly linked_thread_id: string | null;
  readonly linked_delegated_task_id: string | null;
  readonly linked_run_id: string | null;
  readonly linked_commitment_id: string | null;
  readonly linked_inbox_id: string | null;
  readonly linked_todo_id: string | null;
  readonly dedupe_key: string | null;
  readonly created_by: "user" | "bot" | "system";
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
  readonly archived_at: string | null;
}

interface DelegatedRow {
  readonly id: string;
  readonly from_bot_id: BotId;
  readonly to_bot_id: BotId;
  readonly run_id: BotRunId;
  readonly text: string;
  readonly state: "running" | "pending" | "delivered" | "failed" | "closed";
  readonly receipt_status: string | null;
  readonly receipt_summary: string | null;
  readonly report_json: string | null;
  readonly failure_reason: string | null;
  readonly failure_class: string | null;
  readonly created_at: string;
  readonly completed_at: string | null;
  readonly peer_bot_name: string | null;
  readonly executor_thread_id: string | null;
}

interface RunRow {
  readonly id: BotRunId;
  readonly trigger_json: string;
  readonly input: string | null;
  readonly thread_id: string | null;
  readonly started_at: string;
  readonly ended_at: string | null;
  readonly status: string;
  readonly finish_summary: string | null;
  readonly finish_report_json: string | null;
  readonly error_reason: string | null;
  readonly failure_class: string | null;
}

interface ThreadLinkRow {
  readonly thread_id: string;
  readonly relation: "launched" | "handed_to";
  readonly at: string;
}

interface InboxRow {
  readonly id: string;
  readonly payload_json: string;
  readonly created_at: string;
}

interface CommitmentRow {
  readonly id: string;
  readonly criteria: string;
  readonly execution_thread_id: string | null;
  readonly created_at: number;
  readonly status: string;
}

function renderBoardSummaryText(
  items: ReadonlyArray<BotBoardItem>,
  counts: BotBoardCounts,
  capturedAt: string,
  budgetChars = DEFAULT_SNAPSHOT_BUDGET_CHARS,
): string {
  const header = `[Dispatch Board @ ${capturedAt}] needs_action=${counts.needsAction} | in_progress=${counts.inProgress}${counts.stalled > 0 ? ` (${counts.stalled} stalled)` : ""} | backlog=${counts.backlog} | done_today=${counts.doneToday}`;
  const lines: Array<string> = [header];

  const needsAction = items.filter((item) => item.lane === "needs_action").slice(0, 6);
  if (needsAction.length > 0) {
    lines.push("Needs Action:");
    for (const item of needsAction) {
      const kind = item.blockerKind ?? (item.stalled ? "stalled" : "decision");
      const parts = [
        `- #${item.id} [${kind}] "${compactAwarenessText(item.title, 64)}"`,
        ...(item.projectName ? [`repo=${compactAwarenessText(item.projectName, 24)}`] : []),
        ...(item.blockerSummary ? [`reason=${compactAwarenessText(item.blockerSummary, 60)}`] : []),
        ...(item.linkedThreadId ? [`thread=${item.linkedThreadId}`] : []),
        `wait=${formatShortDuration(item.idleSec || item.elapsedSec)}`,
      ];
      lines.push(parts.join(" "));
    }
  }

  const inProgress = items.filter((item) => item.lane === "in_progress").slice(0, 8);
  if (inProgress.length > 0) {
    lines.push("In Progress:");
    for (const item of inProgress) {
      const progress = item.progressTotal > 0 ? `[${item.progressDone}/${item.progressTotal}]` : "";
      const activeStage = formatBoardItemActiveStage(item.steps);
      const parts = [
        `- #${item.id}${progress ? ` ${progress}` : ""} "${compactAwarenessText(item.title, 64)}"`,
        ...(item.projectName ? [`repo=${compactAwarenessText(item.projectName, 24)}`] : []),
        ...(activeStage ? [`stage=${activeStage}`] : []),
        ...(item.activityLabel
          ? [`step=${compactAwarenessText(item.activityLabel, 48)}`]
          : item.activityPhase
            ? [`phase=${item.activityPhase}`]
            : []),
        ...(item.contextHigh === true
          ? [
              item.contextUsagePct != null
                ? `[context_high:${item.contextUsagePct}%]`
                : "[context_high]",
            ]
          : []),
        `elapsed=${formatShortDuration(item.elapsedSec)}`,
        ...(item.linkedThreadId ? [`thread=${item.linkedThreadId}`] : []),
      ];
      lines.push(parts.join(" "));
    }
  }

  const backlog = items.filter((item) => item.lane === "backlog");
  if (backlog.length > 0) {
    const topBacklog = backlog.slice(0, 4);
    const summaryParts = topBacklog.map(
      (item) =>
        `#${item.id} [P${item.priority}${item.projectName ? ` ${compactAwarenessText(item.projectName, 18)}` : ""}] "${compactAwarenessText(item.title, 44)}"`,
    );
    const overflow =
      backlog.length > topBacklog.length
        ? ` (+${backlog.length - topBacklog.length} via board_list)`
        : "";
    lines.push(`Backlog: ${summaryParts.join(" · ")}${overflow}`);
  }

  const joined = lines.join("\n");
  if (joined.length <= budgetChars) return joined;
  return `${joined.slice(0, Math.max(1, budgetChars - 1)).trimEnd()}…`;
}

export interface BotBoardListFilter {
  readonly lane?: BotBoardLane;
  readonly projectId?: ProjectId;
  readonly kind?: BotBoardItemKind;
  readonly query?: string;
  readonly includeDoneSince?: IsoDateTime;
  readonly includeArchived?: boolean;
  readonly limit?: number;
}

export class BotBoardService extends Context.Service<
  BotBoardService,
  {
    readonly snapshot: (input: {
      readonly botId: BotId;
      readonly includeArchived?: boolean;
    }) => Effect.Effect<BotBoardSnapshot, BotNotFoundError>;
    readonly list: (
      botId: BotId,
      filter?: BotBoardListFilter,
    ) => Effect.Effect<readonly BotBoardItem[], BotNotFoundError>;
    readonly create: (
      input: BotBoardCreateInput,
      createdBy?: "user" | "bot" | "system",
    ) => Effect.Effect<BotBoardItem, BotNotFoundError | BotValidationError>;
    readonly claim: (input: {
      readonly botId: BotId;
      readonly itemId: BotBoardItemId;
      readonly linkedThreadId?: ThreadId;
      readonly linkedDelegatedTaskId?: string;
      readonly linkedRunId?: BotRunId;
      readonly actor?: "user" | "bot";
    }) => Effect.Effect<BotBoardItem, BotNotFoundError | BotValidationError>;
    readonly update: (
      input: BotBoardUpdateInput,
    ) => Effect.Effect<BotBoardItem, BotNotFoundError | BotValidationError>;
    readonly block: (input: {
      readonly botId: BotId;
      readonly itemId: BotBoardItemId;
      readonly blockerKind: BotBoardBlockerKind;
      readonly reason: string;
      readonly proposedAction?: string;
      readonly emitInbox?: boolean;
    }) => Effect.Effect<BotBoardItem, BotNotFoundError | BotValidationError>;
    readonly unblock: (input: {
      readonly botId: BotId;
      readonly itemId: BotBoardItemId;
      readonly targetLane?: "in_progress" | "backlog";
      readonly resolution?: string;
    }) => Effect.Effect<BotBoardItem, BotNotFoundError | BotValidationError>;
    readonly complete: (input: {
      readonly botId: BotId;
      readonly itemId: BotBoardItemId;
      readonly outcomeSummary?: string;
      readonly artifacts?: ReadonlyArray<TaskReportArtifact>;
      readonly gateVerdict?: BotGateVerdict;
      readonly settleCommitment?: boolean;
      readonly actor?: "user" | "bot";
    }) => Effect.Effect<BotBoardItem, BotNotFoundError | BotValidationError>;
    readonly move: (
      input: BotBoardMoveInput,
    ) => Effect.Effect<BotBoardItem, BotNotFoundError | BotValidationError>;
    readonly approve: (
      input: BotBoardApproveInput,
    ) => Effect.Effect<BotBoardSnapshot, BotNotFoundError | BotValidationError>;
    readonly dismiss: (
      input: BotBoardDismissInput,
    ) => Effect.Effect<BotBoardSnapshot, BotNotFoundError | BotValidationError>;
    readonly archive: (
      input: BotBoardArchiveInput,
    ) => Effect.Effect<BotBoardItem, BotNotFoundError | BotValidationError>;
    readonly restore: (
      input: BotBoardRestoreInput,
    ) => Effect.Effect<BotBoardItem, BotNotFoundError | BotValidationError>;
    readonly subscribe: (input: {
      readonly botId: BotId;
      readonly includeArchived?: boolean;
    }) => Stream.Stream<BotBoardSnapshot, BotNotFoundError>;
  }
>()("t3/bots/board/BotBoardService") {}

const make = Effect.gen(function* () {
  const sql = yield* BotDatabase.BotDatabase;
  const boardChanges = yield* BotDatabase.BotBoardChanges;
  const mailChanges = yield* BotDatabase.BotMailChanges;
  const random = yield* SecureRandom.SecureRandom;
  const projectionStore = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const topicBus = yield* Effect.serviceOption(TopicBus);
  const desk = yield* Effect.serviceOption(BuiltInDesk);

  const notifyChanged = (botId: BotId) =>
    sql.afterCommit(PubSub.publish(boardChanges, botId).pipe(Effect.asVoid));

  const requireBot = Effect.fn("BotBoardService.requireBot")(function* (botId: BotId) {
    const [row] = yield* sql<{ readonly id: BotId; readonly autonomy_mode: string | null }>`
      SELECT id, autonomy_mode FROM bots WHERE id = ${botId} AND status <> 'deleted'
    `.pipe(Effect.orDie);
    if (!row) return yield* new BotNotFoundError({ botId });
    return Option.getOrElse(decodeAutonomyMode(row.autonomy_mode), () => DEFAULT_BOT_AUTONOMY_MODE);
  });

  const emitBoardApprovalInbox = Effect.fn("BotBoardService.emitBoardApprovalInbox")(function* (
    itemId: string,
    title: string,
    reason: string,
    proposedAction: string,
    nowMs: number,
  ) {
    if (Option.isNone(topicBus)) return null;
    const emitted = yield* topicBus.value
      .emit(
        { kind: "host" },
        {
          topic: "refresh.inbox",
          dedupeKey: `board:${itemId}:approval:${nowMs}`,
          payload: {
            title,
            detail: reason,
            basis: `board:${itemId}`,
            proposedAction,
          },
        },
      )
      .pipe(Effect.orElseSucceed(() => null));
    return emitted?.message.id ?? null;
  });

  const requireRow = Effect.fn("BotBoardService.requireRow")(function* (
    botId: BotId,
    itemId: BotBoardItemId,
  ) {
    const [row] = yield* sql<BoardRow>`
      SELECT * FROM bot_board_items WHERE id = ${itemId} AND bot_id = ${botId}
    `.pipe(Effect.orDie);
    if (!row) {
      return yield* new BotValidationError({ message: `Board item ${itemId} was not found.` });
    }
    return row;
  });

  const rowToItem = (
    row: BoardRow,
    nowMs: number,
    shellsByThreadId: ReadonlyMap<string, OrchestrationV2ThreadShell | null>,
    plansByThreadId: ReadonlyMap<string, readonly BotBoardStep[]>,
    contextUsagePctByThreadId: ReadonlyMap<string, number | null> = new Map(),
  ): BotBoardItem => {
    const shell = row.linked_thread_id
      ? (shellsByThreadId.get(row.linked_thread_id) ?? null)
      : null;
    const rawSteps = Option.getOrElse(decodeSteps(row.steps_json), () => []);
    const livePlanSteps = row.linked_thread_id
      ? (plansByThreadId.get(row.linked_thread_id) ?? [])
      : [];
    const steps = livePlanSteps.length > 0 ? livePlanSteps : rawSteps;
    const progressDone = steps.filter((step) => step.status === "completed").length;
    const progressTotal = steps.length;
    const artifacts = Option.getOrElse(decodeArtifacts(row.artifacts_json), () => []);

    const createdAtMs = parseIsoMillis(row.created_at, nowMs);
    const updatedAtMs = shell
      ? DateTime.toEpochMillis(shell.updatedAt)
      : parseIsoMillis(row.updated_at, nowMs);
    const elapsedSec = Math.max(0, Math.floor((nowMs - createdAtMs) / 1000));
    const pendingRequestKind = shell?.pendingRuntimeRequest?.kind ?? null;

    let lane: BotBoardLane = row.lane;
    let blockerKind: BotBoardBlockerKind | null = row.blocker_kind;
    let blockerSummary: string | null = row.blocker_summary;
    let stalled = row.blocker_kind === "stalled";
    let idleSec = Math.max(0, Math.floor((nowMs - updatedAtMs) / 1000));

    if (lane === "in_progress" && shell !== null) {
      const stall = detectStalled({
        kind: "work_session",
        activeRunId: shell.activeRunId,
        status: shell.status,
        pendingRequestKind,
        updatedAtMs,
        nowMs,
        thresholdMs: DEFAULT_WORK_SESSION_STALLED_MS,
      });
      idleSec = stall.idleSec;
      if (pendingRequestKind !== null) {
        lane = "needs_action";
        blockerKind = blockerKindForPendingRequest(pendingRequestKind);
        blockerSummary = blockerSummary ?? `Waiting for ${pendingRequestKind}`;
        stalled = true;
      } else if (stall.stalled) {
        lane = "needs_action";
        blockerKind = blockerKind ?? "stalled";
        blockerSummary = blockerSummary ?? `No progress for ${formatShortDuration(stall.idleSec)}`;
        stalled = true;
      } else if (shell.lastError != null) {
        lane = "needs_action";
        blockerKind = "error";
        blockerSummary = blockerSummary ?? compactAwarenessText(shell.lastError, 160);
      }
    }

    const resolvedProjectId =
      row.project_id !== null
        ? Option.getOrNull(decodeProjectId(row.project_id))
        : (shell?.projectId ?? null);
    const resolvedBranch = row.branch ?? shell?.branch ?? null;
    const resolvedThreadId =
      row.linked_thread_id !== null ? Option.getOrNull(decodeThreadId(row.linked_thread_id)) : null;

    const contextUsagePct =
      row.linked_thread_id != null
        ? (contextUsagePctByThreadId.get(row.linked_thread_id) ?? null)
        : null;
    const contextHigh = lane === "in_progress" && isContextHigh(contextUsagePct);

    return {
      id: BotBoardItemId.make(row.id),
      botId: row.bot_id,
      parentItemId: row.parent_item_id ? BotBoardItemId.make(row.parent_item_id) : null,
      kind: row.kind,
      source: "explicit",
      readOnly: false,
      title: row.title,
      projectId: resolvedProjectId,
      projectName: resolvedProjectId ? String(resolvedProjectId) : null,
      branch: resolvedBranch,
      lane,
      priority: row.priority,
      blockerKind,
      blockerSummary,
      outcomeSummary: row.outcome_summary,
      artifacts,
      steps,
      progressDone: NonNegativeInt.make(progressDone),
      progressTotal: NonNegativeInt.make(progressTotal),
      activityPhase: shell?.activityPhase ?? null,
      activityLabel:
        shell?.activityLabel != null ? compactAwarenessText(shell.activityLabel, 96) : null,
      executorLabel: row.linked_delegated_task_id
        ? "delegated_task"
        : row.linked_run_id
          ? "background_run"
          : resolvedThreadId
            ? "session"
            : null,
      linkedThreadId: resolvedThreadId,
      linkedDelegatedTaskId: row.linked_delegated_task_id,
      linkedRunId: row.linked_run_id ? BotRunId.make(row.linked_run_id) : null,
      linkedCommitmentId: row.linked_commitment_id,
      linkedInboxId: row.linked_inbox_id,
      linkedTodoId: row.linked_todo_id,
      elapsedSec: NonNegativeInt.make(elapsedSec),
      idleSec: NonNegativeInt.make(idleSec),
      stalled,
      ...(contextUsagePct !== null
        ? { contextUsagePct: NonNegativeInt.make(contextUsagePct) }
        : {}),
      ...(contextHigh ? { contextHigh: true } : {}),
      createdBy: row.created_by,
      createdAt: IsoDateTime.make(row.created_at),
      updatedAt: IsoDateTime.make(row.updated_at),
      completedAt: row.completed_at ? IsoDateTime.make(row.completed_at) : null,
      archivedAt: row.archived_at ? IsoDateTime.make(row.archived_at) : null,
    };
  };

  const projectBoard = Effect.fn("BotBoardService.projectBoard")(function* (input: {
    readonly botId: BotId;
    readonly includeArchived?: boolean;
  }) {
    yield* requireBot(input.botId);
    const nowMs = yield* Clock.currentTimeMillis;
    const capturedAt = isoFromMillis(nowMs);
    const todayStartMs = startOfUtcDayMillis(nowMs);
    const todayStartIso = isoFromMillis(todayStartMs);

    const [explicitRows, delegatedRows, runRows, threadLinks, inboxRows, commitmentRows] =
      yield* Effect.all(
        [
          sql<BoardRow>`
          SELECT * FROM bot_board_items
          WHERE bot_id = ${input.botId}
            AND (${input.includeArchived === true ? 1 : 0} = 1 OR lane <> 'archived')
          ORDER BY priority ASC, updated_at DESC, id DESC
          LIMIT 200
        `.pipe(Effect.orDie),
          sql<DelegatedRow>`
          SELECT
            t.id, t.from_bot_id, t.to_bot_id, t.run_id, t.text, t.state,
            t.receipt_status, t.receipt_summary, t.report_json, t.failure_reason, t.failure_class,
            t.created_at, t.completed_at,
            peer.name AS peer_bot_name,
            r.thread_id AS executor_thread_id
          FROM delegated_tasks t
          LEFT JOIN bots peer
            ON peer.id = CASE WHEN t.from_bot_id = ${input.botId} THEN t.to_bot_id ELSE t.from_bot_id END
          LEFT JOIN bot_runs r ON r.id = t.run_id
          WHERE (t.from_bot_id = ${input.botId} OR t.to_bot_id = ${input.botId})
            AND (
              t.state IN ('running', 'pending', 'failed')
              OR (t.state IN ('delivered', 'closed') AND COALESCE(t.completed_at, t.created_at) >= ${todayStartIso})
            )
          ORDER BY t.created_at DESC
          LIMIT 40
        `.pipe(Effect.orDie),
          sql<RunRow>`
          SELECT id, trigger_json, input, thread_id, started_at, ended_at, status,
            finish_summary, finish_report_json, error_reason, failure_class
          FROM bot_runs
          WHERE bot_id = ${input.botId}
            AND (
              status = 'running'
              OR (status IN ('errored', 'timed_out', 'silent_failure', 'succeeded') AND COALESCE(ended_at, started_at) >= ${todayStartIso})
            )
          ORDER BY started_at DESC
          LIMIT 30
        `.pipe(Effect.orDie),
          sql<ThreadLinkRow>`
          SELECT thread_id, relation, at
          FROM bot_thread_links
          WHERE bot_id = ${input.botId}
            AND relation IN ('launched', 'handed_to')
          ORDER BY at DESC, thread_id DESC
          LIMIT 40
        `.pipe(Effect.orDie),
          sql<InboxRow>`
          SELECT m.id, m.payload_json, m.created_at
          FROM topic_messages m
          WHERE m.topic = 'refresh.inbox'
            AND NOT EXISTS (SELECT 1 FROM desk_decisions d WHERE d.message_id = m.id)
            AND (
              (json_extract(m.source_json, '$.kind') = 'bot_run' AND json_extract(m.source_json, '$.botId') = ${input.botId})
              OR EXISTS (SELECT 1 FROM bot_commitments c WHERE c.bot_id = ${input.botId} AND c.inbox_id = m.id)
              OR EXISTS (SELECT 1 FROM bot_board_items b WHERE b.bot_id = ${input.botId} AND b.linked_inbox_id = m.id)
            )
          ORDER BY m.seq DESC
          LIMIT 24
        `.pipe(Effect.orDie),
          sql<CommitmentRow>`
          SELECT id, criteria, execution_thread_id, created_at, status
          FROM bot_commitments
          WHERE bot_id = ${input.botId} AND status = 'open'
          ORDER BY next_due_at ASC
          LIMIT 20
        `.pipe(Effect.orDie),
        ],
        { concurrency: "unbounded" },
      );

    const candidateThreadIds = new Map<string, ThreadId>();
    const addCandidateThread = (raw: string | null) => {
      if (raw === null || candidateThreadIds.has(raw)) return;
      const decoded = decodeThreadId(raw);
      if (Option.isSome(decoded)) candidateThreadIds.set(raw, decoded.value);
    };
    for (const row of explicitRows) addCandidateThread(row.linked_thread_id);
    for (const row of delegatedRows) addCandidateThread(row.executor_thread_id);
    for (const row of runRows) addCandidateThread(row.thread_id);
    for (const row of threadLinks) addCandidateThread(row.thread_id);
    for (const row of commitmentRows) addCandidateThread(row.execution_thread_id);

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

    const activeThreadIdsForPlans = Array.from(shellsByThreadId.entries())
      .filter(
        ([, shell]) => shell !== null && shell.deletedAt === null && shell.archivedAt === null,
      )
      .map(([tid]) => tid as ThreadId);

    const recordEntries = Option.isSome(projectionStore)
      ? yield* Effect.forEach(
          activeThreadIdsForPlans,
          (tid) =>
            projectionStore.value
              .getThreadRecords(tid, ["plans", "providerThreads", "providerTurns"])
              .pipe(
                Effect.map(
                  (records) =>
                    [
                      tid,
                      extractPlanSteps(records.plans),
                      extractContextUsagePct(shellsByThreadId.get(tid), records),
                    ] as const,
                ),
                Effect.orElseSucceed(() => [tid, [] as readonly BotBoardStep[], null] as const),
              ),
          { concurrency: 8 },
        )
      : [];
    const plansByThreadId = new Map<string, readonly BotBoardStep[]>(
      recordEntries.map(([tid, steps]) => [tid, steps] as const),
    );
    const contextUsagePctByThreadId = new Map<string, number | null>(
      recordEntries.map(([tid, , pct]) => [tid, pct] as const),
    );

    const items: Array<BotBoardItem> = [];
    const seenDelegatedIds = new Set<string>();
    const seenRunIds = new Set<string>();
    const seenThreadIds = new Set<string>();
    const seenInboxIds = new Set<string>();
    const seenCommitmentIds = new Set<string>();

    for (const row of explicitRows) {
      const item = rowToItem(
        row,
        nowMs,
        shellsByThreadId,
        plansByThreadId,
        contextUsagePctByThreadId,
      );
      items.push(item);
      if (row.linked_delegated_task_id) seenDelegatedIds.add(row.linked_delegated_task_id);
      if (row.linked_run_id) seenRunIds.add(row.linked_run_id);
      if (row.linked_thread_id) seenThreadIds.add(row.linked_thread_id);
      if (row.linked_inbox_id) seenInboxIds.add(row.linked_inbox_id);
      if (row.linked_commitment_id) seenCommitmentIds.add(row.linked_commitment_id);
    }

    // Auto-project undecided inbox escalations
    for (const inbox of inboxRows) {
      if (seenInboxIds.has(inbox.id)) continue;
      seenInboxIds.add(inbox.id);
      const parsed = Option.getOrNull(decodeInboxPayload(inbox.payload_json));
      const createdAtMs = parseIsoMillis(inbox.created_at, nowMs);
      const elapsedSec = Math.max(0, Math.floor((nowMs - createdAtMs) / 1000));
      items.push({
        id: BotBoardItemId.make(`inbox:${inbox.id}`),
        botId: input.botId,
        parentItemId: null,
        kind: "dispatch",
        source: "inbox",
        readOnly: false,
        title: compactAwarenessText(parsed?.title ?? "Inbox decision required", 160),
        projectId: null,
        projectName: null,
        branch: null,
        lane: "needs_action",
        priority: 0,
        blockerKind: "decision",
        blockerSummary: parsed?.proposedAction
          ? compactAwarenessText(parsed.proposedAction, 160)
          : parsed?.detail
            ? compactAwarenessText(parsed.detail, 160)
            : null,
        outcomeSummary: null,
        artifacts: [],
        steps: [],
        progressDone: NonNegativeInt.make(0),
        progressTotal: NonNegativeInt.make(0),
        activityPhase: null,
        activityLabel: null,
        executorLabel: "Inbox",
        linkedThreadId: null,
        linkedDelegatedTaskId: null,
        linkedRunId: null,
        linkedCommitmentId: null,
        linkedInboxId: inbox.id,
        linkedTodoId: null,
        elapsedSec: NonNegativeInt.make(elapsedSec),
        idleSec: NonNegativeInt.make(elapsedSec),
        stalled: false,
        createdBy: "system",
        createdAt: IsoDateTime.make(inbox.created_at),
        updatedAt: IsoDateTime.make(inbox.created_at),
        completedAt: null,
        archivedAt: null,
      });
    }

    // Auto-project delegated tasks
    for (const task of delegatedRows) {
      if (seenDelegatedIds.has(task.id)) continue;
      seenDelegatedIds.add(task.id);
      seenRunIds.add(task.run_id);
      if (task.executor_thread_id) seenThreadIds.add(task.executor_thread_id);
      const shell = task.executor_thread_id
        ? (shellsByThreadId.get(task.executor_thread_id) ?? null)
        : null;
      const steps = task.executor_thread_id
        ? (plansByThreadId.get(task.executor_thread_id) ?? [])
        : [];
      const startedAtMs = parseIsoMillis(task.created_at, nowMs);
      const lastActivityMs = shell ? DateTime.toEpochMillis(shell.updatedAt) : startedAtMs;
      const pendingRequestKind = shell?.pendingRuntimeRequest?.kind ?? null;
      const isActive = task.state === "running" || task.state === "pending";
      const stall = isActive
        ? detectStalled({
            kind: "delegated_task",
            state: task.state,
            lastActivityAtMs: lastActivityMs,
            pendingRequestKind,
            nowMs,
            thresholdMs: shell
              ? DEFAULT_WORK_SESSION_STALLED_MS
              : DEFAULT_DELEGATED_TASK_STALLED_MS,
          })
        : { stalled: false, reason: null, idleSec: 0 };

      const taskReportMeta =
        task.report_json !== null
          ? Option.getOrUndefined(decodeGateReportMeta(task.report_json))
          : undefined;
      const taskFailureClass =
        parseBotFailureClass(task.failure_class) ??
        (taskReportMeta?.gateVerdict === "block"
          ? "quality_rejected"
          : task.state === "failed"
            ? classifyBotFailure({
                status: task.receipt_status ?? task.state,
                reason: task.failure_reason ?? task.receipt_summary,
              })
            : null);

      let lane: BotBoardLane = "in_progress";
      let blockerKind: BotBoardBlockerKind | null = null;
      let blockerSummary: string | null = null;
      if (taskReportMeta?.gateVerdict === "block" || taskFailureClass === "quality_rejected") {
        lane = "needs_action";
        blockerKind = "review_rejected";
        blockerSummary = formatFailureSummaryWithClass(
          "quality_rejected",
          taskReportMeta?.summary ??
            task.receipt_summary ??
            task.failure_reason ??
            "Review blocked",
        );
      } else if (task.state === "failed") {
        lane = "needs_action";
        blockerKind = "error";
        blockerSummary = formatFailureSummaryWithClass(
          taskFailureClass,
          task.failure_reason ?? "Delegated task failed",
        );
      } else if (isActive && pendingRequestKind !== null) {
        lane = "needs_action";
        blockerKind = blockerKindForPendingRequest(pendingRequestKind);
        blockerSummary = `Waiting for ${pendingRequestKind}`;
      } else if (isActive && stall.stalled) {
        lane = "needs_action";
        blockerKind = "stalled";
        blockerSummary = `No progress for ${formatShortDuration(stall.idleSec)}`;
      } else if (!isActive) {
        lane = "done";
      }

      const direction = task.from_bot_id === input.botId ? "→" : "←";
      const peer =
        task.peer_bot_name ??
        (task.from_bot_id === input.botId ? task.to_bot_id : task.from_bot_id);
      const resolvedThreadId = task.executor_thread_id
        ? Option.getOrNull(decodeThreadId(task.executor_thread_id))
        : null;
      items.push({
        id: BotBoardItemId.make(`task:${task.id}`),
        botId: input.botId,
        parentItemId: null,
        kind: "dispatch",
        source: "delegated_task",
        readOnly: true,
        title: compactAwarenessText(task.text, 140),
        projectId: shell?.projectId ?? null,
        projectName: shell?.projectId ? String(shell.projectId) : null,
        branch: shell?.branch ?? null,
        lane,
        priority: 1,
        blockerKind,
        blockerSummary,
        outcomeSummary: task.receipt_summary,
        artifacts: [],
        steps,
        progressDone: NonNegativeInt.make(steps.filter((s) => s.status === "completed").length),
        progressTotal: NonNegativeInt.make(steps.length),
        activityPhase: shell?.activityPhase ?? null,
        activityLabel: shell?.activityLabel ? compactAwarenessText(shell.activityLabel, 96) : null,
        executorLabel: `${direction} ${peer}`,
        linkedThreadId: resolvedThreadId,
        linkedDelegatedTaskId: task.id,
        linkedRunId: task.run_id,
        linkedCommitmentId: null,
        linkedInboxId: null,
        linkedTodoId: null,
        elapsedSec: NonNegativeInt.make(Math.max(0, Math.floor((nowMs - startedAtMs) / 1000))),
        idleSec: NonNegativeInt.make(stall.idleSec),
        stalled: stall.stalled,
        createdBy: "system",
        createdAt: IsoDateTime.make(task.created_at),
        updatedAt: IsoDateTime.make(task.completed_at ?? task.created_at),
        completedAt: task.completed_at ? IsoDateTime.make(task.completed_at) : null,
        archivedAt: null,
      });
    }

    // Auto-project active / today's background runs
    let latestSucceededRunMs = -1;
    for (const run of runRows) {
      if (run.status === "succeeded") {
        const ms = parseIsoMillis(run.ended_at ?? run.started_at, -1);
        if (ms > latestSucceededRunMs) latestSucceededRunMs = ms;
      }
    }
    for (const run of runRows) {
      if (seenRunIds.has(run.id)) continue;
      seenRunIds.add(run.id);
      if (run.thread_id) seenThreadIds.add(run.thread_id);
      const shell = run.thread_id ? (shellsByThreadId.get(run.thread_id) ?? null) : null;
      const steps = run.thread_id ? (plansByThreadId.get(run.thread_id) ?? []) : [];
      const triggerKind = Option.match(decodeTriggerKind(run.trigger_json), {
        onNone: () => "run",
        onSome: (v) => v.kind,
      });
      const startedAtMs = parseIsoMillis(run.started_at, nowMs);
      const endedAtMs = parseIsoMillis(run.ended_at ?? run.started_at, startedAtMs);
      const isRunning = run.status === "running";
      const isFailed =
        run.status === "errored" || run.status === "timed_out" || run.status === "silent_failure";
      // A failed run already superseded by a newer successful run should not stay stuck in needs_action.
      if (isFailed && latestSucceededRunMs > endedAtMs) continue;
      const runReportMeta =
        run.finish_report_json !== null
          ? Option.getOrUndefined(decodeGateReportMeta(run.finish_report_json))
          : undefined;
      const runGateBlocked = runReportMeta?.gateVerdict === "block";
      const runFailureClass =
        parseBotFailureClass(run.failure_class) ??
        (runGateBlocked
          ? "quality_rejected"
          : isFailed
            ? classifyBotFailure({ status: run.status, reason: run.error_reason })
            : null);
      const lane: BotBoardLane =
        isFailed || runGateBlocked ? "needs_action" : isRunning ? "in_progress" : "done";
      const resolvedThreadId = run.thread_id
        ? Option.getOrNull(decodeThreadId(run.thread_id))
        : null;
      const title =
        shell?.title?.trim() ||
        (run.input?.trim()
          ? compactAwarenessText(run.input, 120)
          : `Background run (${triggerKind})`);
      const runContextPct =
        run.thread_id != null ? (contextUsagePctByThreadId.get(run.thread_id) ?? null) : null;
      const runContextHigh = lane === "in_progress" && isContextHigh(runContextPct);

      items.push({
        id: BotBoardItemId.make(`run:${run.id}`),
        botId: input.botId,
        parentItemId: null,
        kind: "dispatch",
        source: "background_run",
        readOnly: true,
        title,
        projectId: shell?.projectId ?? null,
        projectName: shell?.projectId ? String(shell.projectId) : null,
        branch: shell?.branch ?? null,
        lane,
        priority: isFailed || runGateBlocked ? 0 : 1,
        blockerKind: runGateBlocked ? "review_rejected" : isFailed ? "error" : null,
        blockerSummary: runGateBlocked
          ? formatFailureSummaryWithClass(
              "quality_rejected",
              run.finish_summary ?? "Blocked by quality gate",
            )
          : isFailed
            ? formatFailureSummaryWithClass(
                runFailureClass,
                run.error_reason ?? `Run ${run.status}`,
              )
            : null,
        outcomeSummary: run.finish_summary,
        artifacts: [],
        steps,
        progressDone: NonNegativeInt.make(steps.filter((s) => s.status === "completed").length),
        progressTotal: NonNegativeInt.make(steps.length),
        activityPhase: shell?.activityPhase ?? null,
        activityLabel: shell?.activityLabel ? compactAwarenessText(shell.activityLabel, 96) : null,
        executorLabel: `run:${triggerKind}`,
        linkedThreadId: resolvedThreadId,
        linkedDelegatedTaskId: null,
        linkedRunId: run.id,
        linkedCommitmentId: null,
        linkedInboxId: null,
        linkedTodoId: null,
        elapsedSec: NonNegativeInt.make(Math.max(0, Math.floor((nowMs - startedAtMs) / 1000))),
        idleSec: NonNegativeInt.make(0),
        stalled: false,
        ...(runContextPct !== null ? { contextUsagePct: NonNegativeInt.make(runContextPct) } : {}),
        ...(runContextHigh ? { contextHigh: true } : {}),
        createdBy: "system",
        createdAt: IsoDateTime.make(run.started_at),
        updatedAt: IsoDateTime.make(run.ended_at ?? run.started_at),
        completedAt: run.ended_at ? IsoDateTime.make(run.ended_at) : null,
        archivedAt: null,
      });
    }

    // Auto-project active/today's launched or handed-to work sessions
    for (const link of threadLinks) {
      if (seenThreadIds.has(link.thread_id)) continue;
      const shell = shellsByThreadId.get(link.thread_id) ?? null;
      if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) continue;
      const isSettled = shell.settledOverride === "settled" || shell.settledAt !== null;
      const isActive =
        !isSettled &&
        (shell.activeRunId !== null ||
          shell.pendingRuntimeRequest !== null ||
          ACTIVE_SESSION_STATUSES.has(shell.status));
      const updatedAtMs = DateTime.toEpochMillis(shell.updatedAt);
      const completedToday =
        !isActive &&
        (TERMINAL_SESSION_STATUSES.has(shell.status) || isSettled) &&
        updatedAtMs >= todayStartMs;
      if (!isActive && !completedToday) continue;

      seenThreadIds.add(link.thread_id);
      const steps = plansByThreadId.get(link.thread_id) ?? [];
      const pendingRequestKind = shell.pendingRuntimeRequest?.kind ?? null;
      const stall = isActive
        ? detectStalled({
            kind: "work_session",
            activeRunId: shell.activeRunId,
            status: shell.status,
            pendingRequestKind,
            updatedAtMs,
            nowMs,
          })
        : { stalled: false, reason: null, idleSec: 0 };

      let lane: BotBoardLane = isActive ? "in_progress" : "done";
      let blockerKind: BotBoardBlockerKind | null = null;
      let blockerSummary: string | null = null;
      if (pendingRequestKind !== null) {
        lane = "needs_action";
        blockerKind = blockerKindForPendingRequest(pendingRequestKind);
        blockerSummary = `Waiting for ${pendingRequestKind}`;
      } else if (shell.lastError != null && isActive) {
        lane = "needs_action";
        blockerKind = "error";
        blockerSummary = compactAwarenessText(shell.lastError, 160);
      } else if (stall.stalled) {
        lane = "needs_action";
        blockerKind = "stalled";
        blockerSummary = `No progress for ${formatShortDuration(stall.idleSec)}`;
      }

      const createdAtMs = DateTime.toEpochMillis(shell.createdAt);
      const sessionContextPct = contextUsagePctByThreadId.get(shell.id) ?? null;
      const sessionContextHigh = lane === "in_progress" && isContextHigh(sessionContextPct);
      items.push({
        id: BotBoardItemId.make(`session:${shell.id}`),
        botId: input.botId,
        parentItemId: null,
        kind: "dispatch",
        source: "work_session",
        readOnly: true,
        title: compactAwarenessText(shell.title || shell.id, 140),
        projectId: shell.projectId,
        projectName: String(shell.projectId),
        branch: shell.branch,
        lane,
        priority: 1,
        blockerKind,
        blockerSummary,
        outcomeSummary: null,
        artifacts: [],
        steps,
        progressDone: NonNegativeInt.make(steps.filter((s) => s.status === "completed").length),
        progressTotal: NonNegativeInt.make(steps.length),
        activityPhase: shell.activityPhase ?? null,
        activityLabel: shell.activityLabel ? compactAwarenessText(shell.activityLabel, 96) : null,
        executorLabel: link.relation === "handed_to" ? "handed_to" : "launched",
        linkedThreadId: shell.id,
        linkedDelegatedTaskId: null,
        linkedRunId: null,
        linkedCommitmentId: null,
        linkedInboxId: null,
        linkedTodoId: null,
        elapsedSec: NonNegativeInt.make(Math.max(0, Math.floor((nowMs - createdAtMs) / 1000))),
        idleSec: NonNegativeInt.make(stall.idleSec),
        stalled: stall.stalled,
        ...(sessionContextPct !== null
          ? { contextUsagePct: NonNegativeInt.make(sessionContextPct) }
          : {}),
        ...(sessionContextHigh ? { contextHigh: true } : {}),
        createdBy: "system",
        createdAt: IsoDateTime.make(DateTime.formatIso(shell.createdAt)),
        updatedAt: IsoDateTime.make(DateTime.formatIso(shell.updatedAt)),
        completedAt: lane === "done" ? IsoDateTime.make(DateTime.formatIso(shell.updatedAt)) : null,
        archivedAt: null,
      });
    }

    // Auto-project open commitments not already represented
    for (const c of commitmentRows) {
      if (seenCommitmentIds.has(c.id)) continue;
      if (c.execution_thread_id && seenThreadIds.has(c.execution_thread_id)) continue;
      seenCommitmentIds.add(c.id);
      const createdAtIso = isoFromMillis(c.created_at);
      const elapsedSec = Math.max(0, Math.floor((nowMs - c.created_at) / 1000));
      const resolvedThreadId = c.execution_thread_id
        ? Option.getOrNull(decodeThreadId(c.execution_thread_id))
        : null;
      items.push({
        id: BotBoardItemId.make(`commitment:${c.id}`),
        botId: input.botId,
        parentItemId: null,
        kind: "outcome",
        source: "commitment",
        readOnly: true,
        title: compactAwarenessText(c.criteria, 140),
        projectId: null,
        projectName: null,
        branch: null,
        lane: resolvedThreadId ? "in_progress" : "backlog",
        priority: 1,
        blockerKind: null,
        blockerSummary: null,
        outcomeSummary: null,
        artifacts: [],
        steps: [],
        progressDone: NonNegativeInt.make(0),
        progressTotal: NonNegativeInt.make(0),
        activityPhase: null,
        activityLabel: null,
        executorLabel: "commitment",
        linkedThreadId: resolvedThreadId,
        linkedDelegatedTaskId: null,
        linkedRunId: null,
        linkedCommitmentId: c.id,
        linkedInboxId: null,
        linkedTodoId: null,
        elapsedSec: NonNegativeInt.make(elapsedSec),
        idleSec: NonNegativeInt.make(0),
        stalled: false,
        createdBy: "bot",
        createdAt: createdAtIso,
        updatedAt: createdAtIso,
        completedAt: null,
        archivedAt: null,
      });
    }

    const counts: BotBoardCounts = {
      backlog: NonNegativeInt.make(items.filter((i) => i.lane === "backlog").length),
      needsAction: NonNegativeInt.make(items.filter((i) => i.lane === "needs_action").length),
      inProgress: NonNegativeInt.make(items.filter((i) => i.lane === "in_progress").length),
      doneToday: NonNegativeInt.make(
        items.filter(
          (i) =>
            i.lane === "done" && parseIsoMillis(i.completedAt ?? i.updatedAt, 0) >= todayStartMs,
        ).length,
      ),
      stalled: NonNegativeInt.make(items.filter((i) => i.stalled).length),
      archived: NonNegativeInt.make(items.filter((i) => i.lane === "archived").length),
    };

    const awarenessSummary = renderBoardSummaryText(
      items,
      counts,
      capturedAt,
      DEFAULT_SNAPSHOT_BUDGET_CHARS,
    );

    return {
      botId: input.botId,
      capturedAt,
      items,
      counts,
      awarenessSummary,
      awarenessMode: items.length > 0 ? "snapshot" : "noop",
      awarenessChars: NonNegativeInt.make(awarenessSummary.length),
      awarenessBudgetChars: PositiveInt.make(DEFAULT_SNAPSHOT_BUDGET_CHARS),
    } satisfies BotBoardSnapshot;
  });

  const list = Effect.fn("BotBoardService.list")(function* (
    botId: BotId,
    filter?: BotBoardListFilter,
  ) {
    const snap = yield* projectBoard({
      botId,
      ...(filter?.includeArchived !== undefined ? { includeArchived: filter.includeArchived } : {}),
    });
    const queryLower = filter?.query?.trim().toLowerCase() ?? "";
    const sinceMs = filter?.includeDoneSince
      ? parseIsoMillis(filter.includeDoneSince, 0)
      : undefined;
    const limit = Math.min(200, Math.max(1, filter?.limit ?? 50));

    return snap.items
      .filter((item) => {
        if (filter?.lane !== undefined && item.lane !== filter.lane) return false;
        if (filter?.projectId !== undefined && item.projectId !== filter.projectId) return false;
        if (filter?.kind !== undefined && item.kind !== filter.kind) return false;
        if (
          sinceMs !== undefined &&
          item.lane === "done" &&
          parseIsoMillis(item.completedAt ?? item.updatedAt, 0) < sinceMs
        ) {
          return false;
        }
        if (queryLower.length > 0) {
          const hay = [
            item.id,
            item.title,
            item.projectName ?? "",
            item.branch ?? "",
            item.blockerSummary ?? "",
            item.activityLabel ?? "",
          ]
            .join(" ")
            .toLowerCase();
          if (!hay.includes(queryLower)) return false;
        }
        return true;
      })
      .slice(0, limit);
  });

  const readOneItem = Effect.fn("BotBoardService.readOneItem")(function* (
    botId: BotId,
    itemId: BotBoardItemId,
  ) {
    const row = yield* requireRow(botId, itemId);
    const nowMs = yield* Clock.currentTimeMillis;
    return rowToItem(row, nowMs, new Map(), new Map());
  });

  const create = Effect.fn("BotBoardService.create")(function* (
    input: BotBoardCreateInput,
    createdBy: "user" | "bot" | "system" = "user",
  ) {
    const autonomyMode = yield* requireBot(input.botId);
    const title = input.title.trim();
    if (title.length === 0 || title.length > 500) {
      return yield* new BotValidationError({ message: "Title must be 1 to 500 characters." });
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const nowIso = isoFromMillis(nowMs);
    const dedupeKey = input.dedupeKey?.trim() || null;

    if (dedupeKey !== null) {
      const [existing] = yield* sql<BoardRow>`
        SELECT * FROM bot_board_items WHERE bot_id = ${input.botId} AND dedupe_key = ${dedupeKey} LIMIT 1
      `.pipe(Effect.orDie);
      if (existing) return rowToItem(existing, nowMs, new Map(), new Map());
    }

    const rawUuid = yield* random.uuidV4().pipe(Effect.orDie);
    const shortId = `b_${rawUuid.replaceAll("-", "").slice(0, 8)}`;
    const kind: BotBoardItemKind = input.kind ?? "dispatch";
    const requestedLane =
      input.lane ??
      (input.linkedThreadId || input.linkedDelegatedTaskId || input.linkedRunId
        ? "in_progress"
        : "backlog");
    const requiresManualApproval =
      createdBy === "bot" && autonomyMode === "manual" && requestedLane === "in_progress";
    const lane: BotBoardLane = requiresManualApproval ? "needs_action" : requestedLane;
    const blockerKind: BotBoardBlockerKind | null = requiresManualApproval ? "approval" : null;
    const blockerSummary: string | null = requiresManualApproval
      ? `${MANUAL_APPROVAL_PREFIX} Confirm before dispatching "${compactAwarenessText(title, 80)}"`
      : null;
    let linkedInboxId: string | null = input.linkedInboxId ?? null;
    if (requiresManualApproval && linkedInboxId === null) {
      linkedInboxId = yield* emitBoardApprovalInbox(
        shortId,
        title,
        blockerSummary!,
        "Approve on Dispatch Board to start execution.",
        nowMs,
      );
    }
    const priority = input.priority ?? 1;
    const stepsJson = encodeSteps(normalizeSteps(input.steps));

    const [inserted] = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<BoardRow>`
            INSERT INTO bot_board_items (
              id, bot_id, parent_item_id, kind, title, project_id, branch, lane, priority,
              blocker_kind, blocker_summary,
              artifacts_json, steps_json,
              linked_thread_id, linked_delegated_task_id, linked_run_id,
              linked_commitment_id, linked_inbox_id, linked_todo_id,
              dedupe_key, created_by, created_at, updated_at
            ) VALUES (
              ${shortId}, ${input.botId}, ${input.parentItemId ?? null}, ${kind}, ${title},
              ${input.projectId ?? null}, ${input.branch ?? null}, ${lane}, ${priority},
              ${blockerKind}, ${blockerSummary},
              ${"[]"}, ${stepsJson},
              ${input.linkedThreadId ?? null}, ${input.linkedDelegatedTaskId ?? null}, ${input.linkedRunId ?? null},
              ${input.linkedCommitmentId ?? null}, ${linkedInboxId}, ${input.linkedTodoId ?? null},
              ${dedupeKey}, ${createdBy}, ${nowIso}, ${nowIso}
            )
            RETURNING *
          `;
          yield* notifyChanged(input.botId);
          return rows;
        }),
      )
      .pipe(Effect.orDie);

    return rowToItem(inserted!, nowMs, new Map(), new Map());
  });

  const claim = Effect.fn("BotBoardService.claim")(function* (input: {
    readonly botId: BotId;
    readonly itemId: BotBoardItemId;
    readonly linkedThreadId?: ThreadId;
    readonly linkedDelegatedTaskId?: string;
    readonly linkedRunId?: BotRunId;
    readonly actor?: "user" | "bot";
  }) {
    const autonomyMode = yield* requireBot(input.botId);
    const existing = yield* requireRow(input.botId, input.itemId);
    const nowMs = yield* Clock.currentTimeMillis;
    const nowIso = isoFromMillis(nowMs);
    if (input.actor === "bot" && autonomyMode === "manual" && existing.lane !== "in_progress") {
      const reason = `${MANUAL_APPROVAL_PREFIX} Confirm before claiming "${compactAwarenessText(existing.title, 80)}"`;
      const linkedInboxId =
        existing.linked_inbox_id ??
        (yield* emitBoardApprovalInbox(
          existing.id,
          existing.title,
          reason,
          "Approve on Dispatch Board to start execution.",
          nowMs,
        ));
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
              UPDATE bot_board_items
              SET lane = 'needs_action',
                  blocker_kind = 'approval',
                  blocker_summary = ${reason},
                  linked_inbox_id = ${linkedInboxId},
                  linked_thread_id = COALESCE(${input.linkedThreadId ?? null}, linked_thread_id),
                  linked_delegated_task_id = COALESCE(${input.linkedDelegatedTaskId ?? null}, linked_delegated_task_id),
                  linked_run_id = COALESCE(${input.linkedRunId ?? null}, linked_run_id),
                  updated_at = ${nowIso}
              WHERE id = ${existing.id} AND bot_id = ${input.botId}
            `;
            yield* notifyChanged(input.botId);
          }),
        )
        .pipe(Effect.orDie);
      return yield* readOneItem(input.botId, input.itemId);
    }
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE bot_board_items
            SET lane = 'in_progress',
                blocker_kind = NULL,
                blocker_summary = NULL,
                linked_thread_id = COALESCE(${input.linkedThreadId ?? null}, linked_thread_id),
                linked_delegated_task_id = COALESCE(${input.linkedDelegatedTaskId ?? null}, linked_delegated_task_id),
                linked_run_id = COALESCE(${input.linkedRunId ?? null}, linked_run_id),
                archived_at = NULL,
                completed_at = NULL,
                updated_at = ${nowIso}
            WHERE id = ${existing.id} AND bot_id = ${input.botId}
          `;
          yield* notifyChanged(input.botId);
        }),
      )
      .pipe(Effect.orDie);
    return yield* readOneItem(input.botId, input.itemId);
  });

  const update = Effect.fn("BotBoardService.update")(function* (input: BotBoardUpdateInput) {
    yield* requireBot(input.botId);
    const existing = yield* requireRow(input.botId, input.itemId);
    const nowMs = yield* Clock.currentTimeMillis;
    const nowIso = isoFromMillis(nowMs);
    const title = input.title !== undefined ? input.title.trim() : existing.title;
    if (title.length === 0 || title.length > 500) {
      return yield* new BotValidationError({ message: "Title must be 1 to 500 characters." });
    }
    const priority = input.priority !== undefined ? input.priority : existing.priority;
    const projectId = input.projectId !== undefined ? input.projectId : existing.project_id;
    const branch = input.branch !== undefined ? input.branch : existing.branch;
    const parentItemId =
      input.parentItemId !== undefined ? input.parentItemId : existing.parent_item_id;
    const stepsJson =
      input.steps !== undefined ? encodeSteps(normalizeSteps(input.steps)) : existing.steps_json;
    const linkedThreadId =
      input.linkedThreadId !== undefined ? input.linkedThreadId : existing.linked_thread_id;
    const linkedDelegatedTaskId =
      input.linkedDelegatedTaskId !== undefined
        ? input.linkedDelegatedTaskId
        : existing.linked_delegated_task_id;
    const linkedRunId =
      input.linkedRunId !== undefined ? input.linkedRunId : existing.linked_run_id;
    const linkedTodoId =
      input.linkedTodoId !== undefined ? input.linkedTodoId : existing.linked_todo_id;

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE bot_board_items
            SET title = ${title},
                priority = ${priority},
                project_id = ${projectId},
                branch = ${branch},
                parent_item_id = ${parentItemId},
                steps_json = ${stepsJson},
                linked_thread_id = ${linkedThreadId},
                linked_delegated_task_id = ${linkedDelegatedTaskId},
                linked_run_id = ${linkedRunId},
                linked_todo_id = ${linkedTodoId},
                updated_at = ${nowIso}
            WHERE id = ${existing.id} AND bot_id = ${input.botId}
          `;
          yield* notifyChanged(input.botId);
        }),
      )
      .pipe(Effect.orDie);
    return yield* readOneItem(input.botId, input.itemId);
  });

  const block = Effect.fn("BotBoardService.block")(function* (input: {
    readonly botId: BotId;
    readonly itemId: BotBoardItemId;
    readonly blockerKind: BotBoardBlockerKind;
    readonly reason: string;
    readonly proposedAction?: string;
    readonly emitInbox?: boolean;
  }) {
    yield* requireBot(input.botId);
    const existing = yield* requireRow(input.botId, input.itemId);
    const nowMs = yield* Clock.currentTimeMillis;
    const nowIso = isoFromMillis(nowMs);
    const reason = input.reason.trim();
    if (reason.length === 0) {
      return yield* new BotValidationError({ message: "Provide a blocker reason." });
    }
    let linkedInboxId = existing.linked_inbox_id;
    if (input.emitInbox === true && Option.isSome(topicBus)) {
      const emitted = yield* topicBus.value
        .emit(
          { kind: "host" },
          {
            topic: "refresh.inbox",
            dedupeKey: `board:${existing.id}:block:${nowMs}`,
            payload: {
              title: existing.title,
              detail: reason,
              basis: `board:${existing.id}`,
              proposedAction: input.proposedAction ?? reason,
            },
          },
        )
        .pipe(Effect.orElseSucceed(() => null));
      if (emitted) linkedInboxId = emitted.message.id;
    }

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE bot_board_items
            SET lane = 'needs_action',
                blocker_kind = ${input.blockerKind},
                blocker_summary = ${reason},
                linked_inbox_id = ${linkedInboxId},
                updated_at = ${nowIso}
            WHERE id = ${existing.id} AND bot_id = ${input.botId}
          `;
          yield* notifyChanged(input.botId);
        }),
      )
      .pipe(Effect.orDie);
    return yield* readOneItem(input.botId, input.itemId);
  });

  const unblock = Effect.fn("BotBoardService.unblock")(function* (input: {
    readonly botId: BotId;
    readonly itemId: BotBoardItemId;
    readonly targetLane?: "in_progress" | "backlog";
    readonly resolution?: string;
  }) {
    yield* requireBot(input.botId);
    const existing = yield* requireRow(input.botId, input.itemId);
    const nowMs = yield* Clock.currentTimeMillis;
    const nowIso = isoFromMillis(nowMs);
    const lane = input.targetLane ?? "in_progress";
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE bot_board_items
            SET lane = ${lane},
                blocker_kind = NULL,
                blocker_summary = NULL,
                outcome_summary = COALESCE(${input.resolution ?? null}, outcome_summary),
                updated_at = ${nowIso}
            WHERE id = ${existing.id} AND bot_id = ${input.botId}
          `;
          yield* notifyChanged(input.botId);
        }),
      )
      .pipe(Effect.orDie);
    return yield* readOneItem(input.botId, input.itemId);
  });

  const complete = Effect.fn("BotBoardService.complete")(function* (input: {
    readonly botId: BotId;
    readonly itemId: BotBoardItemId;
    readonly outcomeSummary?: string;
    readonly artifacts?: ReadonlyArray<TaskReportArtifact>;
    readonly gateVerdict?: BotGateVerdict;
    readonly settleCommitment?: boolean;
    readonly actor?: "user" | "bot";
  }) {
    const autonomyMode = yield* requireBot(input.botId);
    const existing = yield* requireRow(input.botId, input.itemId);
    const nowMs = yield* Clock.currentTimeMillis;
    const nowIso = isoFromMillis(nowMs);
    const artifactsJson =
      input.artifacts !== undefined ? encodeArtifacts(input.artifacts) : existing.artifacts_json;
    const summary = input.outcomeSummary?.trim() || existing.outcome_summary || "Completed";

    if (input.gateVerdict === "block") {
      const blockerSummary = formatFailureSummaryWithClass("quality_rejected", summary);
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
              UPDATE bot_board_items
              SET lane = 'needs_action',
                  blocker_kind = 'review_rejected',
                  blocker_summary = ${blockerSummary},
                  outcome_summary = ${summary},
                  artifacts_json = ${artifactsJson},
                  completed_at = NULL,
                  updated_at = ${nowIso}
              WHERE id = ${existing.id} AND bot_id = ${input.botId}
            `;
            yield* notifyChanged(input.botId);
          }),
        )
        .pipe(Effect.orDie);
      return yield* readOneItem(input.botId, input.itemId);
    }

    if (input.actor === "bot" && autonomyMode === "supervised") {
      const blockerSummary = `${SUPERVISED_SIGNOFF_PREFIX} ${compactAwarenessText(summary, 140)}`;
      const linkedInboxId =
        existing.linked_inbox_id ??
        (yield* emitBoardApprovalInbox(
          existing.id,
          existing.title,
          blockerSummary,
          "Approve on Dispatch Board to finalize delivery.",
          nowMs,
        ));
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
              UPDATE bot_board_items
              SET lane = 'needs_action',
                  blocker_kind = 'approval',
                  blocker_summary = ${blockerSummary},
                  outcome_summary = ${summary},
                  artifacts_json = ${artifactsJson},
                  linked_inbox_id = ${linkedInboxId},
                  completed_at = NULL,
                  updated_at = ${nowIso}
              WHERE id = ${existing.id} AND bot_id = ${input.botId}
            `;
            yield* notifyChanged(input.botId);
          }),
        )
        .pipe(Effect.orDie);
      return yield* readOneItem(input.botId, input.itemId);
    }

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE bot_board_items
            SET lane = 'done',
                blocker_kind = NULL,
                blocker_summary = NULL,
                outcome_summary = ${summary},
                artifacts_json = ${artifactsJson},
                completed_at = ${nowIso},
                updated_at = ${nowIso}
            WHERE id = ${existing.id} AND bot_id = ${input.botId}
          `;
          if (input.settleCommitment === true && existing.linked_commitment_id !== null) {
            yield* sql`
              UPDATE bot_commitments
              SET status = 'fulfilled', settled_at = ${nowMs}, detail = ${summary}
              WHERE id = ${existing.linked_commitment_id} AND bot_id = ${input.botId} AND status = 'open'
            `;
          }
          yield* notifyChanged(input.botId);
        }),
      )
      .pipe(Effect.orDie);
    return yield* readOneItem(input.botId, input.itemId);
  });

  const move = Effect.fn("BotBoardService.move")(function* (input: BotBoardMoveInput) {
    if (input.lane === "needs_action") {
      return yield* block({
        botId: input.botId,
        itemId: input.itemId,
        blockerKind: input.blockerKind ?? "decision",
        reason: input.reason ?? "Needs review",
      });
    }
    if (input.lane === "done") {
      return yield* complete({
        botId: input.botId,
        itemId: input.itemId,
        ...(input.reason ? { outcomeSummary: input.reason } : {}),
      });
    }
    if (input.lane === "in_progress") {
      return yield* claim({ botId: input.botId, itemId: input.itemId });
    }
    return yield* unblock({
      botId: input.botId,
      itemId: input.itemId,
      targetLane: "backlog",
      ...(input.reason ? { resolution: input.reason } : {}),
    });
  });

  const approve = Effect.fn("BotBoardService.approve")(function* (input: BotBoardApproveInput) {
    yield* requireBot(input.botId);
    if (input.itemId.startsWith("inbox:")) {
      const messageId = input.itemId.slice("inbox:".length);
      if (Option.isSome(desk)) {
        yield* desk.value.decide(messageId, { kind: "adopted" }).pipe(Effect.ignore);
      }
      yield* PubSub.publish(boardChanges, input.botId).pipe(Effect.asVoid);
      return yield* projectBoard({ botId: input.botId });
    }
    const existing = yield* requireRow(input.botId, input.itemId);
    if (existing.linked_inbox_id && Option.isSome(desk)) {
      yield* desk.value.decide(existing.linked_inbox_id, { kind: "adopted" }).pipe(Effect.ignore);
    }
    if (
      existing.blocker_kind === "approval" &&
      existing.blocker_summary?.startsWith(SUPERVISED_SIGNOFF_PREFIX)
    ) {
      yield* complete({
        botId: input.botId,
        itemId: input.itemId,
        outcomeSummary: existing.outcome_summary ?? input.resolution ?? "Approved",
        settleCommitment: true,
        actor: "user",
      });
      return yield* projectBoard({ botId: input.botId });
    }
    yield* unblock({
      botId: input.botId,
      itemId: input.itemId,
      targetLane: "in_progress",
      resolution: input.resolution ?? "Approved",
    });
    return yield* projectBoard({ botId: input.botId });
  });

  const dismiss = Effect.fn("BotBoardService.dismiss")(function* (input: BotBoardDismissInput) {
    yield* requireBot(input.botId);
    if (input.itemId.startsWith("inbox:")) {
      const messageId = input.itemId.slice("inbox:".length);
      if (Option.isSome(desk)) {
        yield* desk.value.decide(messageId, { kind: "dismissed" }).pipe(Effect.ignore);
      }
      yield* PubSub.publish(boardChanges, input.botId).pipe(Effect.asVoid);
      return yield* projectBoard({ botId: input.botId });
    }
    yield* archive({
      botId: input.botId,
      itemId: input.itemId,
      ...(input.reason ? { reason: input.reason } : {}),
    });
    return yield* projectBoard({ botId: input.botId });
  });

  const archive = Effect.fn("BotBoardService.archive")(function* (input: BotBoardArchiveInput) {
    yield* requireBot(input.botId);
    const existing = yield* requireRow(input.botId, input.itemId);
    const nowMs = yield* Clock.currentTimeMillis;
    const nowIso = isoFromMillis(nowMs);
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE bot_board_items
            SET lane = 'archived',
                archived_at = ${nowIso},
                outcome_summary = COALESCE(${input.reason ?? null}, outcome_summary),
                updated_at = ${nowIso}
            WHERE id = ${existing.id} AND bot_id = ${input.botId}
          `;
          yield* notifyChanged(input.botId);
        }),
      )
      .pipe(Effect.orDie);
    return yield* readOneItem(input.botId, input.itemId);
  });

  const restore = Effect.fn("BotBoardService.restore")(function* (input: BotBoardRestoreInput) {
    yield* requireBot(input.botId);
    const existing = yield* requireRow(input.botId, input.itemId);
    const nowMs = yield* Clock.currentTimeMillis;
    const nowIso = isoFromMillis(nowMs);
    const targetLane = input.targetLane ?? "backlog";
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE bot_board_items
            SET lane = ${targetLane},
                archived_at = NULL,
                completed_at = NULL,
                updated_at = ${nowIso}
            WHERE id = ${existing.id} AND bot_id = ${input.botId}
          `;
          yield* notifyChanged(input.botId);
        }),
      )
      .pipe(Effect.orDie);
    return yield* readOneItem(input.botId, input.itemId);
  });

  const subscribe = (input: { readonly botId: BotId; readonly includeArchived?: boolean }) => {
    const boardStream = Stream.fromPubSub(boardChanges).pipe(
      Stream.filter((changedBotId) => changedBotId === input.botId),
      Stream.map(() => undefined),
    );
    const mailStream = Stream.fromPubSub(mailChanges).pipe(Stream.map(() => undefined));
    const busStream = Option.match(topicBus, {
      onNone: () => Stream.empty,
      onSome: (bus) => bus.commits,
    });
    return Stream.mergeAll([Stream.succeed(undefined), boardStream, mailStream, busStream], {
      concurrency: "unbounded",
    }).pipe(Stream.mapEffect(() => projectBoard(input)));
  };

  return BotBoardService.of({
    snapshot: projectBoard,
    list,
    create,
    claim,
    update,
    block,
    unblock,
    complete,
    move,
    approve,
    dismiss,
    archive,
    restore,
    subscribe,
  });
});

export const layer = Layer.effect(BotBoardService, make).pipe(Layer.provide(BotDatabase.layer));
