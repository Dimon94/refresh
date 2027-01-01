import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BotId,
  BotOutcomeCriterion,
  type BotOutcomeRecovery,
  type BotOutcomeRecoveryReason,
  BotUserTodoId,
  BotValidationError,
  isBotConversationThread,
  type BotUserTodoCompleteInput,
} from "@t3tools/contracts/bots";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

export interface OutcomeScope {
  readonly id: BotUserTodoId;
  readonly botId: BotId;
  readonly originThreadId: ThreadId;
  readonly scopeRevision: number;
}

export interface OutcomeRun {
  readonly id: RunId;
  readonly userMessageId: MessageId;
}

export interface OutcomeAcceptanceEvidence extends OutcomeScope {
  readonly criterionId: string;
  readonly linkedTaskId?: string;
  readonly sourceRunId?: string;
  readonly evidenceId: string;
  readonly sourceVersion: string;
  readonly method: string;
  readonly verdict: "pass" | "fail" | "unknown";
  readonly expiresAt?: string;
}

export interface OutcomeDispatch extends OutcomeScope {
  readonly criterionId: string;
  readonly dispatchKey: string;
  readonly dispatchTarget?: string | undefined;
  readonly plannedLink?: string | undefined;
  readonly sourceMessageId?: MessageId | undefined;
}

export interface OutcomeLinkRow {
  readonly criterion_id: string;
  readonly dispatch_key: string;
  readonly linked_task_id: string | null;
  readonly source_run_id: string | null;
  readonly source_message_id: string | null;
  readonly outcome: "completed" | "failed" | "needs_input" | "cancelled" | "conflict" | null;
  readonly active: number;
  readonly attached: number;
}

interface ScopeRow {
  readonly criteria_json: string;
  readonly finish_run_id: string | null;
  readonly finish_message_id: string | null;
  readonly finish_summary: string | null;
  readonly self_check_excerpt: string | null;
  readonly delivered_message_id: string | null;
  readonly recovery_at: string | null;
  readonly recovery_reason: BotOutcomeRecoveryReason | null;
  readonly recovery_checks: number;
  readonly scope_ready: number;
  readonly status: string;
}

interface EvidenceRow {
  readonly criterion_id: string;
  readonly dispatch_key: string;
  readonly evidence_id: string;
  readonly source_version: string;
  readonly method: string;
  readonly verdict: OutcomeAcceptanceEvidence["verdict"];
  readonly expires_at: string | null;
  readonly revoked_reason: string | null;
}

const criteriaSchema = Schema.fromJsonString(Schema.Array(BotOutcomeCriterion));
const decodeCriteria = Schema.decodeUnknownSync(criteriaSchema);
export const encodeCriteria = Schema.encodeEffect(criteriaSchema);
const invalid = (message: string) => new BotValidationError({ message });
const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const probeAt = (delay: number) =>
  Clock.currentTimeMillis.pipe(
    Effect.map((now) => DateTime.formatIso(DateTime.makeUnsafe(now + delay))),
  );

const recoveryTriggers = {
  scope_unready: "scope",
  dispatch_unconfirmed: "dispatch_receipt",
  result_pending: "source_result",
  result_blocked: "source_result",
  evidence_missing: "evidence",
  delivery_missing: "delivery",
} satisfies Record<BotOutcomeRecoveryReason, BotOutcomeRecovery["resumeOn"]>;

export function presentRecovery(reason: BotOutcomeRecoveryReason): BotOutcomeRecovery {
  return { reason, owner: "bot", resumeOn: recoveryTriggers[reason] };
}

export const make = (
  sql: SqlClient.SqlClient,
  notifyChanged: (botId: BotId) => Effect.Effect<void>,
) => {
  const read = Effect.fn("BotOutcomeAcceptance.read")(function* (
    scope: OutcomeScope,
    requireEnabled = true,
  ) {
    const allowUnassigned = isBotConversationThread(scope.originThreadId);
    const [row] = yield* sql<ScopeRow>`
      SELECT s.*, t.scope_ready, t.recovery_reason, t.status FROM bot_todo_scopes s
      JOIN bot_user_todos t ON t.id = s.todo_id
      JOIN bots b ON b.id = t.bot_id
      WHERE s.todo_id = ${scope.id} AND s.revision = ${scope.scopeRevision}
        AND t.scope_revision = s.revision AND t.bot_id = ${scope.botId}
        AND (t.origin_thread_id = ${scope.originThreadId}
          OR (${Number(allowUnassigned)} = 1 AND t.origin_thread_id IS NULL))
        AND b.status <> 'deleted'
        AND (b.status = 'enabled' OR ${Number(!requireEnabled)} = 1)
    `;
    return row;
  });

  const links = (scope: OutcomeScope) => sql<OutcomeLinkRow>`
    SELECT criterion_id, dispatch_key, linked_task_id, source_run_id, source_message_id, outcome, active, attached
    FROM bot_todo_links WHERE todo_id = ${scope.id} AND revision = ${scope.scopeRevision}
    ORDER BY criterion_id, dispatch_key
  `;

  const evidence = (scope: OutcomeScope) => sql<EvidenceRow>`
    SELECT criterion_id, dispatch_key, evidence_id, source_version, method, verdict, expires_at,
      revoked_reason
    FROM bot_todo_evidence WHERE todo_id = ${scope.id} AND revision = ${scope.scopeRevision}
    ORDER BY criterion_id, evidence_id
  `;

  const details = Effect.fn("BotOutcomeAcceptance.details")(function* (scope: OutcomeScope) {
    const row = yield* read(scope);
    if (row === undefined) return null;
    return {
      criteria: decodeCriteria(row.criteria_json),
      scopeReady: row.scope_ready === 1,
      links: yield* links(scope),
      evidence: yield* evidence(scope),
      deliveredMessageId: row.delivered_message_id,
      nextCheckAt: row.recovery_at,
      recovery: row.recovery_reason === null ? null : presentRecovery(row.recovery_reason),
      checks: row.recovery_checks,
    };
  });

  const init = Effect.fn("BotOutcomeAcceptance.init")(function* (
    id: BotUserTodoId,
    revision: number,
    criteria: ReadonlyArray<BotOutcomeCriterion>,
  ) {
    const encoded = yield* encodeCriteria(criteria).pipe(Effect.orDie);
    yield* sql`
      INSERT INTO bot_todo_scopes (todo_id, revision, criteria_json)
      VALUES (${id}, ${revision}, ${encoded})
      ON CONFLICT (todo_id, revision) DO NOTHING
    `;
  });

  const parkReason = Effect.fn("BotOutcomeAcceptance.parkReason")(function* (
    scope: OutcomeScope,
  ): Effect.fn.Return<BotOutcomeRecoveryReason, SqlError.SqlError> {
    const row = yield* read(scope);
    if (row === undefined) return "scope_unready";
    if (row.finish_run_id !== null) return "delivery_missing";
    const knownCriteria = decodeCriteria(row.criteria_json);
    const active = (yield* links(scope)).filter(
      (link) =>
        link.active === 1 &&
        (knownCriteria.length === 0 ||
          knownCriteria.some(
            (criterion) => criterion.required && criterion.id === link.criterion_id,
          )),
    );
    if (
      active.some(
        (link) => link.linked_task_id === null || (link.attached === 0 && link.outcome === null),
      )
    ) {
      return "dispatch_unconfirmed";
    }
    if (active.some((link) => link.outcome !== null && link.outcome !== "completed"))
      return "result_blocked";
    if (active.some((link) => link.outcome === null)) return "result_pending";
    return row.scope_ready === 1 ? "evidence_missing" : "scope_unready";
  });

  const schedule = Effect.fn("BotOutcomeAcceptance.schedule")(function* (scope: OutcomeScope) {
    const due = yield* probeAt(5_000);
    yield* sql`
      UPDATE bot_todo_scopes SET recovery_at = ${due}, recovery_lease_until = NULL, recovery_checks = 0
      WHERE todo_id = ${scope.id} AND revision = ${scope.scopeRevision}
    `;
  });

  const missing = Effect.fn("BotOutcomeAcceptance.missing")(function* (
    scope: OutcomeScope,
    criteria: ReadonlyArray<BotOutcomeCriterion>,
    runId: string | null,
    message?: OrchestrationV2ConversationMessage,
  ) {
    const obligations = yield* links(scope);
    const validAt = yield* nowIso;
    const observations = (yield* evidence(scope)).filter(
      (entry) =>
        entry.revoked_reason === null && (entry.expires_at === null || entry.expires_at > validAt),
    );
    return criteria
      .filter((criterion) => {
        if (!criterion.required) return false;
        const attempts = obligations.filter(
          (link) => link.active === 1 && link.criterion_id === criterion.id,
        );
        if (attempts.some((link) => link.outcome !== "completed")) return true;
        const proofs = observations.filter((entry) => entry.criterion_id === criterion.id);
        if (
          proofs.some(
            (entry) =>
              entry.verdict === "fail" &&
              (entry.dispatch_key === "" ||
                attempts.some((link) => link.dispatch_key === entry.dispatch_key)),
          )
        ) {
          return true;
        }
        if (criterion.check?.kind === "delivery_contains") {
          return message !== undefined && !message.text.includes(criterion.check.text);
        }
        if (criterion.check?.kind === "git_head") {
          const version = `${runId}:${criterion.check.commitSha}`;
          return (
            attempts.length !== 0 ||
            !proofs.some(
              (entry) =>
                entry.method === "git_head" &&
                entry.source_version === version &&
                entry.verdict === "pass",
            )
          );
        }
        const requiredAttempts =
          attempts.length === 0 ? [""] : attempts.map((link) => link.dispatch_key);
        return requiredAttempts.some(
          (key) => !proofs.some((entry) => entry.dispatch_key === key && entry.verdict === "pass"),
        );
      })
      .map((criterion) => criterion.id);
  });

  const checkOutcome = Effect.fn("BotOutcomeAcceptance.checkOutcome")(function* (
    scope: OutcomeScope,
    row: ScopeRow,
    excerpt: string | null,
    runId: RunId,
    message?: OrchestrationV2ConversationMessage,
  ) {
    const criteria = decodeCriteria(row.criteria_json);
    if (criteria.length === 0) {
      const associations = yield* links(scope);
      const activeLinks = associations.filter((link) => link.active === 1);
      if (activeLinks.length === 0) {
        if (
          associations.length !== 0 ||
          excerpt === null ||
          (message !== undefined && !message.text.includes(excerpt))
        ) {
          return yield* invalid("This outcome needs a ready checklist and verified results.");
        }
        return "self_check" as const;
      }
      if (activeLinks.some((link) => link.attached !== 1 || link.outcome !== "completed")) {
        return yield* invalid("This outcome needs completed delegated work before acceptance.");
      }
      const validAt = yield* nowIso;
      const observations = (yield* evidence(scope)).filter(
        (entry) =>
          entry.revoked_reason === null &&
          (entry.expires_at === null || entry.expires_at > validAt),
      );
      const missingProof = activeLinks.some((link) => {
        const proofs = observations.filter(
          (entry) =>
            entry.criterion_id === link.criterion_id &&
            (entry.dispatch_key === "" || entry.dispatch_key === link.dispatch_key),
        );
        if (proofs.some((entry) => entry.verdict === "fail")) return true;
        return !proofs.some(
          (entry) => entry.dispatch_key === link.dispatch_key && entry.verdict === "pass",
        );
      });
      if (missingProof) {
        return yield* invalid("This outcome needs a ready checklist and verified results.");
      }
      if (excerpt !== null && message !== undefined && !message.text.includes(excerpt)) {
        return yield* invalid("Delivered reply did not include the requested self-check excerpt.");
      }
      return "verified" as const;
    }
    if (row.scope_ready !== 1 || !criteria.some((criterion) => criterion.required)) {
      return yield* invalid("The current outcome checklist is not ready.");
    }
    const missingIds = yield* missing(scope, criteria, runId, message);
    if (missingIds.length !== 0) {
      return yield* invalid(`Acceptance still pending for: ${missingIds.join(", ")}.`);
    }
    return criteria.some(
      (criterion) => criterion.required && criterion.check?.kind !== "delivery_contains",
    )
      ? ("verified" as const)
      : ("self_check" as const);
  });

  const prepare = Effect.fn("BotOutcomeAcceptance.prepare")(function* (
    scope: OutcomeScope,
    run: OutcomeRun,
    input: BotUserTodoCompleteInput,
    summary: string | null | undefined,
  ) {
    const row = yield* read(scope);
    if (row === undefined || row.status === "cancelled" || row.status === "completed") {
      return yield* invalid("This outcome version is unavailable for acceptance.");
    }
    const excerpt = input.selfCheckExcerpt ?? null;
    yield* checkOutcome(scope, row, excerpt, run.id);
    const nextSummary = summary === undefined ? row.finish_summary : summary;
    if (
      row.finish_run_id === run.id &&
      row.finish_message_id === run.userMessageId &&
      row.finish_summary === nextSummary &&
      row.self_check_excerpt === excerpt
    ) {
      return;
    }
    yield* sql`
      UPDATE bot_todo_scopes SET finish_run_id = ${run.id}, finish_message_id = ${run.userMessageId},
        finish_summary = ${nextSummary}, self_check_excerpt = ${excerpt}
      WHERE todo_id = ${scope.id} AND revision = ${scope.scopeRevision}
    `;
    yield* schedule(scope);
    yield* notifyChanged(scope.botId);
  });

  const reserveDispatch = Effect.fn("BotOutcomeAcceptance.reserveDispatch")(function* (
    dispatch: OutcomeDispatch,
  ) {
    const row = yield* read(dispatch);
    if (
      row === undefined ||
      row.status === "completed" ||
      row.status === "cancelled" ||
      row.scope_ready !== 1 ||
      !decodeCriteria(row.criteria_json).some((criterion) => criterion.id === dispatch.criterionId)
    ) {
      return yield* invalid("Register the current outcome criterion before dispatching work.");
    }
    const [existing] = yield* sql<{
      active: number;
      dispatch_target: string | null;
      linked_task_id: string | null;
      source_message_id: string | null;
    }>`
      SELECT active, dispatch_target, linked_task_id, source_message_id FROM bot_todo_links
      WHERE todo_id = ${dispatch.id} AND revision = ${dispatch.scopeRevision}
        AND criterion_id = ${dispatch.criterionId} AND dispatch_key = ${dispatch.dispatchKey}
    `;
    if (existing !== undefined) {
      if (
        existing.active === 0 ||
        existing.dispatch_target !== (dispatch.dispatchTarget ?? null) ||
        (dispatch.plannedLink !== undefined &&
          existing.linked_task_id !== null &&
          existing.linked_task_id !== dispatch.plannedLink)
      ) {
        return yield* invalid("This outcome attempt was superseded or has a different target.");
      }
      if (
        (existing.linked_task_id === null && dispatch.plannedLink !== undefined) ||
        (existing.source_message_id === null && dispatch.sourceMessageId !== undefined)
      ) {
        yield* sql`
          UPDATE bot_todo_links
          SET linked_task_id = COALESCE(linked_task_id, ${dispatch.plannedLink ?? null}),
              source_message_id = COALESCE(source_message_id, ${dispatch.sourceMessageId ?? null})
          WHERE todo_id = ${dispatch.id} AND revision = ${dispatch.scopeRevision}
            AND criterion_id = ${dispatch.criterionId} AND dispatch_key = ${dispatch.dispatchKey}
        `;
      }
      return;
    }
    const [older] = yield* sql`
      SELECT 1 FROM bot_todo_links l JOIN bot_user_todos t ON t.id = l.todo_id
      WHERE l.bot_id = ${dispatch.botId} AND l.dispatch_key = ${dispatch.dispatchKey}
        AND t.origin_thread_id = ${dispatch.originThreadId}
        AND (l.todo_id <> ${dispatch.id} OR l.revision <> ${dispatch.scopeRevision})
      LIMIT 1
    `;
    if (older !== undefined)
      return yield* invalid("Use a fresh dispatch key for the new outcome scope.");
    yield* sql`
      INSERT INTO bot_todo_links (todo_id, revision, criterion_id, bot_id, dispatch_key,
        dispatch_target, linked_task_id, source_message_id, attached)
      VALUES (${dispatch.id}, ${dispatch.scopeRevision}, ${dispatch.criterionId},
        ${dispatch.botId}, ${dispatch.dispatchKey}, ${dispatch.dispatchTarget ?? null},
        ${dispatch.plannedLink ?? null}, ${dispatch.sourceMessageId ?? null}, 0)
    `;
    yield* schedule(dispatch);
    yield* notifyChanged(dispatch.botId);
  });

  const releaseDispatch = Effect.fn("BotOutcomeAcceptance.releaseDispatch")(function* (
    dispatch: OutcomeDispatch,
  ) {
    const deleted = yield* sql<{ dispatch_key: string }>`
      DELETE FROM bot_todo_links
      WHERE todo_id = ${dispatch.id} AND revision = ${dispatch.scopeRevision}
        AND criterion_id = ${dispatch.criterionId} AND dispatch_key = ${dispatch.dispatchKey}
        AND attached = 0 AND outcome IS NULL
      RETURNING dispatch_key
    `;
    if (deleted.length > 0) yield* notifyChanged(dispatch.botId);
  });

  const attach = Effect.fn("BotOutcomeAcceptance.attach")(function* (
    dispatch: OutcomeDispatch,
    linkedTaskId: string,
    sourceRunId: string | null,
    registered: boolean,
  ) {
    if (!registered) {
      yield* sql`
        INSERT INTO bot_todo_links (todo_id, revision, criterion_id, bot_id, dispatch_key,
          linked_task_id, source_run_id, source_message_id, attached)
        VALUES (${dispatch.id}, ${dispatch.scopeRevision}, ${dispatch.criterionId},
          ${dispatch.botId}, ${dispatch.dispatchKey}, ${linkedTaskId}, ${sourceRunId},
          ${dispatch.sourceMessageId ?? null}, 1)
        ON CONFLICT (todo_id, revision, criterion_id, dispatch_key) DO NOTHING
      `;
    } else {
      const updated = yield* sql<{ dispatch_key: string }>`
        UPDATE bot_todo_links
        SET linked_task_id = ${linkedTaskId},
            source_run_id = COALESCE(source_run_id, ${sourceRunId}),
            source_message_id = COALESCE(source_message_id, ${dispatch.sourceMessageId ?? null}),
            attached = 1
        WHERE todo_id = ${dispatch.id} AND revision = ${dispatch.scopeRevision}
          AND criterion_id = ${dispatch.criterionId} AND dispatch_key = ${dispatch.dispatchKey}
          AND active = 1
          AND (source_run_id IS NULL OR ${sourceRunId} IS NULL OR source_run_id = ${sourceRunId})
          AND (linked_task_id IS NULL OR linked_task_id = ${linkedTaskId})
        RETURNING dispatch_key
      `;
      if (updated.length > 0) {
        yield* sql`
          UPDATE bot_todo_links SET active = 0
          WHERE todo_id = ${dispatch.id} AND revision = ${dispatch.scopeRevision}
            AND criterion_id = ${dispatch.criterionId} AND dispatch_key <> ${dispatch.dispatchKey}
            AND active = 1
        `;
      }
    }
  });

  const record = Effect.fn("BotOutcomeAcceptance.record")(function* (
    input: OutcomeAcceptanceEvidence,
  ) {
    const row = yield* read(input);
    const criteria = row === undefined ? [] : decodeCriteria(row.criteria_json);
    const matchesCriterion =
      criteria.length > 0
        ? criteria.some((criterion) => criterion.id === input.criterionId)
        : input.linkedTaskId !== undefined && input.criterionId === input.linkedTaskId;
    if (row === undefined || row.status === "cancelled" || !matchesCriterion) {
      return yield* invalid("This evidence does not match the current outcome scope.");
    }
    const attempts = (yield* links(input)).filter(
      (link) => link.active === 1 && link.criterion_id === input.criterionId,
    );
    const attempt = attempts.find(
      (link) =>
        link.linked_task_id === input.linkedTaskId &&
        (link.source_run_id === null || link.source_run_id === input.sourceRunId),
    );
    if (attempt === undefined && (input.linkedTaskId !== undefined || attempts.length !== 0)) {
      return yield* invalid("This evidence does not match the current outcome attempt.");
    }
    const observedAt = yield* nowIso;
    if (input.expiresAt !== undefined) {
      const parsed = DateTime.make(input.expiresAt);
      if (Option.isNone(parsed) || input.expiresAt !== DateTime.formatIso(parsed.value)) {
        return yield* invalid("Evidence expiry must be a UTC timestamp.");
      }
    }
    const recorded = yield* sql`
      INSERT INTO bot_todo_evidence (todo_id, revision, criterion_id, dispatch_key, evidence_id,
        source_version, method, observed_at, expires_at, verdict)
      VALUES (${input.id}, ${input.scopeRevision}, ${input.criterionId},
        ${attempt?.dispatch_key ?? ""}, ${input.evidenceId}, ${input.sourceVersion},
        ${input.method}, ${observedAt}, ${input.expiresAt ?? null}, ${input.verdict})
      ON CONFLICT (todo_id, revision, criterion_id, evidence_id) DO NOTHING
      RETURNING evidence_id
    `;
    if (recorded.length === 0) return;
    if (
      input.verdict === "pass" &&
      row.recovery_reason === "evidence_missing" &&
      (criteria.length > 0
        ? (yield* missing(input, criteria, row.finish_run_id)).length === 0
        : (yield* Effect.result(
            checkOutcome(
              input,
              row,
              row.self_check_excerpt,
              RunId.make(row.finish_run_id ?? "recovery"),
            ),
          ))._tag === "Success")
    ) {
      yield* sql`
        UPDATE bot_user_todos SET recovery_reason = NULL
        WHERE id = ${input.id} AND scope_revision = ${input.scopeRevision}
      `;
      yield* notifyChanged(input.botId);
    } else if (input.expiresAt !== undefined) {
      yield* notifyChanged(input.botId);
    }
    if (input.verdict === "fail") yield* reopenIfUnsupported(input, "Acceptance evidence failed");
  });

  const reopenIfUnsupported = Effect.fn("BotOutcomeAcceptance.reopenIfUnsupported")(function* (
    scope: OutcomeScope,
    reason: string,
  ) {
    const row = yield* read(scope, false);
    if (row === undefined || row.status !== "completed") return;
    const required = decodeCriteria(row.criteria_json);
    if (required.length > 0) {
      if ((yield* missing(scope, required, row.finish_run_id)).length === 0) return;
    } else {
      const verdict = yield* Effect.result(
        checkOutcome(
          scope,
          row,
          row.self_check_excerpt,
          RunId.make(row.finish_run_id ?? "reopen-check"),
        ),
      );
      if (verdict._tag === "Success") return;
    }
    const now = yield* nowIso;
    const changed = yield* sql<{ id: string }>`
      UPDATE bot_user_todos SET status = 'waiting', completed_by = NULL, completed_at = NULL,
        acceptance = 'unknown', recovery_reason = 'evidence_missing',
        result_summary = ${reason}, dedupe_key = NULL, updated_at = ${now}
      WHERE id = ${scope.id} AND scope_revision = ${scope.scopeRevision} AND completed_by = 'bot'
        AND acceptance = 'verified'
      RETURNING id
    `;
    if (changed.length === 0) return;
    yield* sql`
      UPDATE bot_todo_scopes SET finish_run_id = NULL, recovery_at = NULL
      WHERE todo_id = ${scope.id} AND revision = ${scope.scopeRevision}
    `;
    yield* notifyChanged(scope.botId);
  });

  const revoke = Effect.fn("BotOutcomeAcceptance.revoke")(function* (
    botId: BotId,
    originThreadId: ThreadId,
    evidenceId: string,
    reason: string,
  ) {
    const rows = yield* sql<{ todo_id: string; revision: number }>`
      UPDATE bot_todo_evidence SET revoked_reason = ${reason}
      WHERE evidence_id = ${evidenceId} AND revoked_reason IS NULL
        AND todo_id IN (SELECT id FROM bot_user_todos
          WHERE bot_id = ${botId} AND origin_thread_id = ${originThreadId})
      RETURNING todo_id, revision
    `;
    for (const row of rows) {
      yield* reopenIfUnsupported(
        {
          id: BotUserTodoId.make(row.todo_id),
          botId,
          originThreadId,
          scopeRevision: row.revision,
        },
        reason,
      );
    }
  });

  const expire = Effect.fn("BotOutcomeAcceptance.expire")(function* () {
    const now = yield* nowIso;
    const reason = "Acceptance evidence expired";
    const due = yield* sql<{
      todo_id: string;
      revision: number;
      bot_id: string;
      origin_thread_id: string | null;
    }>`
      SELECT DISTINCT e.todo_id, e.revision, t.bot_id, t.origin_thread_id
      FROM bot_todo_evidence e JOIN bot_user_todos t ON t.id = e.todo_id
      WHERE e.expires_at <= ${now} AND e.revoked_reason IS NULL
      ORDER BY e.expires_at, e.todo_id LIMIT 50
    `;
    for (const row of due) {
      yield* sql`
        UPDATE bot_todo_evidence SET revoked_reason = ${reason}
        WHERE todo_id = ${row.todo_id} AND revision = ${row.revision}
          AND expires_at <= ${now} AND revoked_reason IS NULL
      `;
      if (row.origin_thread_id !== null) {
        yield* reopenIfUnsupported(
          {
            id: BotUserTodoId.make(row.todo_id),
            botId: BotId.make(row.bot_id),
            originThreadId: ThreadId.make(row.origin_thread_id),
            scopeRevision: row.revision,
          },
          reason,
        );
      }
    }
  });

  const settleRun = Effect.fn("BotOutcomeAcceptance.settleRun")(function* (
    run: OrchestrationV2Run,
    message: OrchestrationV2ConversationMessage,
  ) {
    if (
      run.status !== "completed" ||
      run.completedAt === null ||
      run.permissionDenied === true ||
      run.quiet === true ||
      message.threadId !== run.threadId ||
      message.runId !== run.id ||
      message.role !== "assistant" ||
      message.streaming ||
      message.notification !== undefined ||
      message.text.trim() === "" ||
      message.createdBy !== "agent"
    )
      return;
    const rows = yield* sql<{ todo_id: string; bot_id: string; revision: number }>`
      SELECT s.todo_id, s.revision, t.bot_id FROM bot_todo_scopes s
      JOIN bot_user_todos t ON t.id = s.todo_id
      WHERE s.finish_run_id = ${run.id} AND s.finish_message_id = ${run.userMessageId}
        AND s.revision = t.scope_revision AND t.origin_thread_id = ${run.threadId}
        AND t.status IN ('pending', 'in_progress', 'waiting')
    `;
    for (const candidate of rows) {
      const scope = {
        id: BotUserTodoId.make(candidate.todo_id),
        botId: BotId.make(candidate.bot_id),
        scopeRevision: candidate.revision,
        originThreadId: run.threadId,
      };
      const row = yield* read(scope);
      if (row === undefined) continue;
      const verdict = yield* Effect.result(
        checkOutcome(scope, row, row.self_check_excerpt, run.id, message),
      );
      if (verdict._tag === "Failure") {
        const now = yield* nowIso;
        yield* sql`
          UPDATE bot_user_todos SET status = 'waiting', updated_at = ${now},
            result_summary = ${verdict.failure.message.slice(0, 180)}
          WHERE id = ${scope.id}
        `;
        yield* sql`
          UPDATE bot_todo_scopes SET finish_run_id = NULL, recovery_at = NULL
          WHERE todo_id = ${scope.id} AND revision = ${scope.scopeRevision}
        `;
      } else {
        const completedAt = DateTime.formatIso(run.completedAt);
        yield* sql`
          UPDATE bot_user_todos SET status = 'completed', completed_at = ${completedAt},
            updated_at = ${completedAt}, completed_by = 'bot', acceptance = ${verdict.success},
            recovery_reason = NULL,
            result_summary = COALESCE(${row.finish_summary}, result_summary)
          WHERE id = ${scope.id}
        `;
        yield* sql`
          UPDATE bot_todo_scopes SET delivered_message_id = ${message.id}, recovery_at = NULL
          WHERE todo_id = ${scope.id} AND revision = ${scope.scopeRevision}
        `;
      }
      yield* notifyChanged(scope.botId);
    }
  });

  const nextWake = Effect.fn("BotOutcomeAcceptance.nextWake")(function* () {
    const [row] = yield* sql<{ due: string | null }>`
      SELECT MIN(due) AS due FROM (
        SELECT MIN(MAX(s.recovery_at, COALESCE(s.recovery_lease_until, s.recovery_at))) AS due
        FROM bot_todo_scopes s JOIN bot_user_todos t ON t.id = s.todo_id
        JOIN bots b ON b.id = t.bot_id
        WHERE s.recovery_at IS NOT NULL AND s.revision = t.scope_revision
          AND t.origin_thread_id IS NOT NULL AND b.status = 'enabled'
          AND t.status IN ('pending', 'in_progress', 'waiting')
        UNION ALL
        SELECT MIN(expires_at) FROM bot_todo_evidence
        WHERE expires_at IS NOT NULL AND revoked_reason IS NULL
      )
    `;
    const due = row?.due == null ? Option.none() : DateTime.make(row.due);
    const now = yield* Clock.currentTimeMillis;
    return Option.map(due, (time) => Math.max(0, DateTime.toEpochMillis(time) - now));
  });

  const claimDue = Effect.fn("BotOutcomeAcceptance.claimDue")(function* () {
    const now = yield* nowIso;
    const leaseUntil = yield* probeAt(10_000);
    const rows = yield* sql<{
      todo_id: string;
      revision: number;
      bot_id: string;
      origin_thread_id: string;
      finish_run_id: string | null;
      recovery_checks: number;
    }>`
      SELECT s.todo_id, s.revision, t.bot_id, t.origin_thread_id, s.finish_run_id, s.recovery_checks
      FROM bot_todo_scopes s JOIN bot_user_todos t ON t.id = s.todo_id
      JOIN bots b ON b.id = t.bot_id
      WHERE s.recovery_at <= ${now} AND s.revision = t.scope_revision
        AND (s.recovery_lease_until IS NULL OR s.recovery_lease_until <= ${now})
        AND t.origin_thread_id IS NOT NULL AND b.status = 'enabled'
        AND t.status IN ('pending', 'in_progress', 'waiting')
      ORDER BY s.recovery_at, s.todo_id LIMIT 50
    `;
    for (const row of rows) {
      yield* sql`
        UPDATE bot_todo_scopes SET recovery_lease_until = ${leaseUntil}
        WHERE todo_id = ${row.todo_id} AND revision = ${row.revision}
      `;
    }
    return rows.map((row) => ({
      id: BotUserTodoId.make(row.todo_id),
      botId: BotId.make(row.bot_id),
      originThreadId: ThreadId.make(row.origin_thread_id),
      scopeRevision: row.revision,
      finishRunId: row.finish_run_id === null ? null : RunId.make(row.finish_run_id),
      finalCheck: row.recovery_checks > 0,
      leaseUntil,
    }));
  });

  const finishCheck = Effect.fn("BotOutcomeAcceptance.finishCheck")(function* (
    scope: OutcomeScope & { readonly leaseUntil: string; readonly finalCheck: boolean },
  ) {
    const next = yield* probeAt(30_000);
    const rows = yield* sql`
      UPDATE bot_todo_scopes SET recovery_checks = recovery_checks + 1,
        recovery_at = ${scope.finalCheck ? null : next}, recovery_lease_until = NULL
      WHERE todo_id = ${scope.id} AND revision = ${scope.scopeRevision}
        AND recovery_at IS NOT NULL AND recovery_lease_until = ${scope.leaseUntil}
      RETURNING todo_id
    `;
    return rows.length > 0;
  });

  return {
    init,
    details,
    parkReason,
    prepare,
    reserveDispatch,
    releaseDispatch,
    attach,
    record,
    revoke,
    expire,
    settleRun,
    schedule,
    reopenIfUnsupported,
    claimDue,
    nextWake,
    finishCheck,
  };
};
