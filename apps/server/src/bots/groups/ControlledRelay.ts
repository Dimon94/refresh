import {
  BotGroupId,
  BotRunEndedNotification,
  type BotRunId,
  BotValidationError,
  BotControlRequest,
  CoordinatorFollowUp,
  type BotCoordinatorAction,
  type BotDispatchHistory,
  type BotDispatchScope,
  type BotId,
  type ThreadId,
  type CreateBotGroupInput,
  type UpdateBotGroupInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import type { BotDatabase } from "../BotDatabase.ts";
import {
  adoptFollowThrough,
  followThroughKey,
  ownsFollowThrough,
  recordFollowThroughEscalation,
} from "../commitments/followThrough.ts";
import type { BotRunService, TopicBus } from "../contract/services.ts";

const invalid = (message: string) => new BotValidationError({ message });
const denied = () => invalid("Coordinator access denied.");
const decodeControl = Schema.decodeOption(BotControlRequest);
const decodeEnd = Schema.decodeUnknownOption(BotRunEndedNotification);
const decodeFollowUp = Schema.decodeUnknownOption(CoordinatorFollowUp);

export interface RelayStateRow {
  readonly coordinator: BotId | null;
  readonly max_rounds: number | null;
  readonly used: number | null;
  readonly paused: number | null;
  readonly tripped: number | null;
  readonly pending: number | null;
}

export function toRelayState(row?: RelayStateRow) {
  return {
    coordinatorBotId: row?.coordinator ?? null,
    maxAutoRounds: row?.max_rounds ?? 0,
    usedAutoRounds: row?.used ?? 0,
    relayPaused: Boolean(row?.paused),
    relayTripped: Boolean(row?.tripped),
    pendingReturn: Boolean(row?.pending),
  };
}

export const makeRelay = (
  sql: BotDatabase["Service"],
  runs: BotRunService["Service"],
  bus: TopicBus["Service"],
  notify: (id: BotGroupId) => Effect.Effect<void>,
  drain: (id: BotGroupId) => Effect.Effect<void>,
) => {
  const read = Effect.fn("BotGroups.readRelay")(function* (id: BotGroupId) {
    const [r] = yield* sql<RelayStateRow>`
 SELECT *,EXISTS(SELECT 1 FROM bot_group_dispatch d WHERE d.group_id=r.group_id AND state='pending') AS pending
 FROM bot_group_relay r WHERE group_id=${id}`.pipe(Effect.orDie);
    return toRelayState(r);
  });
  const invalidate = Effect.fn("BotGroups.invalidate")(function* (id: BotGroupId) {
    yield* sql`UPDATE bot_group_relay SET generation=generation+1 WHERE group_id=${id}`;
    yield* sql`UPDATE bot_group_turns SET status='cancelled' WHERE group_id=${id} AND status='queued' AND id IN (SELECT 'relay:'||run_id FROM bot_group_dispatch WHERE group_id=${id})`;
    yield* sql`UPDATE bot_group_dispatch SET state='closed' WHERE group_id=${id} AND state!='closed'`;
  });
  const configure = Effect.fn("BotGroups.configure")(function* (
    id: BotGroupId,
    input: CreateBotGroupInput | UpdateBotGroupInput,
  ) {
    const prev = yield* read(id);
    const boss =
      input.coordinatorBotId === undefined ? prev.coordinatorBotId : input.coordinatorBotId;
    const limit = input.maxAutoRounds ?? prev.maxAutoRounds;
    const action = "relayAction" in input ? input.relayAction : undefined;
    if (!Number.isInteger(limit) || limit < 0 || limit > 20 || (!boss && limit > 0))
      return yield* invalid("Select a coordinator and an integer limit from 0 to 20.");
    if (
      boss &&
      (input.memberBotIds !== undefined ||
        input.coordinatorBotId !== undefined ||
        input.maxAutoRounds !== undefined)
    ) {
      const [member] =
        yield* sql`SELECT 1 FROM bot_group_members m JOIN bots b ON b.id=m.bot_id WHERE m.group_id=${id} AND b.id=${boss} AND b.status='enabled'`;
      if (!member) return yield* invalid("The coordinator must be an enabled member.");
    }
    yield* sql`INSERT INTO bot_group_relay(group_id, coordinator,max_rounds) VALUES(${id},${boss},${limit})
 ON CONFLICT(group_id) DO UPDATE SET coordinator=excluded.coordinator,max_rounds=excluded.max_rounds`;
    const [removed] =
      yield* sql`SELECT 1 FROM bot_group_dispatch d WHERE group_id=${id} AND state!='closed'
      AND NOT EXISTS(SELECT 1 FROM bot_group_members m WHERE m.group_id=d.group_id AND m.bot_id=d.target)`;
    if (
      removed ||
      action === "reset" ||
      prev.coordinatorBotId !== boss ||
      (!limit && prev.maxAutoRounds)
    )
      yield* invalidate(id);
    if (action === "reset")
      yield* sql`UPDATE bot_group_relay SET used=0,tripped=0 WHERE group_id=${id}`;
    if (action === "pause") {
      yield* sql`DELETE FROM bot_group_turns WHERE group_id=${id} AND status='queued'
        AND id IN (SELECT 'relay:' || run_id FROM bot_group_dispatch WHERE group_id=${id} AND state='queued')`;
      yield* sql`UPDATE bot_group_dispatch SET state='pending' WHERE group_id=${id} AND state='queued'`;
    }
    if (action === "pause" || action === "resume")
      yield* sql`UPDATE bot_group_relay SET paused=${action === "pause" ? 1 : 0} WHERE group_id=${id}`;
  });
  const claimReturn = Effect.fn("BotGroups.claimReturn")(function* (turnId: string) {
    const [match] = yield* sql`SELECT 1 FROM bot_group_dispatch d
      JOIN bot_group_relay r ON r.group_id=d.group_id AND r.generation=d.generation
      JOIN bots b ON b.id=r.coordinator
      JOIN bot_groups g ON g.id=d.group_id
      WHERE d.run_id=${turnId.slice(6)} AND d.state='queued' AND b.status='enabled'
      AND b.can_manage_bots=1 AND r.tripped=0 AND r.paused=0 AND g.status='active'`;
    yield* sql`UPDATE bot_group_dispatch SET state='closed' WHERE run_id=${turnId.slice(6)} AND state='queued'`;
    if (!match)
      yield* sql`UPDATE bot_group_turns SET status='cancelled' WHERE id=${turnId} AND status='queued'`;
    return !!match;
  });
  const authorize = Effect.fn("BotGroups.authorize")(function* (
    thread: ThreadId,
    req: BotControlRequest,
  ) {
    const [row] = yield* sql<{
      coordinator: BotId;
      generation: number;
      tripped: number;
      paused: number;
      used: number;
      max_rounds: number;
    }>`
 SELECT r.* FROM bot_group_relay r JOIN bot_groups g ON r.group_id=g.id JOIN bots b ON r.coordinator=b.id
 JOIN bot_group_members m ON m.bot_id=b.id AND m.group_id=g.id
 WHERE g.id=${req.groupId} AND g.status='active' AND b.status='enabled' AND b.can_manage_bots=1
 AND (EXISTS(SELECT 1 FROM bot_group_turns t WHERE t.group_id=g.id AND t.bot_id=b.id AND t.thread_id=${thread} AND t.thread_id=m.thread_id AND t.status='running')
 OR EXISTS(SELECT 1 FROM bot_runs WHERE bot_id=b.id AND thread_id=${thread} AND status='running'))`.pipe(
      Effect.orDie,
    );
    if (!row) return yield* denied();
    const members = yield* sql<{
      id: BotId;
      name: string;
      status: string;
      template: string | null;
      running: number;
    }>`SELECT b.id,b.name,b.status,json_extract(b.source_json,'$.templateId') AS template,
      EXISTS(SELECT 1 FROM bot_runs WHERE bot_id=b.id AND status='running') AS running FROM bots b JOIN bot_group_members m ON m.bot_id=b.id WHERE m.group_id=${req.groupId} AND b.id!=${row.coordinator} AND b.status!='deleted'`.pipe(
      Effect.orDie,
    );
    if (
      req.action !== "list_bots" &&
      !members.some(
        (b) => b.id === req.botId && (req.action !== "trigger_bot" || b.status === "enabled"),
      )
    )
      return yield* denied();
    return { row, members };
  });
  const history = Effect.fn("BotGroups.dispatchHistory")(function* (
    groupId: string,
    botId: BotId,
    coordinator: BotId,
  ) {
    const rows = yield* sql<{
      runId: BotRunId;
      dispatchId: string | null;
      dispatchedAt: string | null;
    }>`
        SELECT r.id AS runId, d.dispatch_id AS dispatchId, r.started_at AS dispatchedAt
        FROM bot_group_dispatch d FULL JOIN bot_runs r ON r.id=d.run_id AND r.bot_id=d.target
        WHERE (d.group_id=${groupId} AND d.target=${botId})
           OR (d.run_id IS NULL AND r.bot_id=${botId}
               AND json_extract(r.trigger_json,'$.kind')='agent'
               AND (json_extract(r.trigger_json,'$.dispatchGroupId')=${groupId}
                 OR (json_extract(r.trigger_json,'$.dispatchGroupId') IS NULL
                   AND json_extract(r.trigger_json,'$.threadId') IN (
                     SELECT thread_id FROM bot_group_turns WHERE group_id=${groupId}
                     UNION ALL SELECT thread_id FROM bot_runs WHERE bot_id=${coordinator}
                   ))))
        ORDER BY r.started_at DESC, r.rowid DESC LIMIT 21
      `.pipe(Effect.orDie);
    const receipts = rows
      .flatMap(({ runId, dispatchId, dispatchedAt }) =>
        dispatchId && dispatchedAt ? [{ runId, dispatchId, dispatchedAt }] : [],
      )
      .slice(0, 20);
    // Readers need to know why evidence is incomplete, not just that it is: a history with
    // more rows than fit in one window is truncated, while a row that lost its stable dispatch
    // identity or accepted time can no longer verify the cadence it belongs to.
    const incompletenessCauses: Array<"truncated" | "missing_identity"> = [];
    if (rows.length > 20) incompletenessCauses.push("truncated");
    if (rows.some((row) => !row.dispatchId || !row.dispatchedAt))
      incompletenessCauses.push("missing_identity");
    return {
      groupId,
      botId,
      complete: incompletenessCauses.length === 0,
      incompletenessCauses,
      receipts,
    } satisfies BotDispatchHistory;
  });

  const dispatchReceipts = Effect.fn("BotGroups.dispatchReceipts")(
    function* (thread: ThreadId) {
      const rooms = yield* sql<{ group_id: string; coordinator: BotId; template: string | null }>`
      SELECT r.group_id,r.coordinator, json_extract(b.source_json,'$.templateId') AS template
      FROM bot_runs run JOIN bots b ON b.id=run.bot_id
      JOIN bot_group_relay r ON r.coordinator=b.id JOIN bot_groups g ON g.id=r.group_id
      WHERE run.thread_id=${thread} AND run.status='running' AND g.status='active'
    `.pipe(Effect.orDie);
      if (!rooms.length) return yield* denied();
      const groups = yield* Effect.forEach(rooms, ({ group_id: groupId }) =>
        Effect.gen(function* () {
          const { row, members } = yield* authorize(thread, { action: "list_bots", groupId });
          const [removed] = yield* sql`
        SELECT 1 FROM bot_group_dispatch d WHERE group_id=${groupId} AND NOT EXISTS(
          SELECT 1 FROM bot_group_members m JOIN bots b ON b.id=m.bot_id
          WHERE m.group_id=d.group_id AND m.bot_id=d.target AND b.status!='deleted'
        ) LIMIT 1`.pipe(Effect.orDie);
          const [deleted] = yield* sql`
        SELECT 1 FROM bot_group_dispatch d JOIN bots b ON b.id=d.target
        WHERE d.group_id=${groupId} AND b.status='deleted' LIMIT 1`.pipe(Effect.orDie);
          const targets = yield* Effect.forEach(members, (member) =>
            Effect.gen(function* () {
              const record = yield* history(groupId, member.id, row.coordinator);
              const causes: Array<
                "truncated" | "missing_identity" | "target_removed" | "target_deleted"
              > = [...record.incompletenessCauses];
              if (removed) causes.push("target_removed");
              if (deleted) causes.push("target_deleted");
              return {
                ...record,
                complete: causes.length === 0,
                incompletenessCauses: causes,
                templateId: member.template,
                enabled: member.status === "enabled",
                running: !!member.running,
              };
            }),
          );
          return {
            groupId,
            blocked: !!row.paused || !!row.tripped || row.used >= row.max_rounds,
            targets,
          };
        }),
      );
      return {
        coordinatorBotId: rooms[0]!.coordinator,
        coordinatorTemplateId: rooms[0]!.template,
        groups,
      } satisfies BotDispatchScope;
    },
    sql.withTransaction,
    Effect.catchTags({ SqlError: Effect.die }),
  );
  const control = Effect.fn("BotGroups.control")(function* (
    thread: ThreadId,
    req: BotControlRequest,
    hostScope?: { readonly coordinator: BotId; readonly generation: number },
  ) {
    const { row, members } = yield* authorize(thread, req);
    if (req.action === "list_bots")
      return members.map(({ id, name, status }) => ({ id, name, status }));
    if (req.action === "list_runs") {
      if (!req.dispatchHistory) return yield* runs.diagnose(req.botId);
      return yield* history(req.groupId, req.botId, row.coordinator);
    }
    if (req.action === "repair_stuck_run")
      return yield* runs.repair(
        req.botId,
        req.runId,
        req.observedRevision,
        authorize(thread, req).pipe(Effect.asVoid),
      );
    const group = BotGroupId.make(req.groupId);
    if (
      hostScope &&
      (hostScope.coordinator !== row.coordinator || hostScope.generation !== row.generation)
    )
      return yield* denied();
    const hostTarget = hostScope && req.botId;
    if (!(yield* ownsFollowThrough(sql, group, req.dispatchId, "dispatch", hostTarget)))
      return yield* denied();
    const previous = () =>
      sql<{
        run_id: BotRunId;
        target: BotId;
        generation: number;
      }>`SELECT * FROM bot_group_dispatch WHERE group_id=${group} AND dispatch_id=${req.dispatchId}`.pipe(
        Effect.orDie,
      );
    const [prior] = yield* previous();
    if (prior) {
      if (prior.target !== req.botId || prior.generation !== row.generation) return yield* denied();
      return { runId: prior.run_id };
    }
    const trigger = yield* runs.triggerControlled(req.botId, thread, req.input, group, (id) =>
      Effect.gen(function* () {
        const current = (yield* authorize(thread, req)).row;
        if (
          current.generation !== row.generation ||
          current.paused ||
          current.tripped ||
          current.used >= current.max_rounds ||
          !(yield* ownsFollowThrough(sql, group, req.dispatchId, "dispatch", hostTarget))
        )
          return false;
        const [active] =
          yield* sql`SELECT 1 FROM bot_group_dispatch d JOIN bot_runs r ON r.id=d.run_id
          WHERE d.group_id=${group} AND r.status='running'`.pipe(Effect.orDie);
        if (active) return false;
        const [reserved] =
          yield* sql`INSERT INTO bot_group_dispatch(group_id,generation,dispatch_id,run_id,coordinator,target,state)
 VALUES(${group},${row.generation},${req.dispatchId},${id},${current.coordinator},${req.botId},'running') ON CONFLICT DO NOTHING RETURNING run_id`.pipe(
            Effect.orDie,
          );
        if (!reserved) return false;
        yield* sql`UPDATE bot_group_relay SET used=used+1 WHERE group_id=${group}`.pipe(
          Effect.orDie,
        );
        return true;
      }).pipe(Effect.orElseSucceed(() => false)),
    );
    yield* notify(group);
    return { runId: trigger.id };
  });
  const onRunEnded = Effect.fn("BotGroups.onRunEnded")(function* (runId: BotRunId) {
    const [link] = yield* sql<{
      group_id: BotGroupId;
    }>`SELECT group_id FROM bot_group_dispatch WHERE run_id=${runId} AND state IN ('running','pending')`.pipe(
      Effect.orDie,
    );
    if (!link) return;
    const event = yield* bus.readRunEnded(runId);
    if (!event) return;
    const terminal = decodeEnd(event.payload);
    if (terminal._tag === "None" || terminal.value.runId !== runId) return;
    const run = yield* runs.get(runId).pipe(Effect.orElseSucceed(() => null));
    if (
      !run ||
      run.outcome.status === "running" ||
      run.botId !== terminal.value.botId ||
      run.endedAt !== terminal.value.endedAt ||
      run.outcome.status !== terminal.value.outcome.status
    )
      return;
    const id = link.group_id,
      now = DateTime.formatIso(yield* DateTime.now),
      mid = "result:" + runId;
    const text = run.outcome.status === "succeeded" ? run.outcome.summary : run.outcome.status;
    const timedOut = run.outcome.status === "timed_out";
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [r] = yield* sql<{
            coordinator: BotId;
            paused: number;
            tripped: number;
            state: string;
            allowed: number;
          }>`
 SELECT r.coordinator,r.paused,r.tripped,d.state,b.can_manage_bots AND b.status='enabled' AS allowed
 FROM bot_group_dispatch d JOIN bot_group_relay r ON r.group_id=d.group_id AND r.generation=d.generation
 JOIN bot_groups g ON g.id=r.group_id JOIN bots b ON b.id=r.coordinator
 JOIN bot_group_members m ON m.group_id=g.id AND m.bot_id=d.target
 WHERE g.status='active' AND d.run_id=${runId} AND d.target=${run.botId} AND d.state IN ('running','pending')`;
          if (!r) return;
          if (r.state === "running")
            yield* sql`INSERT INTO bot_group_messages(id,group_id,sender_kind,sender_bot_id,sender_thread_id,text,mentions_json,created_at)
 VALUES(${mid},${id},'bot',${run.botId},${run.threadId},${text},'[]',${now})`;
          if (timedOut) yield* sql`UPDATE bot_group_relay SET tripped=1 WHERE group_id=${id}`;
          const state =
            timedOut || r.tripped || !r.allowed ? "closed" : r.paused ? "pending" : "queued";
          yield* sql`UPDATE bot_group_dispatch SET state=${state} WHERE run_id=${runId}`;
          if (state === "queued")
            yield* sql`INSERT INTO bot_group_turns(id,group_id,bot_id,source_message_id,status,position,created_at)
 SELECT ${"relay:" + runId},${id},${r.coordinator},${mid},'queued',COALESCE(MAX(position),0)+1,${now} FROM bot_group_turns WHERE group_id=${id}`;
        }),
      )
      .pipe(Effect.orDie);
    yield* notify(id);
    yield* drain(id);
  });
  const reconcile = Effect.fn("BotGroups.reconcile")(function* (id?: BotGroupId) {
    const links = yield* sql<{
      run_id: BotRunId;
    }>`SELECT run_id FROM bot_group_dispatch WHERE state IN ('running','pending') ${id ? sql`AND group_id=${id}` : sql``}`.pipe(
      Effect.orDie,
    );
    for (const link of links) yield* onRunEnded(link.run_id);
    if (!id) {
      const queued = yield* sql<{
        group_id: BotGroupId;
      }>`SELECT group_id FROM bot_group_dispatch WHERE state='queued'`.pipe(Effect.orDie);
      for (const row of queued) yield* drain(row.group_id);
    }
  });
  // Reconcile after the subscription cursor is fixed so a completion during startup cannot fall between them.
  const listen = (ready: Effect.Effect<void>) =>
    bus.subscribe("refresh.bot.run.ended", ready).pipe(
      Stream.runForEach((msg) => {
        const payload = decodeEnd(msg.payload);
        return payload._tag === "Some" && msg.source.kind === "host"
          ? onRunEnded(payload.value.runId)
          : Effect.void;
      }),
    );
  const coordinatorRun = Effect.fn("BotGroups.coordinatorRun")(function* (
    thread: ThreadId,
    request: BotControlRequest,
  ) {
    const scope = yield* authorize(thread, request);
    const [run] = yield* sql<{ id: BotRunId }>`
      SELECT id FROM bot_runs WHERE thread_id=${thread}
        AND bot_id=${scope.row.coordinator} AND status='running'
    `.pipe(Effect.orDie);
    if (!run) return yield* denied();
    return { ...scope, runId: run.id };
  });

  const escalate = Effect.fn("BotGroups.escalateCoordinatorWork")(function* (
    thread: ThreadId,
    request: Extract<BotCoordinatorAction, { action: "escalate_inbox" }>,
    hostScope?: {
      readonly coordinator: BotId;
      readonly generation: number;
      readonly work: CoordinatorFollowUp;
    },
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const { row, runId, members } = yield* coordinatorRun(thread, {
            action: "list_bots",
            groupId: request.groupId,
          });
          if (
            hostScope &&
            (row.coordinator !== hostScope.coordinator ||
              row.generation !== hostScope.generation ||
              !members.some((member) => member.id === hostScope.work.botId && !member.running))
          )
            return yield* denied();
          if (
            !(yield* ownsFollowThrough(
              sql,
              request.groupId,
              request.dedupeKey,
              "inbox",
              hostScope?.work.botId,
            ))
          )
            return yield* denied();
          const receipt = yield* bus.emit(
            { kind: "bot_run", botId: row.coordinator, botRunId: runId },
            {
              topic: "refresh.inbox",
              dedupeScope: "bot",
              dedupeKey: request.dedupeKey,
              payload: request.payload,
            },
          );
          if (hostScope)
            yield* recordFollowThroughEscalation(sql, hostScope.work, receipt.message.id);
          return receipt;
        }),
      )
      .pipe(Effect.catchTags({ SqlError: Effect.die }));
  });

  const followUp = Effect.fn("BotGroups.followUp")(function* (
    thread: ThreadId,
    request: CoordinatorFollowUp,
  ) {
    const { groupId, botId, input } = request;
    const dispatch = { action: "trigger_bot", groupId, botId, input } as const;
    const { plan, row, members } = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const scope = yield* coordinatorRun(thread, {
            ...dispatch,
            dispatchId: followThroughKey(request.subjectId, request.openedAt, 0),
          });
          const plan = yield* adoptFollowThrough(sql, request, scope.row.coordinator);
          return { ...scope, plan };
        }),
      )
      .pipe(Effect.catchTags({ SqlError: Effect.die }));
    if (plan.kind === "wait" || members.some((member) => member.id === botId && member.running))
      return { action: "wait" };
    if (plan.kind === "escalate") {
      const result = yield* escalate(
        thread,
        {
          action: "escalate_inbox",
          groupId,
          dedupeKey: plan.dedupeKey,
          payload: request.escalation,
        },
        { ...row, work: request },
      );
      return { action: "escalate_inbox", result };
    }
    if (row.paused || row.tripped || row.used >= row.max_rounds || members.some((m) => m.running))
      return { action: "wait" };
    const result = yield* control(thread, { ...dispatch, dispatchId: plan.id }, row);
    return { action: plan.n === 0 ? "dispatch" : "nudge", result };
  });

  const executeCoordinatorAction = Effect.fn("BotGroups.executeCoordinatorAction")(function* (
    thread: ThreadId,
    request: BotCoordinatorAction,
  ) {
    switch (request.action) {
      case "trigger_bot": {
        const decoded = decodeControl(request);
        if (decoded._tag === "None" || decoded.value.action !== "trigger_bot")
          return yield* denied();
        yield* coordinatorRun(thread, decoded.value);
        return yield* control(thread, decoded.value);
      }
      case "escalate_inbox":
        return yield* escalate(thread, request);
      case "follow_up": {
        const decoded = decodeFollowUp(request);
        if (decoded._tag === "None") return yield* denied();
        return yield* followUp(thread, decoded.value);
      }
      default:
        return yield* denied();
    }
  });
  return {
    executeCoordinatorAction,
    claimReturn,
    read,
    configure,
    invalidate,
    control: (thread: ThreadId, request: BotControlRequest) => control(thread, request),
    dispatchReceipts,
    onRunEnded,
    reconcile,
    listen,
  };
};
