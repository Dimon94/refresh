import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DELEGATED_TASK_MOUNT_ID,
  DELEGATED_TASK_SEND_TOOL,
  DELEGATED_TASK_STATUS_TOOL,
  BotId,
  BotNotFoundError,
  BotPatch,
  TaskReport,
  BotRunId,
  BotRunTrigger,
  type EmitInput,
  type MessageSource,
  type TaskCostSnapshot,
  type TopicEmitResult,
} from "@t3tools/contracts/bots";
import { CommandId, ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";
import type * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqlite from "node:sqlite";

import * as ServerConfig from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
} from "../../orchestration-v2/Orchestrator.ts";
import * as BotDatabase from "../BotDatabase.ts";
import { followThroughKey, followThroughMailInboxKey } from "../commitments/followThrough.ts";
import { makeCeoEvidence } from "../groups/ceoEvidence.ts";
import {
  DELEGATED_TASK_TOOLS,
  applyLegacyMailMounts,
  deliveryBusy,
  deliveryOk,
  deliveryTransient,
  make,
  readMailSender,
  type DelegatedTaskDeliveryOutcome,
  type DelegatedTaskDeps,
  type DelegatedTaskReceipt,
  type DelegatedTaskRuns,
} from "./BotMail.ts";
import * as Wakes from "../run/wakeQueue.ts";
import {
  aggregateTaskChainCost,
  formatTaskChainCostSection,
  snapshotBotRunCost,
} from "./taskCost.ts";
import { formatTaskReport, makeThreadDelivery } from "./threadDelivery.ts";

const encodeTrigger = Schema.encodeSync(Schema.fromJsonString(BotRunTrigger));
const decodeTaskReport = Schema.decodeEffect(Schema.fromJsonString(TaskReport));
const decodeBotPatch = Schema.decodeEffect(BotPatch);

const isoNow = Effect.map(DateTime.now, DateTime.formatIso);

const botId = (name: string) => BotId.make(`bot-${name}`);
const threadId = (name: string) => ThreadId.make(`thread-${name}`);

const insertBot = (
  sql: SqlClient.SqlClient,
  id: BotId,
  options: { readonly status?: string; readonly conversationThreadId?: ThreadId | null } = {},
) =>
  sql`
    INSERT INTO bots (id, name, avatar_json, home_project_id, conversation_thread_id,
      model_selection_json, credential_refs_json, allowed_topics_json, source_json,
      manual_prompt, status, created_by_json)
    VALUES (${id}, ${`Bot ${id}`}, '{}', ${`home:${id}`}, ${options.conversationThreadId ?? null},
      '{}', '[]', '[]', '{"kind":"manual"}', 'prompt', ${options.status ?? "enabled"}, '{"kind":"user"}')
  `.pipe(Effect.orDie);

const insertGroupThread = (
  sql: SqlClient.SqlClient,
  input: {
    readonly groupId: string;
    readonly botId: BotId;
    readonly threadId: ThreadId;
    readonly runningTurn: boolean;
  },
) =>
  Effect.gen(function* () {
    const now = yield* isoNow;
    yield* sql`
      INSERT OR IGNORE INTO bot_groups (id, name, epoch, status, created_at, updated_at)
      VALUES (${input.groupId}, 'group', 1, 'active', ${now}, ${now})
    `.pipe(Effect.orDie);
    yield* sql`
      INSERT INTO bot_group_members (group_id, bot_id, thread_id, last_seen_seq, joined_at)
      VALUES (${input.groupId}, ${input.botId}, ${input.threadId}, 0, ${now})
    `.pipe(Effect.orDie);
    if (input.runningTurn) {
      yield* sql`
        INSERT INTO bot_group_turns (id, group_id, bot_id, source_message_id, thread_id, status, position, created_at)
        VALUES (${`turn-${input.threadId}`}, ${input.groupId}, ${input.botId}, 'msg', ${input.threadId}, 'running', 0, ${now})
      `.pipe(Effect.orDie);
    }
  });

/** The real wake queue without a window; a free target starts its Run at once. */
const fakeRequestWake = (
  sql: SqlClient.SqlClient,
  random: SecureRandom.SecureRandom["Service"],
): DelegatedTaskRuns["requestWake"] =>
  Effect.fnUntraced(function* (request) {
    const startedAt = yield* isoNow;
    const ticket = yield* Wakes.enqueue(sql, random, {
      ...request,
      now: DateTime.toEpochMillis(DateTime.makeUnsafe(startedAt)),
    }).pipe(Effect.provideService(Wakes.BotWakeWindow, 0));
    if (ticket === undefined) {
      const [bot] = yield* sql`
        SELECT id FROM bots WHERE id = ${request.botId} AND status <> 'deleted'
      `.pipe(Effect.orDie);
      return bot === undefined ? yield* new BotNotFoundError({ botId: request.botId }) : undefined;
    }
    const started = yield* sql`
      INSERT INTO bot_runs (id, bot_id, trigger_json, input, started_at, status)
      VALUES (${ticket.runId}, ${request.botId}, ${encodeTrigger(request.trigger)},
        ${request.input ?? null}, ${startedAt}, 'running')
      ON CONFLICT DO NOTHING RETURNING id
    `.pipe(Effect.orDie);
    if (started.length > 0)
      yield* sql`
        UPDATE bot_wake_queue SET state = 'dispatched' WHERE batch_run_id = ${ticket.runId}
      `.pipe(Effect.orDie);
    return ticket;
  });

const endRun = (
  sql: SqlClient.SqlClient,
  runId: BotRunId,
  status: "succeeded" | "errored" | "timed_out" | "silent_failure",
  details: { readonly summary?: string; readonly reason?: string } = {},
) =>
  Effect.gen(function* () {
    const now = yield* isoNow;
    yield* sql`
      UPDATE bot_runs SET status = ${status}, ended_at = ${now},
        finish_summary = ${details.summary ?? null}, error_reason = ${details.reason ?? null}
      WHERE id = ${runId}
    `.pipe(Effect.orDie);
  });

const setup = Effect.gen(function* () {
  const sql = yield* BotDatabase.BotDatabase;
  const wake = yield* BotDatabase.DelegatedTaskWake;
  const deliveries: DelegatedTaskReceipt[] = [];
  const lastAssistantTexts = new Map<BotRunId, string>();
  // Tests can flip this to make the run delivery adapter report a transient
  // miss (busy sender) or a permanent failure.
  const deliveryResult: {
    run: DelegatedTaskDeliveryOutcome;
    thread: DelegatedTaskDeliveryOutcome;
  } = { run: deliveryOk, thread: deliveryOk };
  const emitCalls: Array<{ source: MessageSource; input: EmitInput }> = [];
  const emitIds = new Map<string, number>();
  const emit = ((source: MessageSource, input: EmitInput) =>
    Effect.sync((): TopicEmitResult => {
      const key = `${input.topic}:${input.dedupeKey ?? ""}`;
      let index = emitIds.get(key);
      if (index === undefined) {
        emitCalls.push({ source, input });
        index = emitCalls.length;
        emitIds.set(key, index);
      }
      return {
        message: {
          id: `inbox-${index}`,
          seq: index,
          topic: input.topic,
          source,
          dedupeKey: input.dedupeKey ?? "",
          payload: input.payload,
          createdAt: "",
        },
        duplicate: index !== emitCalls.length,
      } as TopicEmitResult;
    })) as DelegatedTaskDeps["bus"]["emit"];
  const mail = make({
    sql,
    runs: { requestWake: fakeRequestWake(sql, yield* SecureRandom.SecureRandom) },
    bus: { subscribe: () => Stream.never, emit },
    wake,
    lastAssistantText: (runId) => Effect.succeed(lastAssistantTexts.get(runId)),
    delivery: {
      group: (receipt) =>
        Effect.sync(() => {
          deliveries.push(receipt);
          return deliveryOk;
        }),
      thread: (receipt) =>
        Effect.sync(() => {
          deliveries.push(receipt);
          return deliveryResult.thread;
        }),
      run: (receipt) =>
        Effect.sync(() => {
          deliveries.push(receipt);
          return deliveryResult.run;
        }),
    },
  });
  return { sql, mail, deliveries, deliveryResult, emitCalls, lastAssistantTexts };
});

const insertRunningRun = (sql: SqlClient.SqlClient, bot: BotId, thread: ThreadId, runId: string) =>
  Effect.gen(function* () {
    const now = yield* isoNow;
    yield* sql`
      INSERT INTO bot_runs (id, bot_id, trigger_json, input, thread_id, started_at, status)
      VALUES (${runId}, ${bot}, '{"kind":"manual","by":"user"}', NULL, ${thread}, ${now}, 'running')
    `;
  }).pipe(Effect.orDie);

const OPENED_AT = "2026-01-01T00:00:00.000Z";

const followUpInput = (target: BotId, subjectId: string) => ({
  action: "follow_up",
  botId: target,
  subjectId,
  openedAt: OPENED_AT,
  input: "check on the subject",
  escalation: {
    title: "stalled subject",
    detail: "no reply after repeated nudges",
    basis: "follow-up slots exhausted",
    proposedAction: "review the subject",
  },
});

const deniedResult = { _tag: "BotValidationError", message: "Coordinator access denied." };

const rowCounts = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const [mailRow] = yield* sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM delegated_tasks
    `;
    const [workRow] = yield* sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM delegated_task_follow_up_work
    `;
    const [slotRow] = yield* sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM delegated_task_follow_up_slots
    `;
    return { mail: mailRow?.count, work: workRow?.count, slots: slotRow?.count };
  }).pipe(Effect.orDie);

const sentResult = (outcome: { readonly action: string; readonly result?: unknown }) => {
  if (!("result" in outcome) || outcome.result === undefined)
    throw new Error(`expected a sent follow-up, got ${outcome.action}`);
  return outcome.result as {
    readonly taskId: string;
    readonly rootTaskId: string;
    readonly runId: BotRunId;
    readonly deduped: boolean;
  };
};

const withBotDb = <A, E, R>(test: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "botmail-" });
    return yield* test.pipe(
      Effect.provide(BotDatabase.layer.pipe(Layer.provide(ServerConfig.layerTest(home, home)))),
    );
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

it.effect("send derives the sender and receipt target from the caller thread", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail } = yield* setup;
      const target = botId("target");
      yield* insertBot(sql, target);

      const cases = [
        { kind: "group turn", runningTurn: true, expected: { kind: "group" } },
        { kind: "group member", runningTurn: false, expected: { kind: "group" } },
        { kind: "run", expected: { kind: "run" } },
        { kind: "conversation", expected: { kind: "thread" } },
        { kind: "link", expected: { kind: "thread" } },
      ] as const;
      const sent: Array<{ kind: string; replyTo: unknown }> = [];
      for (const [index, testCase] of cases.entries()) {
        const sender = botId(`sender-${index}`);
        const caller = threadId(`caller-${index}`);
        const targetForCase = botId(`target-${index}`);
        yield* insertBot(sql, sender);
        yield* insertBot(sql, targetForCase);
        if (testCase.kind === "group turn" || testCase.kind === "group member") {
          yield* insertGroupThread(sql, {
            groupId: `group-${index}`,
            botId: sender,
            threadId: caller,
            runningTurn: testCase.runningTurn,
          });
        } else if (testCase.kind === "run") {
          const now = yield* isoNow;
          yield* sql`
            INSERT INTO bot_runs (id, bot_id, trigger_json, input, thread_id, started_at, status)
            VALUES (${`run-${index}`}, ${sender}, '{"kind":"manual","by":"user"}', NULL, ${caller}, ${now}, 'running')
          `.pipe(Effect.orDie);
        } else if (testCase.kind === "conversation") {
          yield* sql`UPDATE bots SET conversation_thread_id = ${caller} WHERE id = ${sender}`.pipe(
            Effect.orDie,
          );
        } else {
          const now = yield* isoNow;
          yield* sql`
            INSERT INTO bot_thread_links (bot_id, thread_id, relation, at)
            VALUES (${sender}, ${caller}, 'conversation', ${now})
          `.pipe(Effect.orDie);
        }
        const result = yield* mail.send(caller, { toBotId: targetForCase, text: "hello" });
        expect(result.deduped).toBe(false);
        expect(result.replyTo.kind).toBe(testCase.expected.kind);
        sent.push({ kind: testCase.kind, replyTo: result.replyTo });
        // The caller is the sender: input can never redirect the receipt elsewhere.
        const [row] = yield* sql<{ from_bot_id: string; to_bot_id: string }>`
          SELECT from_bot_id, to_bot_id FROM delegated_tasks WHERE id = ${result.taskId}
        `.pipe(Effect.orDie);
        expect(row).toEqual({ from_bot_id: sender, to_bot_id: targetForCase });
        yield* endRun(sql, result.runId, "succeeded", { summary: "done" });
      }
      expect(sent).toHaveLength(5);
      expect(sent[0]?.replyTo).toEqual({ kind: "group", groupId: "group-0" });
      expect(sent[3]?.replyTo).toMatchObject({ kind: "thread" });

      // A thread no Bot owns cannot send mail.
      yield* insertBot(sql, botId("lonely-target"));
      const rejected = yield* Effect.flip(
        mail.send(threadId("no-bot"), { toBotId: botId("lonely-target"), text: "hi" }),
      );
      expect(rejected._tag).toBe("BotValidationError");

      // A Bot cannot mail itself.
      const selfish = botId("selfish");
      yield* insertBot(sql, selfish, { conversationThreadId: threadId("self-thread") });
      const selfMail = yield* Effect.flip(
        mail.send(threadId("self-thread"), { toBotId: selfish, text: "hi" }),
      );
      expect(selfMail._tag).toBe("BotValidationError");

      // Disabled targets are not found.
      const disabled = botId("disabled");
      yield* insertBot(sql, disabled, { status: "disabled" });
      const missing = yield* Effect.flip(
        mail.send(threadId("self-thread"), { toBotId: disabled, text: "hi" }),
      );
      expect(missing._tag).toBe("BotNotFoundError");
    }),
  ),
);

it.effect("a repeated dispatchKey returns the original delegated task without a new run", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail } = yield* setup;
      const sender = botId("sender");
      const target = botId("target");
      yield* insertBot(sql, sender, { conversationThreadId: threadId("sender-chat") });
      yield* insertBot(sql, target);
      const caller = threadId("sender-chat");

      const first = yield* mail.send(caller, {
        toBotId: target,
        text: "first",
        dispatchKey: "key-1",
      });
      expect(first.deduped).toBe(false);
      const second = yield* mail.send(caller, {
        toBotId: target,
        text: "first again",
        dispatchKey: "key-1",
      });
      expect(second).toEqual({ ...first, deduped: true });

      const mailCount = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM delegated_tasks WHERE from_bot_id = ${sender}
      `.pipe(Effect.orDie);
      expect(mailCount[0]?.count).toBe(1);

      // A different key is a new mail once the target is free again.
      yield* endRun(sql, first.runId, "succeeded", { summary: "done" });
      const third = yield* mail.send(caller, {
        toBotId: target,
        text: "second",
        dispatchKey: "key-2",
      });
      expect(third.deduped).toBe(false);
      expect(third.taskId).not.toBe(first.taskId);
      const after = yield* readMailSender(sql, sender, true);
      expect(after.paused).toBe(false);
      expect(after.tripped).toBe(false);
    }),
  ),
);

it.effect(
  "concurrent sends to different targets succeed while one target stays single-flight",
  () =>
    withBotDb(
      Effect.gen(function* () {
        const { sql, mail } = yield* setup;
        const sender = botId("sender");
        yield* insertBot(sql, sender, { conversationThreadId: threadId("sender-chat") });
        for (const name of ["alpha", "beta"]) yield* insertBot(sql, botId(name));
        const caller = threadId("sender-chat");

        const [alpha, beta] = yield* Effect.all(
          [
            mail.send(caller, { toBotId: botId("alpha"), text: "to alpha" }),
            mail.send(caller, { toBotId: botId("beta"), text: "to beta" }),
          ],
          { concurrency: 2 },
        );
        expect(alpha.deduped).toBe(false);
        expect(beta.deduped).toBe(false);

        // Free the target so the race below contends on the run reservation itself.
        yield* endRun(sql, alpha.runId, "succeeded", { summary: "done" });

        // Two concurrent delegated tasks to the same target share one Run; each gets its own receipt.
        const [first, second] = yield* Effect.all(
          [
            mail.send(caller, { toBotId: botId("alpha"), text: "race a" }),
            mail.send(caller, { toBotId: botId("alpha"), text: "race b" }),
          ],
          { concurrency: 2 },
        );
        expect(first.taskId).not.toBe(second.taskId);
      }),
    ),
);

it.effect("DD-1013 tasks queued behind a busy Bot get their own Runs and receipts", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries } = yield* setup;
      const target = botId("target");
      yield* insertBot(sql, target);
      yield* insertRunningRun(sql, target, threadId("target-run"), "run-busy");
      const sent = [];
      for (const name of ["alpha", "beta"]) {
        yield* insertBot(sql, botId(name), { conversationThreadId: threadId(`${name}-chat`) });
        sent.push(yield* mail.send(threadId(`${name}-chat`), { toBotId: target, text: name }));
      }
      expect(new Set(sent.map((entry) => entry.runId)).size).toBe(2);
      yield* endRun(sql, "run-busy" as BotRunId, "succeeded");
      for (const { runId, taskId } of sent) {
        const now = yield* isoNow;
        yield* sql`
          INSERT INTO bot_runs (id, bot_id, trigger_json, input, started_at, status)
          VALUES (${runId}, ${target}, '{"kind":"manual","by":"user"}', NULL, ${now}, 'running')
        `.pipe(Effect.orDie);
        yield* endRun(sql, runId, "succeeded", { summary: `handled ${taskId}` });
        yield* mail.onRunEnded(runId);
        yield* mail.onRunEnded(runId);
      }
      expect(deliveries.map((receipt) => receipt.mailId)).toEqual(
        sent.map((entry) => entry.taskId),
      );
      expect(yield* sql`SELECT state, receipt_summary FROM delegated_tasks ORDER BY rowid`).toEqual(
        sent.map(({ taskId }) => ({ state: "delivered", receipt_summary: `handled ${taskId}` })),
      );
    }),
  ),
);

it.effect("a busy sender keeps the receipt pending and a later reconcile delivers it once", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries, deliveryResult } = yield* setup;
      const sender = botId("sender");
      const target = botId("target");
      yield* insertBot(sql, sender);
      yield* insertBot(sql, target);
      // The caller is one of the sender's own runs, so the receipt replies to that run.
      const caller = threadId("caller-run");
      const now = yield* isoNow;
      yield* sql`
          INSERT INTO bot_runs (id, bot_id, trigger_json, input, thread_id, started_at, status)
          VALUES ('run-caller', ${sender}, '{"kind":"manual","by":"user"}', NULL, ${caller}, ${now}, 'running')
        `.pipe(Effect.orDie);

      const sent = yield* mail.send(caller, { toBotId: target, text: "work" });
      yield* endRun(sql, sent.runId, "succeeded", { summary: "done" });

      // The sender is busy: the delivery adapter reports a busy wait, not a miss.
      deliveryResult.run = deliveryBusy("Sender is busy.");
      yield* mail.onRunEnded(sent.runId);
      const [pendingRow] = yield* sql<{ state: string }>`
          SELECT state FROM delegated_tasks WHERE id = ${sent.taskId}
        `.pipe(Effect.orDie);
      expect(pendingRow?.state).toBe("pending");
      expect(deliveries).toHaveLength(1);

      // Busy waits leave the receipt due immediately and consume no retry budget, so
      // the sender's next run end — or any scan — retries without a backoff gate.
      deliveryResult.run = deliveryOk;
      yield* mail.reconcile(sender);
      const [deliveredRow] = yield* sql<{ state: string }>`
          SELECT state FROM delegated_tasks WHERE id = ${sent.taskId}
        `.pipe(Effect.orDie);
      expect(deliveredRow?.state).toBe("delivered");
      expect(deliveries).toHaveLength(2);
      yield* mail.reconcile(sender);
      expect(deliveries).toHaveLength(2);
    }),
  ),
);

it.effect("pause holds the receipt and resume delivers it exactly once", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries } = yield* setup;
      const sender = botId("sender");
      const target = botId("target");
      yield* insertBot(sql, sender, { conversationThreadId: threadId("sender-chat") });
      yield* insertBot(sql, target);
      const caller = threadId("sender-chat");

      yield* mail.applyAction(sender, { action: "pause" });
      const pausedSend = yield* Effect.flip(
        mail.send(caller, { toBotId: target, text: "blocked" }),
      );
      expect(pausedSend._tag).toBe("BotValidationError");
      yield* mail.applyAction(sender, { action: "resume" });

      const sent = yield* mail.send(caller, { toBotId: target, text: "work" });
      yield* mail.applyAction(sender, { action: "pause" });
      yield* endRun(sql, sent.runId, "succeeded", { summary: "finished the work" });
      yield* mail.onRunEnded(sent.runId);

      const pending = yield* mail.status(caller, sent.taskId);
      expect(pending.mail).toMatchObject({
        state: "pending",
        receiptStatus: "succeeded",
        receiptSummary: "finished the work",
      });
      expect(deliveries).toHaveLength(0);

      yield* mail.applyAction(sender, { action: "resume" });
      // Resuming publishes the wake; the listener reconciles the sender. The test drives
      // that reconcile directly, twice, to prove the wake happens at most once.
      yield* mail.reconcile(sender);
      yield* mail.reconcile(sender);
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).toMatchObject({
        mailId: sent.taskId,
        fromBotId: sender,
        toBotId: target,
        runId: sent.runId,
        replyTo: { kind: "thread", threadId: caller },
        status: "succeeded",
        summary: "finished the work",
      });
      const delivered = yield* mail.status(caller, sent.taskId);
      expect(delivered.mail?.state).toBe("delivered");
    }),
  ),
);

it.effect("a timed out run trips the breaker and stops further sends", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries } = yield* setup;
      const sender = botId("sender");
      const target = botId("target");
      yield* insertBot(sql, sender, { conversationThreadId: threadId("sender-chat") });
      yield* insertBot(sql, target);
      const caller = threadId("sender-chat");

      const sent = yield* mail.send(caller, { toBotId: target, text: "work" });
      yield* endRun(sql, sent.runId, "timed_out");
      yield* mail.onRunEnded(sent.runId);

      const state = yield* mail.status(caller);
      expect(state.sender.tripped).toBe(true);
      expect(state.mails[0]).toMatchObject({ state: "delivered", receiptStatus: "timed_out" });
      expect(deliveries).toHaveLength(1);

      const tripped = yield* Effect.flip(mail.send(caller, { toBotId: target, text: "more" }));
      expect(tripped._tag).toBe("BotValidationError");
      expect(tripped.message).toContain("tripped");
    }),
  ),
);

it.effect("reset restores the budget, bumps the generation and isolates late receipts", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries } = yield* setup;
      const sender = botId("sender");
      const target = botId("target");
      yield* insertBot(sql, sender, { conversationThreadId: threadId("sender-chat") });
      yield* insertBot(sql, target);
      const caller = threadId("sender-chat");

      const sent = yield* mail.send(caller, { toBotId: target, text: "work" });
      yield* endRun(sql, sent.runId, "succeeded", { summary: "late" });

      yield* mail.applyAction(sender, { action: "reset" });
      const reset = yield* readMailSender(sql, sender, true);
      expect(reset.paused).toBe(false);
      expect(reset.tripped).toBe(false);
      expect(reset.tripped).toBe(false);
      const [row] = yield* sql<{
        generation: number;
        state: string;
        receipt_status: string | null;
      }>`
        SELECT generation, state, receipt_status FROM delegated_tasks WHERE id = ${sent.taskId}
      `.pipe(Effect.orDie);
      expect(row).toMatchObject({ generation: 0, state: "closed", receipt_status: null });
      const [senderRow] = yield* sql<{ generation: number }>`
        SELECT generation FROM delegated_task_senders WHERE bot_id = ${sender}
      `.pipe(Effect.orDie);
      expect(senderRow?.generation).toBe(1);

      // The run end arriving after the reset is a late receipt: no wake, no delivery,
      // and the closed mail gains no receipt.
      yield* mail.onRunEnded(sent.runId);
      expect(deliveries).toHaveLength(0);
      const [after] = yield* sql<{ state: string; receipt_status: string | null }>`
        SELECT state, receipt_status FROM delegated_tasks WHERE id = ${sent.taskId}
      `.pipe(Effect.orDie);
      expect(after).toMatchObject({ state: "closed", receipt_status: null });

      // The next send belongs to the new generation.
      const next = yield* mail.send(caller, { toBotId: target, text: "fresh" });
      const [fresh] = yield* sql<{ generation: number }>`
        SELECT generation FROM delegated_tasks WHERE id = ${next.taskId}
      `.pipe(Effect.orDie);
      expect(fresh?.generation).toBe(1);
    }),
  ),
);

it.effect("DD-951: transient misses retry bounded times with backoff, then fail terminally", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries, deliveryResult } = yield* setup;
      const sender = botId("sender");
      const target = botId("target");
      yield* insertBot(sql, sender);
      yield* insertBot(sql, target);
      const caller = threadId("caller-run");
      const runNow = yield* isoNow;
      yield* sql`
          INSERT INTO bot_runs (id, bot_id, trigger_json, input, thread_id, started_at, status)
          VALUES ('run-caller', ${sender}, '{"kind":"manual","by":"user"}', NULL, ${caller}, ${runNow}, 'running')
        `.pipe(Effect.orDie);

      // The transient outcome is flipped before the send so every attempt — including
      // the inline post-persist pass — misses delivery.
      deliveryResult.run = deliveryTransient("Sender is busy.");
      const sent = yield* mail.send(caller, { toBotId: target, text: "work" });
      yield* endRun(sql, sent.runId, "succeeded", { summary: "done" });
      yield* mail.onRunEnded(sent.runId);

      // Attempt one happened inline. Backoff is exponential in wall-clock time, so the
      // test advances the clock rather than waiting.
      expect(deliveries).toHaveLength(1);
      for (const attempt of [2, 3]) {
        yield* TestClock.adjust(`${10 * 2 ** (attempt - 2)} seconds`);
        yield* mail.reconcile(sender);
        expect(deliveries).toHaveLength(attempt);
      }
      // After three attempts the receipt is terminally failed with a visible reason,
      // never delivered again, and reset keeps it terminal.
      yield* TestClock.adjust("40 seconds");
      yield* mail.reconcile(sender);
      expect(deliveries).toHaveLength(3);
      const [row] = yield* sql<{
        state: string;
        attempts: number;
        failure_reason: string | null;
        lease_owner: string | null;
      }>`
        SELECT state, attempts, failure_reason, lease_owner FROM delegated_tasks WHERE id = ${sent.taskId}
      `.pipe(Effect.orDie);
      expect(row).toMatchObject({
        state: "failed",
        attempts: 3,
        failure_reason: "Sender is busy.",
        lease_owner: null,
      });
      const status = yield* mail.status(caller, sent.taskId);
      expect(status.mail).toMatchObject({ state: "failed", failureReason: "Sender is busy." });

      deliveryResult.run = deliveryOk;
      yield* mail.reconcile(sender);
      expect(deliveries).toHaveLength(3);
      yield* mail.applyAction(sender, { action: "reset" });
      const [afterReset] = yield* sql<{ state: string }>`
        SELECT state FROM delegated_tasks WHERE id = ${sent.taskId}
      `.pipe(Effect.orDie);
      expect(afterReset?.state).toBe("failed");
    }),
  ),
);

it.effect(
  "DD-951 SPEC-P1-1: busy waits retry past the third scan without ever failing terminally",
  () =>
    withBotDb(
      Effect.gen(function* () {
        const { sql, mail, deliveries, deliveryResult } = yield* setup;
        const sender = botId("sender");
        const target = botId("target");
        yield* insertBot(sql, sender);
        yield* insertBot(sql, target);
        const caller = threadId("caller-run");
        const runNow = yield* isoNow;
        yield* sql`
          INSERT INTO bot_runs (id, bot_id, trigger_json, input, thread_id, started_at, status)
          VALUES ('run-caller', ${sender}, '{"kind":"manual","by":"user"}', NULL, ${caller}, ${runNow}, 'running')
        `.pipe(Effect.orDie);

        // The sender stays busy across far more scans than the three-attempt miss
        // budget: a wait is not a miss, so the receipt must stay pending and due.
        deliveryResult.run = deliveryBusy("Sender is busy.");
        const sent = yield* mail.send(caller, { toBotId: target, text: "work" });
        yield* endRun(sql, sent.runId, "succeeded", { summary: "done" });
        yield* mail.onRunEnded(sent.runId);
        for (const round of [1, 2, 3, 4, 5]) {
          yield* mail.reconcile(sender);
          expect(deliveries).toHaveLength(1 + round);
          const [row] = yield* sql<{ state: string; failure_reason: string | null }>`
          SELECT state, failure_reason FROM delegated_tasks WHERE id = ${sent.taskId}
        `.pipe(Effect.orDie);
          expect(row?.state).toBe("pending");
          expect(row?.failure_reason).toBeNull();
        }

        // Once the sender's run is free the receipt delivers, still within the same
        // mail identity and without having burned the terminal-failure budget.
        deliveryResult.run = deliveryOk;
        yield* mail.reconcile(sender);
        const [row] = yield* sql<{ state: string }>`
        SELECT state FROM delegated_tasks WHERE id = ${sent.taskId}
      `.pipe(Effect.orDie);
        expect(row?.state).toBe("delivered");
        expect(deliveries).toHaveLength(7);
      }),
    ),
);

it.effect(
  "DD-951 repair: busy waits consume no attempts, so a transient miss after repeated busy stays pending",
  () =>
    withBotDb(
      Effect.gen(function* () {
        const { sql, mail, deliveries, deliveryResult } = yield* setup;
        const sender = botId("sender");
        const target = botId("target");
        yield* insertBot(sql, sender);
        yield* insertBot(sql, target);
        const caller = threadId("caller-run");
        const runNow = yield* isoNow;
        yield* sql`
          INSERT INTO bot_runs (id, bot_id, trigger_json, input, thread_id, started_at, status)
          VALUES ('run-caller', ${sender}, '{"kind":"manual","by":"user"}', NULL, ${caller}, ${runNow}, 'running')
        `.pipe(Effect.orDie);

        // Five busy scans: none of them may count toward the three-attempt
        // terminal-failure budget.
        deliveryResult.run = deliveryBusy("Sender is busy.");
        const sent = yield* mail.send(caller, { toBotId: target, text: "work" });
        yield* endRun(sql, sent.runId, "succeeded", { summary: "done" });
        yield* mail.onRunEnded(sent.runId);
        for (const round of [1, 2, 3, 4, 5]) {
          yield* mail.reconcile(sender);
          expect(deliveries).toHaveLength(1 + round);
          const [row] = yield* sql<{ state: string; attempts: number }>`
            SELECT state, attempts FROM delegated_tasks WHERE id = ${sent.taskId}
          `.pipe(Effect.orDie);
          expect(row).toMatchObject({ state: "pending", attempts: 0 });
        }

        // The first genuine miss after the busy stretch is attempt one: the receipt
        // stays pending behind its backoff instead of failing terminally.
        deliveryResult.run = deliveryTransient("SQL contention.");
        yield* mail.reconcile(sender);
        expect(deliveries).toHaveLength(7);
        const [firstMiss] = yield* sql<{ state: string; attempts: number }>`
          SELECT state, attempts FROM delegated_tasks WHERE id = ${sent.taskId}
        `.pipe(Effect.orDie);
        expect(firstMiss).toMatchObject({ state: "pending", attempts: 1 });

        // The bounded budget still applies to genuine misses: the third one is
        // terminally failed, exactly as without any busy stretch.
        yield* TestClock.adjust("10 seconds");
        yield* mail.reconcile(sender);
        yield* TestClock.adjust("20 seconds");
        yield* mail.reconcile(sender);
        expect(deliveries).toHaveLength(9);
        const [row] = yield* sql<{ state: string; attempts: number }>`
          SELECT state, attempts FROM delegated_tasks WHERE id = ${sent.taskId}
        `.pipe(Effect.orDie);
        expect(row).toMatchObject({ state: "failed", attempts: 3 });
      }),
    ),
);

it.effect("DD-951: a permanent delivery error fails immediately without retries", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries, deliveryResult } = yield* setup;
      const sender = botId("sender");
      const target = botId("target");
      yield* insertBot(sql, sender);
      yield* insertBot(sql, target);
      const caller = threadId("caller-run");
      const runNow = yield* isoNow;
      yield* sql`
          INSERT INTO bot_runs (id, bot_id, trigger_json, input, thread_id, started_at, status)
          VALUES ('run-caller', ${sender}, '{"kind":"manual","by":"user"}', NULL, ${caller}, ${runNow}, 'running')
        `.pipe(Effect.orDie);

      // The permanent target is known before the mail is sent, so the very first
      // attempt — including the post-persist pass — fails terminally.
      deliveryResult.run = {
        ok: false,
        permanent: true,
        reason: "The target thread no longer exists.",
      };
      const sent = yield* mail.send(caller, { toBotId: target, text: "work" });
      yield* endRun(sql, sent.runId, "succeeded", { summary: "done" });
      yield* mail.onRunEnded(sent.runId);

      expect(deliveries).toHaveLength(1);
      const [row] = yield* sql<{ state: string; attempts: number }>`
        SELECT state, attempts FROM delegated_tasks WHERE id = ${sent.taskId}
      `.pipe(Effect.orDie);
      expect(row).toMatchObject({ state: "failed", attempts: 1 });

      // Terminal failure means no further attempts, even after backoff windows pass.
      yield* TestClock.adjust("10 minutes");
      yield* mail.reconcile(sender);
      expect(deliveries).toHaveLength(1);
      const status = yield* mail.status(caller, sent.taskId);
      expect(status.mail).toMatchObject({
        state: "failed",
        failureReason: "The target thread no longer exists.",
      });
    }),
  ),
);

// DD-951 P1-2: the real thread adapter must not read every dispatch error as a
// permanent unwritable target. Only explicit deleted/archived refusals are permanent;
// infrastructure causes (SQL contention, id allocation, provider lookups) and the
// recoverable queue refusals keep the bounded retry path instead of losing the receipt.
const threadReceipt = (mailId: string): DelegatedTaskReceipt => ({
  mailId,
  fromBotId: botId("sender"),
  toBotId: botId("target"),
  runId: BotRunId.make(`run-${mailId}`),
  replyTo: { kind: "thread", threadId: threadId("target-chat") },
  status: "succeeded",
  summary: "done",
  report: {
    taskId: mailId,
    rootTaskId: mailId,
    parentTaskId: null,
    requesterBotId: botId("sender"),
    executorBotId: botId("target"),
    executorThreadId: null,
    executorRunId: BotRunId.make(`run-${mailId}`),
    status: "completed",
    summary: "done",
    artifacts: [],
    questions: [],
    synthesized: false,
  },
});

const dispatchError = (cause: unknown) =>
  new OrchestratorDispatchError({
    commandId: CommandId.make("cmd-test"),
    commandType: "message.dispatch",
    cause,
  });

const deliverWithError = (
  error:
    | OrchestratorDispatchError
    | OrchestratorCommandRejectedError
    | OrchestratorCommandPreviouslyRejectedError,
) => makeThreadDelivery((() => Effect.fail(error)) as never)(threadReceipt("mail-err"));

it.effect("DD-951 P1-2: deleted or archived thread refusals fail the receipt permanently", () =>
  Effect.gen(function* () {
    for (const refusal of [
      `Thread ${threadId("target-chat")} is deleted.`,
      `Thread ${threadId("target-chat")} is archived.`,
      `Thread ${threadId("target-chat")} is archived or deleted.`,
    ]) {
      const outcome = yield* deliverWithError(dispatchError(refusal));
      expect(outcome).toMatchObject({ ok: false, permanent: true });
    }
    // The refusal may arrive under however many dispatch errors wrapped it on the way out.
    const nested = yield* deliverWithError(
      dispatchError(dispatchError(`Thread ${threadId("target-chat")} is deleted.`)),
    );
    expect(nested).toMatchObject({ ok: false, permanent: true });
  }),
);

it.effect("DD-951 P1-2: infrastructure dispatch failures stay transient and retryable", () =>
  Effect.gen(function* () {
    const infraCauses = [
      new Error("SqlError: database is locked"),
      new Error("failed to allocate an id"),
      new Error("provider instance lookup failed"),
    ];
    for (const cause of infraCauses) {
      const outcome = yield* deliverWithError(dispatchError(cause));
      expect(outcome).toMatchObject({ ok: false, permanent: false });
    }
    // Nested wrapping must not turn infrastructure into a permanent refusal either.
    const nested = yield* deliverWithError(
      dispatchError(dispatchError(new Error("SqlError: database is locked"))),
    );
    expect(nested).toMatchObject({ ok: false, permanent: false });
    // Refusal strings that resolve on retry are waits, not permanent targets.
    for (const refusal of [
      `Thread ${threadId("target-chat")} is still preparing its worktree. Send the message once its worktree is set up.`,
      "Continue the limited thread before resuming its queue.",
      `Thread ${threadId("target-chat")} is already archived.`,
    ]) {
      const outcome = yield* deliverWithError(dispatchError(refusal));
      expect(outcome).toMatchObject({ ok: false, permanent: false });
    }
  }),
);

it.effect("DD-951 P1-2: rejected receipts stay permanent", () =>
  Effect.gen(function* () {
    const rejected = yield* deliverWithError(
      new OrchestratorCommandRejectedError({
        commandId: CommandId.make("cmd-test"),
        commandType: "message.dispatch",
        cause: "rejected",
      }),
    );
    expect(rejected).toMatchObject({ ok: false, permanent: true });
    const previouslyRejected = yield* deliverWithError(
      new OrchestratorCommandPreviouslyRejectedError({
        commandId: CommandId.make("cmd-test"),
        commandType: "message.dispatch",
        detail: "the target thread is deleted",
      }),
    );
    expect(previouslyRejected).toMatchObject({ ok: false, permanent: true });
  }),
);

it.effect(
  "DD-951 P1-2: the wired adapter dispatches the receipt command and confirms delivery",
  () =>
    Effect.gen(function* () {
      const commands: Array<{ type: string; commandId: string; threadId: string }> = [];
      const deliver = makeThreadDelivery(((command: {
        type: string;
        commandId: string;
        threadId: string;
      }) => {
        commands.push(command);
        return Effect.succeed({ sequence: 1, storedEvents: [] });
      }) as never);
      const outcome = yield* deliver(threadReceipt("mail-ok"));
      expect(outcome).toEqual({ ok: true });
      expect(commands).toHaveLength(1);
      expect(commands[0]).toMatchObject({
        type: "message.dispatch",
        commandId: "bot-mail-receipt:mail-ok",
        threadId: threadId("target-chat"),
      });
    }),
);

it.effect("DD-951: a dead worker's expired lease is reclaimed; a live lease is not", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries } = yield* setup;
      const sender = botId("sender");
      const target = botId("target");
      yield* insertBot(sql, sender, { conversationThreadId: threadId("sender-chat") });
      yield* insertBot(sql, target);
      const caller = threadId("sender-chat");

      const sent = yield* mail.send(caller, { toBotId: target, text: "work" });
      yield* endRun(sql, sent.runId, "succeeded", { summary: "done" });

      // The worker died mid-attempt: the lease is still owned, but already expired.
      const now = yield* isoNow;
      yield* sql`UPDATE delegated_tasks SET state = 'pending', receipt_status = 'succeeded',
        attempts = 1, lease_owner = 'dead-worker', lease_expires_at = ${now},
        next_attempt_at = ${now}
        WHERE id = ${sent.taskId}`.pipe(Effect.orDie);

      yield* mail.reconcile(sender);
      expect(deliveries).toHaveLength(1);
      const [row] = yield* sql<{ state: string; attempts: number; lease_owner: string | null }>`
        SELECT state, attempts, lease_owner FROM delegated_tasks WHERE id = ${sent.taskId}
      `.pipe(Effect.orDie);
      expect(row).toMatchObject({ state: "delivered", attempts: 2, lease_owner: null });

      // A live lease from a still-working owner is left alone until the lease expires.
      const second = yield* mail.send(caller, {
        toBotId: target,
        text: "again",
        dispatchKey: "second",
      });
      yield* endRun(sql, second.runId, "succeeded", { summary: "done" });
      const later = yield* isoNow;
      yield* sql`UPDATE delegated_tasks SET state = 'pending', receipt_status = 'succeeded',
        attempts = 1, lease_owner = 'live-worker',
        lease_expires_at = '2999-01-01T00:00:00.000Z', next_attempt_at = ${later}
        WHERE id = ${second.taskId}`.pipe(Effect.orDie);
      yield* mail.reconcile(sender);
      expect(deliveries).toHaveLength(1);

      // Startup reconciliation treats every lease as belonging to a dead owner and
      // reclaims it immediately.
      yield* mail.reconcile(sender, { resetLeases: true });
      expect(deliveries).toHaveLength(2);
      const [secondRow] = yield* sql<{ state: string }>`
        SELECT state FROM delegated_tasks WHERE id = ${second.taskId}
      `.pipe(Effect.orDie);
      expect(secondRow?.state).toBe("delivered");
    }),
  ),
);

it.effect("DD-951: a run whose end event was missed is delivered exactly once", () =>
  withBotDb(
    Effect.gen(function* () {
      const sql = yield* BotDatabase.BotDatabase;
      const wake = yield* BotDatabase.DelegatedTaskWake;
      const deliveries: DelegatedTaskReceipt[] = [];
      const requestWake = fakeRequestWake(sql, yield* SecureRandom.SecureRandom);
      // The target run finishes without its end event reaching the delegated task service. The receipt row
      // committed with the wake, so reconciling delivers it against the same mail identity.
      const runs: DelegatedTaskRuns = {
        requestWake: (request) =>
          requestWake(request).pipe(
            Effect.tap((ticket) =>
              ticket === undefined
                ? Effect.void
                : endRun(sql, ticket.runId, "succeeded", { summary: "done before persist" }),
            ),
          ),
      };
      const mail = make({
        sql,
        runs,
        bus: {
          subscribe: () => Stream.never,
          emit: () => Effect.die("no escalation expected"),
        },
        wake,
        lastAssistantText: () => Effect.undefined,
        delivery: {
          group: (receipt) =>
            Effect.sync(() => {
              deliveries.push(receipt);
              return deliveryOk;
            }),
          thread: (receipt) =>
            Effect.sync(() => {
              deliveries.push(receipt);
              return deliveryOk;
            }),
          run: (receipt) =>
            Effect.sync(() => {
              deliveries.push(receipt);
              return deliveryOk;
            }),
        },
      });

      const sender = botId("sender");
      const target = botId("target");
      yield* insertBot(sql, sender, { conversationThreadId: threadId("sender-chat") });
      yield* insertBot(sql, target);
      const caller = threadId("sender-chat");

      const sent = yield* mail.send(caller, { toBotId: target, text: "work" });
      yield* mail.reconcile(sender);
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).toMatchObject({
        mailId: sent.taskId,
        runId: sent.runId,
        summary: "done before persist",
      });
      const rows = yield* sql<{ id: string; state: string }>`
        SELECT id, state FROM delegated_tasks
      `.pipe(Effect.orDie);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ state: "delivered" });

      // No phantom delivery appears later: the terminal row is not scanned again.
      yield* mail.reconcile(sender);
      expect(deliveries).toHaveLength(1);
    }),
  ),
);

it.effect("DD-951: CEO evidence exposes a terminally failed receipt with its reason", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveryResult } = yield* setup;
      const sender = botId("ceo");
      const target = botId("target");
      const caller = threadId("sender-run-thread");
      yield* insertBot(sql, sender);
      yield* insertBot(sql, target);
      yield* insertRunningRun(sql, sender, caller, "run-ceo");

      // The permanent target failure is in place before adoption, so the first
      // dispatch attempt — inline or driven by the run end — fails terminally.
      deliveryResult.run = {
        ok: false,
        permanent: true,
        reason: "The target Bot no longer exists.",
      };
      // The test clock starts at the epoch, so the subject's opened-at is pinned to
      // it: cadence validation fails closed when the window is in the future.
      const openedAt = yield* isoNow;
      const first = yield* mail.followUp(caller, {
        ...followUpInput(target, "subject"),
        openedAt,
      });
      expect(first.action).toBe("dispatch");
      const result = sentResult(first);

      yield* endRun(sql, result.runId, "succeeded", { summary: "done" });
      yield* mail.onRunEnded(result.runId);
      const [row] = yield* sql<{ state: string }>`
        SELECT state FROM delegated_tasks WHERE id = ${result.taskId}
      `.pipe(Effect.orDie);
      expect(row?.state).toBe("failed");

      const evidence = makeCeoEvidence(sql, {} as never, () => Effect.succeed(true));
      expect(yield* evidence.readCeoFollowUp(sender, "subject", openedAt)).toEqual({
        status: "failed",
        reason: "The target Bot no longer exists.",
      });
    }),
  ),
);

it.effect("M2c S1: admission requires a running enabled sender and an enabled peer target", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, emitCalls } = yield* setup;
      const sender = botId("ceo");
      const target = botId("target");
      const caller = threadId("sender-run-thread");
      yield* insertBot(sql, sender);
      yield* insertBot(sql, target);

      const expectEmpty = Effect.gen(function* () {
        expect(yield* rowCounts(sql)).toEqual({ mail: 0, work: 0, slots: 0 });
        expect(emitCalls).toHaveLength(0);
      });

      // No running run on the caller thread: there is no sender to follow up as.
      const noRun = yield* Effect.flip(
        mail.followUp(caller, followUpInput(target, "subject-norun")),
      );
      expect(noRun).toMatchObject(deniedResult);
      yield* expectEmpty;

      yield* insertRunningRun(sql, sender, caller, "run-s1");

      // The sender cannot follow up on itself.
      const selfTarget = yield* Effect.flip(
        mail.followUp(caller, followUpInput(sender, "subject-self")),
      );
      expect(selfTarget).toMatchObject(deniedResult);
      yield* expectEmpty;

      // A disabled target cannot receive follow-ups.
      const disabled = botId("disabled");
      yield* insertBot(sql, disabled, { status: "disabled" });
      const disabledTarget = yield* Effect.flip(
        mail.followUp(caller, followUpInput(disabled, "subject-disabled")),
      );
      expect(disabledTarget).toMatchObject(deniedResult);
      yield* expectEmpty;
    }),
  ),
);

it.effect("M2c S2: an immediate second call waits and a retargeted request is denied", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, emitCalls } = yield* setup;
      const sender = botId("ceo");
      const target = botId("target");
      const other = botId("other");
      const caller = threadId("sender-run-thread");
      yield* insertBot(sql, sender);
      yield* insertBot(sql, target);
      yield* insertBot(sql, other);
      yield* insertRunningRun(sql, sender, caller, "run-s2");

      const first = yield* mail.followUp(caller, followUpInput(target, "subject"));
      expect(first.action).toBe("dispatch");
      const firstResult = sentResult(first);

      // The pacing window has not passed: the replay waits and writes nothing new.
      const replay = yield* mail.followUp(caller, followUpInput(target, "subject"));
      expect(replay).toEqual({ action: "wait" });
      const mails = yield* sql<{ id: string }>`
        SELECT id FROM delegated_tasks
      `.pipe(Effect.orDie);
      expect(mails).toHaveLength(1);
      expect(mails[0]?.id).toBe(firstResult.taskId);

      // The subject's target is fixed at adoption; steering it elsewhere is denied.
      const retargeted = yield* Effect.flip(
        mail.followUp(caller, { ...followUpInput(other, "subject"), botId: other }),
      );
      expect(retargeted).toMatchObject(deniedResult);
      expect(emitCalls).toHaveLength(0);
      expect(yield* rowCounts(sql)).toMatchObject({ mail: 1, work: 1 });
    }),
  ),
);

it.effect("M2c S3: a crash between triggering and receipt repair-joins the orphaned run", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, emitCalls } = yield* setup;
      const sender = botId("ceo");
      const target = botId("target");
      const caller = threadId("sender-run-thread");
      yield* insertBot(sql, sender);
      yield* insertBot(sql, target);
      yield* insertRunningRun(sql, sender, caller, "run-s3-sender");

      // The first follow-up adopted the work, claimed slot 0 and triggered the target,
      // then crashed before writing the delegated_tasks receipt: work, claim and orphaned run
      // are all that remain.
      const subjectId = "subject-crash";
      const now = yield* isoNow;
      yield* sql`
        INSERT INTO delegated_task_follow_up_work (
          sender_bot_id, subject_id, opened_at, target, inbox_id, created_at
        ) VALUES (${sender}, ${subjectId}, ${OPENED_AT}, ${target}, NULL, ${now})
      `.pipe(Effect.orDie);
      yield* sql`
        INSERT INTO delegated_task_follow_up_slots (
          sender_bot_id, subject_id, opened_at, slot, mail_id, claimed_at
        ) VALUES (${sender}, ${subjectId}, ${OPENED_AT}, 0, 'mail-crashed-slot-0', ${now})
      `.pipe(Effect.orDie);
      yield* sql`
        INSERT INTO bot_runs (id, bot_id, trigger_json, input, started_at, status)
        VALUES ('run-crashed-target', ${target},
          ${encodeTrigger({ kind: "agent", threadId: caller, mailId: "mail-crashed-slot-0" })},
          'check on the subject', ${now}, 'running')
      `.pipe(Effect.orDie);

      const outcome = yield* mail.followUp(caller, followUpInput(target, subjectId));
      expect(outcome.action).toBe("dispatch");
      const result = sentResult(outcome);
      expect(result.taskId).toBe("mail-crashed-slot-0");
      expect(result.runId).toBe(BotRunId.make("run-crashed-target"));

      const targetRuns = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM bot_runs WHERE bot_id = ${target}
      `.pipe(Effect.orDie);
      expect(targetRuns[0]?.count).toBe(1);
      const mails = yield* sql<{ id: string; run_id: string; dispatch_key: string | null }>`
        SELECT id, run_id, dispatch_key FROM delegated_tasks
      `.pipe(Effect.orDie);
      expect(mails).toHaveLength(1);
      expect(mails[0]).toEqual({
        id: "mail-crashed-slot-0",
        run_id: "run-crashed-target",
        dispatch_key: followThroughKey(subjectId, OPENED_AT, 0),
      });
      expect(emitCalls).toHaveLength(0);
    }),
  ),
);

it.effect("DD-956: a terminal orphan writes its receipt before delivery", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries } = yield* setup;
      const sender = botId("ceo");
      const target = botId("target");
      const caller = threadId("sender-run-thread");
      yield* insertBot(sql, sender);
      yield* insertBot(sql, target);
      yield* insertRunningRun(sql, sender, caller, "run-dd956-terminal-sender");
      const now = yield* isoNow;
      const subjectId = "subject-terminal-orphan";
      const mailId = "mail-terminal-orphan";
      yield* sql`
        INSERT INTO delegated_task_follow_up_work (
          sender_bot_id, subject_id, opened_at, target, inbox_id, created_at
        ) VALUES (${sender}, ${subjectId}, ${OPENED_AT}, ${target}, NULL, ${now})
      `.pipe(Effect.orDie);
      yield* sql`
        INSERT INTO delegated_task_follow_up_slots (
          sender_bot_id, subject_id, opened_at, slot, mail_id, claimed_at
        ) VALUES (${sender}, ${subjectId}, ${OPENED_AT}, 0, ${mailId}, ${now})
      `.pipe(Effect.orDie);
      yield* sql`
        INSERT INTO bot_runs (id, bot_id, trigger_json, input, started_at, status, finish_summary)
        VALUES ('run-dd956-terminal-target', ${target},
          ${encodeTrigger({ kind: "agent", threadId: caller, mailId })},
          'check on the subject', ${now}, 'succeeded', 'already done')
      `.pipe(Effect.orDie);

      const outcome = yield* mail.followUp(caller, {
        ...followUpInput(target, subjectId),
        openedAt: OPENED_AT,
      });
      expect(outcome.action).toBe("dispatch");
      const [row] = yield* sql<{
        state: string;
        receipt_status: string | null;
        receipt_summary: string | null;
      }>`
        SELECT state, receipt_status, receipt_summary FROM delegated_tasks WHERE id = ${mailId}
      `;
      expect(row).toEqual({
        state: "delivered",
        receipt_status: "succeeded",
        receipt_summary: "already done",
      });
      expect(deliveries).toHaveLength(1);
    }),
  ),
);

it.effect("M2c S4: a busy or paused gate waits and keeps the claimed slot for the retry", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, emitCalls } = yield* setup;
      const sender = botId("ceo");
      const target = botId("target");
      const caller = threadId("sender-run-thread");
      yield* insertBot(sql, sender);
      yield* insertBot(sql, target);
      yield* insertRunningRun(sql, sender, caller, "run-s4-sender");

      const first = yield* mail.followUp(caller, followUpInput(target, "subject"));
      expect(first.action).toBe("dispatch");

      // The target is still busy with the first follow-up and the pacing window has
      // passed: the slot-1 claim is written but no mail is sent and no round is taken.
      yield* TestClock.adjust("45 minutes");
      const busy = yield* mail.followUp(caller, followUpInput(target, "subject"));
      expect(busy).toEqual({ action: "wait" });
      expect(yield* rowCounts(sql)).toMatchObject({ mail: 1, slots: 2 });
      const [claim] = yield* sql<{ mail_id: string }>`
        SELECT mail_id FROM delegated_task_follow_up_slots WHERE slot = 1
      `.pipe(Effect.orDie);
      expect(claim).toBeDefined();

      // Once the target is free the same claimed mail id finally goes out.
      const [busyRun] = yield* sql<{ id: BotRunId }>`
        SELECT id FROM bot_runs WHERE bot_id = ${target} AND status = 'running'
      `.pipe(Effect.orDie);
      yield* endRun(sql, busyRun!.id, "errored", { reason: "failed" });
      const freed = yield* mail.followUp(caller, followUpInput(target, "subject"));
      expect(freed.action).toBe("nudge");
      const freedResult = sentResult(freed);
      expect(freedResult.taskId).toBe(claim?.mail_id);
      expect(freedResult.deduped).toBe(false);
      expect(yield* rowCounts(sql)).toMatchObject({ mail: 2, slots: 2 });

      // A paused sender waits without writing a mail, so its claim survives for resume.
      yield* mail.applyAction(sender, { action: "pause" });
      yield* TestClock.adjust("45 minutes");
      const paused = yield* mail.followUp(caller, followUpInput(target, "subject"));
      expect(paused).toEqual({ action: "wait" });
      expect(yield* rowCounts(sql)).toMatchObject({ mail: 2 });
      expect(emitCalls).toHaveLength(0);
    }),
  ),
);

it.effect("DD-956: slot 0 gates leave no work or slot side effects", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail } = yield* setup;
      const sender = botId("ceo");
      const target = botId("target");
      const caller = threadId("sender-run-thread");
      yield* insertBot(sql, sender);
      yield* insertBot(sql, target);
      yield* insertRunningRun(sql, sender, caller, "run-dd956-sender");

      // A busy target is rejected before adoption, so the first slot has no durable trace.
      yield* insertRunningRun(sql, target, threadId("target-running"), "run-dd956-target");
      expect(yield* mail.followUp(caller, followUpInput(target, "busy"))).toEqual({
        action: "wait",
      });
      expect(yield* rowCounts(sql)).toMatchObject({ mail: 0, work: 0, slots: 0 });
      yield* endRun(sql, BotRunId.make("run-dd956-target"), "errored");

      // Paused and tripped senders are also checked before work adoption.
      yield* mail.applyAction(sender, { action: "pause" });
      expect(yield* mail.followUp(caller, followUpInput(target, "paused"))).toEqual({
        action: "wait",
      });
      yield* mail.applyAction(sender, { action: "resume" });
      yield* sql`UPDATE delegated_task_senders SET tripped = 1 WHERE bot_id = ${sender}`.pipe(
        Effect.orDie,
      );
      expect(yield* mail.followUp(caller, followUpInput(target, "tripped"))).toEqual({
        action: "wait",
      });
      expect(yield* rowCounts(sql)).toEqual({ mail: 0, work: 0, slots: 0 });
    }),
  ),
);

it.effect(
  "DD-956: target deletion between admission and trigger has zero follow-up side effects",
  () =>
    withBotDb(
      Effect.gen(function* () {
        const { sql, mail } = yield* setup;
        const sender = botId("ceo");
        const target = botId("target");
        const caller = threadId("sender-run-thread");
        yield* insertBot(sql, sender);
        yield* insertBot(sql, target);
        yield* insertRunningRun(sql, sender, caller, "run-dd956-delete-sender");
        // Force the target to disappear after adoption but before fakeRequestWake reads it.
        yield* sql`
        CREATE TRIGGER delete_dd956_target AFTER INSERT ON delegated_task_follow_up_work
        BEGIN UPDATE bots SET status = 'deleted' WHERE id = 'bot-target'; END
      `.pipe(Effect.orDie);

        const denied = yield* Effect.flip(mail.followUp(caller, followUpInput(target, "deleted")));
        expect(denied).toMatchObject(deniedResult);
        expect(yield* rowCounts(sql)).toEqual({ mail: 0, work: 0, slots: 0 });
        const senderState = yield* readMailSender(sql, sender, true);
        expect(senderState.tripped).toBe(false);
      }),
    ),
);

it.effect("DD-956: receipt status and state stop follow-up only for the same dispatch", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveryResult } = yield* setup;
      const sender = botId("ceo");
      const target = botId("target");
      const caller = threadId("sender-run-thread");
      yield* insertBot(sql, sender);
      yield* insertBot(sql, target);
      yield* insertRunningRun(sql, sender, caller, "run-dd956-receipt-sender");
      deliveryResult.run = deliveryBusy("target is busy");
      const openedAt = yield* isoNow;
      const input = { ...followUpInput(target, "receipt-subject"), openedAt };
      const first = sentResult(yield* mail.followUp(caller, input));
      yield* endRun(sql, first.runId, "succeeded", { summary: "done" });
      yield* mail.onRunEnded(first.runId);

      for (const state of ["pending", "delivered", "closed"] as const) {
        yield* sql`
          UPDATE delegated_tasks SET state = ${state}, receipt_status = 'succeeded'
          WHERE id = ${first.taskId}
        `.pipe(Effect.orDie);
        expect(yield* mail.followUp(caller, input)).toEqual({
          action: "wait",
        });
      }
      const evidence = makeCeoEvidence(sql, {} as never, () => Effect.succeed(true));
      expect(yield* evidence.readCeoFollowUp(sender, "receipt-subject", openedAt)).toEqual({
        status: "fulfilled",
      });
    }),
  ),
);

it.effect("M2c S5: the paced slots dispatch, nudge three times, then escalate exactly once", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, emitCalls } = yield* setup;
      const sender = botId("ceo");
      const target = botId("target");
      const caller = threadId("sender-run-thread");
      yield* insertBot(sql, sender);
      yield* insertBot(sql, target);
      yield* insertRunningRun(sql, sender, caller, "run-s5-sender");
      const subjectId = "subject-paced";

      const endTargetRun = Effect.gen(function* () {
        const [run] = yield* sql<{ id: BotRunId }>`
          SELECT id FROM bot_runs WHERE bot_id = ${target} AND status = 'running'
        `.pipe(Effect.orDie);
        if (run) yield* endRun(sql, run.id, "errored", { reason: "still not done" });
      });

      const actions: Array<string> = [];
      // Slots 0..3 go out 45 minutes apart; every target run ends errored without
      // delivery, so the subject is never handled and the follow-ups keep pacing.
      for (let slot = 0; slot <= 3; slot++) {
        if (slot > 0) {
          yield* endTargetRun;
          yield* TestClock.adjust("45 minutes");
        }
        const outcome = yield* mail.followUp(caller, followUpInput(target, subjectId));
        actions.push(outcome.action);
        if (slot === 0) expect(outcome.action).toBe("dispatch");
        else expect(outcome.action).toBe("nudge");
      }
      expect(actions).toEqual(["dispatch", "nudge", "nudge", "nudge"]);

      // All four slots are spent and the pacing window is open: one Inbox escalation.
      yield* endTargetRun;
      yield* TestClock.adjust("45 minutes");
      const escalated = yield* mail.followUp(caller, followUpInput(target, subjectId));
      expect(escalated.action).toBe("escalate_inbox");
      expect(emitCalls).toHaveLength(1);
      expect(emitCalls[0]?.input.topic).toBe("refresh.inbox");
      expect(emitCalls[0]?.input.dedupeKey).toBe(
        followThroughMailInboxKey(sender, subjectId, OPENED_AT),
      );
      expect(emitCalls[0]?.input.payload).toEqual(followUpInput(target, subjectId).escalation);
      const [work] = yield* sql<{ inbox_id: string | null }>`
        SELECT inbox_id FROM delegated_task_follow_up_work
        WHERE sender_bot_id = ${sender} AND subject_id = ${subjectId}
      `.pipe(Effect.orDie);
      expect(work?.inbox_id).toBe("inbox-1");

      // The escalation is recorded; further calls wait and never emit again.
      const after = yield* mail.followUp(caller, followUpInput(target, subjectId));
      expect(after).toEqual({ action: "wait" });
      expect(emitCalls).toHaveLength(1);
    }),
  ),
);

it.effect("M2c R8: legacy relay records for the subject take precedence over adoption", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, emitCalls } = yield* setup;
      const sender = botId("ceo");
      const target = botId("target");
      const caller = threadId("sender-run-thread");
      yield* insertBot(sql, sender);
      yield* insertBot(sql, target);
      yield* insertRunningRun(sql, sender, caller, "run-r8-sender");
      const now = yield* isoNow;
      yield* sql`
        INSERT OR IGNORE INTO bot_groups (id, name, epoch, status, created_at, updated_at)
        VALUES ('group-legacy', 'legacy', 1, 'archived', ${now}, ${now})
      `.pipe(Effect.orDie);

      // A legacy coordinator work row for the subject: adoption is denied with zero writes.
      yield* sql`
        INSERT INTO bot_commitment_coordinator_work (group_id, subject_id, opened_at, target, adopted_by)
        VALUES ('group-legacy', 'subject-legacy-work', ${OPENED_AT}, ${target}, 'bot-legacy-coordinator')
      `.pipe(Effect.orDie);
      const deniedByWork = yield* Effect.flip(
        mail.followUp(caller, followUpInput(target, "subject-legacy-work")),
      );
      expect(deniedByWork).toMatchObject(deniedResult);
      expect(yield* rowCounts(sql)).toEqual({ mail: 0, work: 0, slots: 0 });
      expect(emitCalls).toHaveLength(0);

      // A legacy relay dispatch on the subject's follow-through keys also takes precedence.
      yield* sql`
        INSERT INTO bot_group_dispatch (group_id, generation, dispatch_id, run_id, coordinator, target, state)
        VALUES ('group-legacy', 0, ${followThroughKey("subject-legacy-dispatch", OPENED_AT, 0)},
          'run-legacy-dispatch', 'bot-legacy-coordinator', ${target}, 'closed')
      `.pipe(Effect.orDie);
      const deniedByDispatch = yield* Effect.flip(
        mail.followUp(caller, followUpInput(target, "subject-legacy-dispatch")),
      );
      expect(deniedByDispatch).toMatchObject(deniedResult);
      expect(yield* rowCounts(sql)).toEqual({ mail: 0, work: 0, slots: 0 });
      expect(emitCalls).toHaveLength(0);

      // A subject with no legacy footprint is adopted and dispatches normally.
      const fresh = yield* mail.followUp(caller, followUpInput(target, "subject-fresh"));
      expect(fresh.action).toBe("dispatch");
      expect(yield* rowCounts(sql)).toMatchObject({ mail: 1, work: 1, slots: 1 });
    }),
  ),
);

it.effect(
  "M2c R8 readback: legacy relay state in an archived group is read back, not not_adopted",
  () =>
    withBotDb(
      Effect.gen(function* () {
        const { sql, mail, emitCalls } = yield* setup;
        const sender = botId("ceo");
        const target = botId("target");
        const caller = threadId("sender-run-thread");
        yield* insertBot(sql, sender);
        yield* insertBot(sql, target);
        yield* insertRunningRun(sql, sender, caller, "run-r8-readback-sender");
        const now = yield* isoNow;
        yield* sql`
          INSERT OR IGNORE INTO bot_groups (id, name, epoch, status, created_at, updated_at)
          VALUES ('group-archived', 'archived', 1, 'archived', ${now}, ${now})
        `.pipe(Effect.orDie);

        // An escalated legacy work row in the archived group: adoption is denied, and the
        // reader must read the escalation back even though no bot_group_relay row exists.
        yield* sql`
          INSERT INTO bot_commitment_coordinator_work (group_id, subject_id, opened_at, target, adopted_by, inbox_id)
          VALUES ('group-archived', 'subject-escalated', ${OPENED_AT}, ${target}, ${sender}, 'legacy-inbox-1')
        `.pipe(Effect.orDie);
        const denied = yield* Effect.flip(
          mail.followUp(caller, followUpInput(target, "subject-escalated")),
        );
        expect(denied).toMatchObject(deniedResult);
        expect(yield* rowCounts(sql)).toEqual({ mail: 0, work: 0, slots: 0 });
        expect(emitCalls).toHaveLength(0);

        // followUp reads no projections, so the evidence reader needs no projection stub.
        const evidence = makeCeoEvidence(sql, {} as never, () => Effect.succeed(true));
        expect(yield* evidence.readCeoFollowUp(sender, "subject-escalated", OPENED_AT)).toEqual({
          status: "escalated",
          inboxItemId: "legacy-inbox-1",
        });
        expect(yield* rowCounts(sql)).toEqual({ mail: 0, work: 0, slots: 0 });
        expect(emitCalls).toHaveLength(0);

        // The same archived group without an escalation reads back as cancelled, since an
        // archived group can no longer host the cadence.
        yield* sql`
          INSERT INTO bot_commitment_coordinator_work (group_id, subject_id, opened_at, target, adopted_by)
          VALUES ('group-archived', 'subject-cancelled', ${OPENED_AT}, ${target}, ${sender})
        `.pipe(Effect.orDie);
        expect(yield* evidence.readCeoFollowUp(sender, "subject-cancelled", OPENED_AT)).toEqual({
          status: "cancelled",
        });
        expect(yield* rowCounts(sql)).toEqual({ mail: 0, work: 0, slots: 0 });
        expect(emitCalls).toHaveLength(0);

        // A caller the bot-mail channel does not recognize fails closed to undefined before
        // any legacy relay footprint is read, so the archived escalation cannot leak.
        const reader = makeCeoEvidence(sql, {} as never, (id) =>
          Effect.succeed(id !== "bot-unmounted"),
        );
        const unmounted = botId("unmounted");
        yield* insertBot(sql, unmounted);
        expect(yield* reader.readCeoFollowUp(unmounted, "subject-escalated", OPENED_AT)).toBe(
          undefined,
        );
        expect(yield* rowCounts(sql)).toEqual({ mail: 0, work: 0, slots: 0 });
        expect(emitCalls).toHaveLength(0);

        const disabled = botId("disabled-caller");
        yield* insertBot(sql, disabled, { status: "disabled" });
        expect(yield* reader.readCeoFollowUp(disabled, "subject-escalated", OPENED_AT)).toBe(
          undefined,
        );
        expect(yield* rowCounts(sql)).toEqual({ mail: 0, work: 0, slots: 0 });
        expect(emitCalls).toHaveLength(0);

        expect(yield* reader.readCeoFollowUp(botId("nobody"), "subject-escalated", OPENED_AT)).toBe(
          undefined,
        );
        expect(yield* rowCounts(sql)).toEqual({ mail: 0, work: 0, slots: 0 });
        expect(emitCalls).toHaveLength(0);
      }),
    ),
);

const seedLegacyRelay = (file: string) => {
  const db = new NodeSqlite.DatabaseSync(file);
  const legacyBudgetColumn = ["max", "rounds"].join("_");
  try {
    db.exec(`
      CREATE TABLE bots (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE bot_group_relay (
        group_id TEXT PRIMARY KEY,
        coordinator TEXT,
        ${legacyBudgetColumn} INTEGER NOT NULL DEFAULT 0,
        used INTEGER NOT NULL DEFAULT 0,
        paused INTEGER NOT NULL DEFAULT 0,
        tripped INTEGER NOT NULL DEFAULT 0,
        generation INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO bots VALUES ('bot-chief'), ('bot-other');
      INSERT INTO bot_group_relay VALUES
        ('group-1', 'bot-chief', 10, 3, 1, 0, 2),
        ('group-2', 'bot-chief', 5, 7, 0, 1, 4),
        ('group-3', 'bot-chief', 0, 0, 0, 0, 9),
        ('group-4', 'bot-missing', 8, 2, 0, 0, 1);
    `);
  } finally {
    db.close();
  }
};

it.effect("startup migration merges relay pauses and trips conservatively and is idempotent", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "botmail-migration-" });
    seedLegacyRelay(`${home}/bots.sqlite`);

    const withDb = <A, E, R>(test: Effect.Effect<A, E, R>) =>
      test.pipe(
        Effect.provide(BotDatabase.layer.pipe(Layer.provide(ServerConfig.layerTest(home, home)))),
      );
    const readSenders = Effect.gen(function* () {
      const sql = yield* BotDatabase.BotDatabase;
      return yield* sql<{
        bot_id: string;
        paused: number;
        tripped: number;
        generation: number;
      }>`SELECT * FROM delegated_task_senders ORDER BY bot_id`.pipe(Effect.orDie);
    });

    // Providing the layer builds and closes the database within the effect, so each use
    // reopens the file and reruns the startup migration.
    const migrated = yield* readSenders.pipe(withDb);
    // MAX merging across groups: OR of the flags, and one past the highest relay
    // generation so late relay receipts stay isolated.
    expect(migrated).toEqual([
      {
        bot_id: "bot-chief",
        paused: 1,
        tripped: 1,
        generation: 5,
      },
    ]);
    // The relay tables stay intact and read-only.
    const relayRows = yield* Effect.gen(function* () {
      const sql = yield* BotDatabase.BotDatabase;
      return yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM bot_group_relay`.pipe(
        Effect.orDie,
      );
    }).pipe(withDb);
    expect(relayRows[0]?.count).toBe(4);

    // Reopening the same database is a no-op: INSERT OR IGNORE never double-applies.
    expect(yield* readSenders.pipe(withDb)).toEqual(migrated);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("startup migration auto-mounts delegated tasks once for legacy managing bots", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "botmail-mount-backfill-" });

    const withDb = <A, E, R>(test: Effect.Effect<A, E, R>) =>
      test.pipe(
        Effect.provide(BotDatabase.layer.pipe(Layer.provide(ServerConfig.layerTest(home, home)))),
      );
    const withSettings = <A, E, R>(test: Effect.Effect<A, E, R>) =>
      test.pipe(Effect.provide(ServerSettingsService.layerTest()));

    // Seed bots on a database from before the backfill existed, then drop the marker table
    // so the reopen below is the upgrade run that creates and populates it.
    yield* Effect.gen(function* () {
      const sql = yield* BotDatabase.BotDatabase;
      yield* insertBot(sql, botId("chief"));
      yield* insertBot(sql, botId("peer"));
      yield* sql`UPDATE bots SET can_manage_bots = 1 WHERE id = ${botId("chief")}`.pipe(
        Effect.orDie,
      );
      yield* sql`DROP TABLE delegated_task_mount_backfill`.pipe(Effect.orDie);
    }).pipe(withDb);

    yield* withSettings(
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        yield* Effect.gen(function* () {
          const sql = yield* BotDatabase.BotDatabase;
          yield* applyLegacyMailMounts(sql, settings);
        }).pipe(withDb);

        const mounted = yield* settings.getSettings;
        expect(
          mounted.projectSettingsOverrides["home:bot-chief" as ProjectId]?.plugins?.[
            DELEGATED_TASK_MOUNT_ID
          ],
        ).toBe(true);
        expect(mounted.projectSettingsOverrides["home:bot-peer" as ProjectId]).toBeUndefined();
        yield* Effect.gen(function* () {
          const sql = yield* BotDatabase.BotDatabase;
          const rows = yield* sql<{ bot_id: string; applied: number }>`
            SELECT bot_id, applied FROM delegated_task_mount_backfill
          `.pipe(Effect.orDie);
          expect(rows).toEqual([{ bot_id: "bot-chief", applied: 1 }]);
        }).pipe(withDb);

        // The user unmounts after the backfill; reopening must never re-mount.
        yield* settings.updateSettings({
          projectSettingsOverrides: {
            ["home:bot-chief" as ProjectId]: { plugins: { [DELEGATED_TASK_MOUNT_ID]: false } },
          },
        });
        yield* Effect.gen(function* () {
          const sql = yield* BotDatabase.BotDatabase;
          yield* applyLegacyMailMounts(sql, settings);
        }).pipe(withDb);
        const afterUnmount = yield* settings.getSettings;
        expect(
          afterUnmount.projectSettingsOverrides["home:bot-chief" as ProjectId]?.plugins?.[
            DELEGATED_TASK_MOUNT_ID
          ],
        ).toBe(false);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "DD-1013 delivers a finished task's report to the busy requester thread after its active turn",
  () =>
    withBotDb(
      Effect.gen(function* () {
        const { sql, mail, deliveries } = yield* setup;
        const sender = botId("sender");
        const target = botId("target");
        const caller = threadId("busy-requester");
        yield* insertBot(sql, sender, { conversationThreadId: caller });
        yield* insertBot(sql, target);
        yield* sql`UPDATE bots SET name = 'Researcher' WHERE id = ${target}`.pipe(Effect.orDie);
        const sent = yield* mail.send(caller, { toBotId: target, text: "investigate" });
        yield* endRun(sql, sent.runId, "succeeded", { summary: "Found the answer." });
        yield* mail.onRunEnded(sent.runId);

        expect(deliveries).toHaveLength(1);
        const receipt = deliveries[0]!;
        expect(receipt.report).toMatchObject({
          taskId: sent.taskId,
          rootTaskId: sent.taskId,
          parentTaskId: null,
          requesterBotId: sender,
          executorBotId: target,
          executorThreadId: null,
          executorRunId: sent.runId,
          status: "completed",
          summary: "Found the answer.",
          artifacts: [],
          questions: [],
          synthesized: false,
        });
        expect("metadata" in receipt.report).toBe(false);
        expect(receipt.executorName).toBe("Researcher");

        const dispatched: Array<Record<string, unknown>> = [];
        const deliver = makeThreadDelivery(((command: Record<string, unknown>) => {
          dispatched.push(command);
          return Effect.void;
        }) as never);
        const outcome = yield* deliver(receipt);
        expect(outcome).toEqual(deliveryOk);
        expect(dispatched).toHaveLength(1);
        expect(dispatched[0]).toMatchObject({
          type: "message.dispatch",
          commandId: `bot-mail-receipt:${sent.taskId}`,
          messageId: `bot-mail:${sent.taskId}`,
          threadId: caller,
          text: "**Task Report** from Researcher · Completed\n\nFound the answer.\n\n**Task-Chain Cost**\nunavailable (1 unavailable) · tokens unavailable",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "system",
          creationSource: "server",
        });
      }),
    ),
);

it.effect(
  "DD-1013 synthesizes a report from the last assistant message when the executor skips finish",
  () =>
    withBotDb(
      Effect.gen(function* () {
        const { sql, mail, deliveries, lastAssistantTexts } = yield* setup;
        const sender = botId("sender");
        const target = botId("target");
        const caller = threadId("caller");
        yield* insertBot(sql, sender, { conversationThreadId: caller });
        yield* insertBot(sql, target);
        const sent = yield* mail.send(caller, { toBotId: target, text: "check status" });
        lastAssistantTexts.set(sent.runId, "The service is healthy and all checks pass.");
        yield* endRun(sql, sent.runId, "succeeded");
        yield* mail.onRunEnded(sent.runId);

        expect(deliveries).toHaveLength(1);
        expect(deliveries[0]!.report).toMatchObject({
          taskId: sent.taskId,
          status: "completed",
          synthesized: true,
          artifacts: [],
          questions: [],
          summary:
            "Bot bot-target ended without writing a report. Its last message:\n\n> The service is healthy and all checks pass.",
        });
        const [row] = yield* sql<{ report_json: string | null }>`
          SELECT report_json FROM delegated_tasks WHERE id = ${sent.taskId}
        `.pipe(Effect.orDie);
        expect(yield* decodeTaskReport(row!.report_json!).pipe(Effect.orDie)).toEqual(
          deliveries[0]!.report,
        );
      }),
    ),
);

it.effect("DD-1013 a synthesized report from a failed run is failed and quotes every line", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries, lastAssistantTexts } = yield* setup;
      const sender = botId("sender");
      const target = botId("target");
      const caller = threadId("caller");
      yield* insertBot(sql, sender, { conversationThreadId: caller });
      yield* insertBot(sql, target);
      const sent = yield* mail.send(caller, { toBotId: target, text: "check status" });
      lastAssistantTexts.set(sent.runId, "line one\nline two");
      yield* endRun(sql, sent.runId, "errored", { reason: "Provider crashed." });
      yield* mail.onRunEnded(sent.runId);

      expect(deliveries).toHaveLength(1);
      const report = deliveries[0]!.report;
      expect(report.status).toBe("failed");
      expect(report.synthesized).toBe(true);
      expect(report.summary).toContain("> line one\n> line two");
    }),
  ),
);

it.effect("DD-1013 a turn that ends without finish reports its last message as completed", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries, lastAssistantTexts } = yield* setup;
      const sender = botId("sender");
      const target = botId("target");
      const caller = threadId("caller");
      yield* insertBot(sql, sender, { conversationThreadId: caller });
      yield* insertBot(sql, target);
      const sent = yield* mail.send(caller, { toBotId: target, text: "check status" });
      lastAssistantTexts.set(sent.runId, "All checks pass.");
      yield* endRun(sql, sent.runId, "silent_failure");
      yield* mail.onRunEnded(sent.runId);

      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]!.report).toMatchObject({
        status: "completed",
        synthesized: true,
        summary:
          "Bot bot-target ended without writing a report. Its last message:\n\n> All checks pass.",
      });
    }),
  ),
);

it.effect("DD-1013 a needs_input report carries the executor thread, run and questions", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries } = yield* setup;
      const sender = botId("sender");
      const target = botId("target");
      const caller = threadId("caller");
      const executorThread = threadId("executor-thread");
      yield* insertBot(sql, sender, { conversationThreadId: caller });
      yield* insertBot(sql, target);
      const sent = yield* mail.send(caller, { toBotId: target, text: "choose a dataset" });
      const finishReport = {
        status: "needs_input" as const,
        artifacts: [{ url: "https://example.com/spec", title: "Spec" }],
        questions: ["Which dataset should I use?"],
      };
      yield* sql`
          UPDATE bot_runs SET thread_id = ${executorThread},
            finish_report_json = ${JSON.stringify(finishReport)}
          WHERE id = ${sent.runId}
        `.pipe(Effect.orDie);
      yield* endRun(sql, sent.runId, "succeeded", { summary: "Need a decision." });
      yield* mail.onRunEnded(sent.runId);

      expect(deliveries).toHaveLength(1);
      const report: TaskReport = deliveries[0]!.report;
      expect(report).toMatchObject({
        taskId: sent.taskId,
        executorThreadId: executorThread,
        executorRunId: sent.runId,
        status: "needs_input",
        summary: "Need a decision.",
        questions: ["Which dataset should I use?"],
        artifacts: [{ url: "https://example.com/spec", title: "Spec" }],
        synthesized: false,
      });
      expect(formatTaskReport(report, "Analyst")).toBe(
        `**Task Report** from Analyst · Needs input\n\nNeed a decision.\n\n**Questions**\n- Which dataset should I use?\n\n- [Spec](https://example.com/spec)\n\nAnswer with a new delegated task and inReplyTo \`${sent.taskId}\`.`,
      );
    }),
  ),
);

it.effect("DD-1013 redelivery after a crash posts the report once", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries, deliveryResult } = yield* setup;
      const sender = botId("sender");
      const target = botId("target");
      const caller = threadId("caller");
      yield* insertBot(sql, sender, { conversationThreadId: caller });
      yield* insertBot(sql, target);
      const sent = yield* mail.send(caller, { toBotId: target, text: "work" });
      deliveryResult.thread = deliveryTransient("post-crash uncertainty");
      yield* endRun(sql, sent.runId, "succeeded", { summary: "durable result" });
      yield* mail.onRunEnded(sent.runId);
      expect(deliveries).toHaveLength(1);

      const posted = new Map<string, Record<string, unknown>>();
      const deliver = makeThreadDelivery(((command: Record<string, unknown>) => {
        const key = String(command.commandId);
        if (!posted.has(key)) posted.set(key, command);
        return Effect.void;
      }) as never);
      expect(yield* deliver(deliveries[0]!)).toEqual(deliveryOk);
      expect(posted.size).toBe(1);

      deliveryResult.thread = deliveryOk;
      yield* TestClock.adjust("10 seconds");
      yield* mail.reconcile(sender);
      expect(deliveries).toHaveLength(2);
      expect(deliveries[1]!.report).toEqual(deliveries[0]!.report);
      expect(yield* deliver(deliveries[1]!)).toEqual(deliveryOk);
      expect(posted.size).toBe(1);
      expect(posted.get(`bot-mail-receipt:${sent.taskId}`)).toMatchObject({
        text: "**Task Report** from Bot bot-target · Completed\n\ndurable result\n\n**Task-Chain Cost**\nunavailable (1 unavailable) · tokens unavailable",
        dispatchMode: { type: "queue_after_active" },
      });
    }),
  ),
);

it.effect("DD-1013 a nested task inherits root, names its parent and reports one layer up", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries } = yield* setup;
      const a = botId("a");
      const b = botId("b");
      const c = botId("c");
      const aCaller = threadId("a-caller");
      const bThread = threadId("b-run-thread");
      yield* insertBot(sql, a);
      yield* insertBot(sql, b);
      yield* insertBot(sql, c);
      yield* insertRunningRun(sql, a, aCaller, "run-a-manual");

      const outer = yield* mail.send(aCaller, { toBotId: b, text: "outer task" });
      expect(outer.rootTaskId).toBe(outer.taskId);
      yield* sql`UPDATE bot_runs SET thread_id = ${bThread} WHERE id = ${outer.runId}`.pipe(
        Effect.orDie,
      );

      const inner = yield* mail.send(bThread, { toBotId: c, text: "inner task" });
      expect(inner.rootTaskId).toBe(outer.taskId);
      expect(inner.replyTo).toEqual({ kind: "run", runId: outer.runId });
      const [row] = yield* sql<{
        root_task_id: string | null;
        parent_task_id: string | null;
      }>`SELECT root_task_id, parent_task_id FROM delegated_tasks WHERE id = ${inner.taskId}`.pipe(
        Effect.orDie,
      );
      expect(row).toEqual({ root_task_id: outer.taskId, parent_task_id: outer.taskId });

      yield* endRun(sql, inner.runId, "succeeded", { summary: "inner done" });
      yield* mail.onRunEnded(inner.runId);
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]!.replyTo).toEqual({ kind: "run", runId: outer.runId });
      expect(deliveries[0]!.report).toMatchObject({
        taskId: inner.taskId,
        rootTaskId: outer.taskId,
        parentTaskId: outer.taskId,
        requesterBotId: b,
        executorBotId: c,
        status: "completed",
        summary: "inner done",
      });
    }),
  ),
);

it.effect("DD-1013 an answer with inReplyTo joins the answered task's root", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries } = yield* setup;
      const a = botId("a");
      const b = botId("b");
      const c = botId("c");
      const aCaller = threadId("a-caller");
      const bThread = threadId("b-run-thread");
      const bLater = threadId("b-later-thread");
      yield* insertBot(sql, a);
      yield* insertBot(sql, b);
      yield* insertBot(sql, c);
      yield* insertRunningRun(sql, a, aCaller, "run-a-manual");

      const outer = yield* mail.send(aCaller, { toBotId: b, text: "outer task" });
      yield* sql`UPDATE bot_runs SET thread_id = ${bThread} WHERE id = ${outer.runId}`.pipe(
        Effect.orDie,
      );
      const inner = yield* mail.send(bThread, { toBotId: c, text: "inner task" });
      yield* sql`
        UPDATE bot_runs SET finish_report_json = ${JSON.stringify({
          status: "needs_input",
          artifacts: [],
          questions: ["Which dataset?"],
        })} WHERE id = ${inner.runId}
      `.pipe(Effect.orDie);
      yield* endRun(sql, inner.runId, "succeeded", { summary: "Need a decision." });
      yield* mail.onRunEnded(inner.runId);
      expect(deliveries[0]!.report.status).toBe("needs_input");

      // Answering from an unrelated run proves the lineage comes from the answered task.
      yield* endRun(sql, outer.runId, "succeeded", { summary: "waiting" });
      yield* insertRunningRun(sql, b, bLater, "run-b-later");
      const answer = yield* mail.send(bLater, {
        toBotId: c,
        text: "Use the public dataset.",
        inReplyTo: inner.taskId,
      });
      expect(answer.taskId).not.toBe(inner.taskId);
      expect(answer.rootTaskId).toBe(outer.taskId);
      const [row] = yield* sql<{
        root_task_id: string | null;
        parent_task_id: string | null;
      }>`SELECT root_task_id, parent_task_id FROM delegated_tasks WHERE id = ${answer.taskId}`.pipe(
        Effect.orDie,
      );
      expect(row).toEqual({ root_task_id: outer.taskId, parent_task_id: outer.taskId });
    }),
  ),
);

it.effect("DD-1013 inReplyTo to another Bot's task is refused", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail } = yield* setup;
      const sender = botId("sender");
      const target = botId("target");
      const caller = threadId("caller");
      yield* insertBot(sql, sender, { conversationThreadId: caller });
      yield* insertBot(sql, target);
      const other = botId("other");
      const otherCaller = threadId("other-caller");
      yield* insertBot(sql, other, { conversationThreadId: otherCaller });
      const foreign = yield* mail.send(otherCaller, { toBotId: target, text: "their task" });

      for (const inReplyTo of [foreign.taskId, "missing-task"]) {
        const refused = yield* Effect.flip(
          mail.send(caller, { toBotId: target, text: "answer", inReplyTo }),
        );
        expect(refused).toMatchObject({
          _tag: "BotValidationError",
          message: "inReplyTo must name a delegated task this Bot sent.",
        });
      }
      expect((yield* rowCounts(sql)).mail).toBe(1);
    }),
  ),
);

it.effect("DD-1013 an empty finish summary still yields a non-empty report", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries } = yield* setup;
      const sender = botId("sender");
      const target = botId("target");
      const caller = threadId("caller");
      yield* insertBot(sql, sender, { conversationThreadId: caller });
      yield* insertBot(sql, target);
      const finishReport = {
        status: "needs_input" as const,
        artifacts: [{ url: "https://example.com/spec" }],
        questions: ["Which dataset should I use?"],
      };
      const reported = yield* mail.send(caller, { toBotId: target, text: "with report" });
      yield* sql`
        UPDATE bot_runs SET finish_report_json = ${JSON.stringify(finishReport)}
        WHERE id = ${reported.runId}
      `.pipe(Effect.orDie);
      yield* endRun(sql, reported.runId, "succeeded", { summary: "  " });
      yield* mail.onRunEnded(reported.runId);
      const plain = yield* mail.send(caller, { toBotId: target, text: "without report" });
      yield* endRun(sql, plain.runId, "succeeded", { summary: "" });
      yield* mail.onRunEnded(plain.runId);

      const summary = "Bot bot-target finished without a summary.";
      expect(deliveries.map((receipt) => receipt.report)).toMatchObject([
        { ...finishReport, summary, synthesized: false },
        { status: "completed", summary, artifacts: [], questions: [], synthesized: false },
      ]);
    }),
  ),
);

it.effect("DD-1013 a silent failure with no message says it ended without a reply", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries } = yield* setup;
      const sender = botId("sender");
      const target = botId("target");
      const caller = threadId("caller");
      yield* insertBot(sql, sender, { conversationThreadId: caller });
      yield* insertBot(sql, target);
      const sent = yield* mail.send(caller, { toBotId: target, text: "check status" });
      yield* endRun(sql, sent.runId, "silent_failure");
      yield* mail.onRunEnded(sent.runId);

      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]!.report).toMatchObject({
        status: "failed",
        synthesized: true,
        summary: "Bot bot-target ended its turn without a reply or report.",
      });
    }),
  ),
);

it.effect("DD-1013 metadata round-trips unchanged into the task report", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries } = yield* setup;
      const sender = botId("sender");
      const target = botId("target");
      const caller = threadId("caller");
      const metadata = '  {"alpha":[1,2],"nested":{"note":"保留 & <tag>"}} \n';
      yield* insertBot(sql, sender, { conversationThreadId: caller });
      yield* insertBot(sql, target);
      const sent = yield* mail.send(caller, { toBotId: target, text: "work", metadata });
      const [stored] = yield* sql<{ metadata: string | null }>`
        SELECT metadata FROM delegated_tasks WHERE id = ${sent.taskId}
      `.pipe(Effect.orDie);
      expect(stored?.metadata).toBe(metadata);

      yield* endRun(sql, sent.runId, "succeeded", { summary: "done" });
      yield* mail.onRunEnded(sent.runId);
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]!.report.metadata).toBe(metadata);
      const [reportRow] = yield* sql<{ report_json: string | null }>`
        SELECT report_json FROM delegated_tasks WHERE id = ${sent.taskId}
      `.pipe(Effect.orDie);
      const decoded = yield* decodeTaskReport(reportRow!.report_json!).pipe(Effect.orDie);
      expect(decoded.metadata).toBe(metadata);
    }),
  ),
);

it.effect(
  "DD-1013 mounted bots list delegated_task tools and the plugin bridge keeps mail.mounted",
  () =>
    Effect.gen(function* () {
      expect(DELEGATED_TASK_TOOLS.map((tool) => tool.name)).toEqual([
        DELEGATED_TASK_SEND_TOOL,
        DELEGATED_TASK_STATUS_TOOL,
      ]);
      expect(DELEGATED_TASK_TOOLS.every((tool) => tool.pluginId === DELEGATED_TASK_MOUNT_ID)).toBe(
        true,
      );
      const patch = yield* decodeBotPatch({
        mail: { action: "setMounted", mounted: true },
      }).pipe(Effect.orDie);
      expect(patch).toEqual({ mail: { action: "setMounted", mounted: true } });
    }),
);

const seedLegacyMail = (file: string) => {
  const db = new NodeSqlite.DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE bots (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL);
      CREATE TABLE bot_mail_senders (
        bot_id TEXT PRIMARY KEY NOT NULL,
        paused INTEGER NOT NULL DEFAULT 0,
        tripped INTEGER NOT NULL DEFAULT 0,
        generation INTEGER NOT NULL DEFAULT 0,
        max_rounds INTEGER NOT NULL DEFAULT 0,
        used_rounds INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE bot_mail (
        id TEXT PRIMARY KEY NOT NULL,
        from_bot_id TEXT NOT NULL,
        to_bot_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        dispatch_key TEXT,
        run_id TEXT NOT NULL UNIQUE,
        reply_to_json TEXT NOT NULL,
        text TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('running', 'pending', 'delivered', 'closed')),
        receipt_status TEXT,
        receipt_summary TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );
      INSERT INTO bots VALUES ('bot-sender', 'Sender'), ('bot-target', 'Target');
      INSERT INTO bot_mail_senders VALUES ('bot-sender', 1, 1, 3, 5, 2);
      INSERT INTO bot_mail VALUES
        ('legacy-pending', 'bot-sender', 'bot-target', 3, 'legacy-key', 'run-legacy-pending',
          '{"kind":"thread","threadId":"thread-legacy"}', 'legacy work', 'pending',
          'succeeded', 'legacy summary', '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z'),
        ('legacy-running', 'bot-sender', 'bot-target', 3, NULL, 'run-legacy-running',
          '{"kind":"thread","threadId":"thread-legacy"}', 'legacy running', 'running',
          NULL, NULL, '2026-01-01T00:02:00.000Z', NULL);
    `);
  } finally {
    db.close();
  }
};

it.effect("DD-1013 migrates in-flight BotMail rows to delegated tasks without loss", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "botmail-inflight-" });
    seedLegacyMail(`${home}/bots.sqlite`);
    const withDb = <A, E, R>(test: Effect.Effect<A, E, R>) =>
      test.pipe(
        Effect.provide(BotDatabase.layer.pipe(Layer.provide(ServerConfig.layerTest(home, home)))),
      );

    const migrated = yield* Effect.gen(function* () {
      const sql = yield* BotDatabase.BotDatabase;
      const rows = yield* sql<Record<string, unknown>>`
        SELECT id, from_bot_id, to_bot_id, generation, dispatch_key, run_id,
          root_task_id, parent_task_id, metadata, report_json, reply_to_json, text,
          state, receipt_status, receipt_summary, created_at, completed_at, attempts
        FROM delegated_tasks ORDER BY id
      `.pipe(Effect.orDie);
      const legacyTables = yield* sql<{ name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table'
          AND name IN ('bot_mail', 'bot_mail_senders')
      `.pipe(Effect.orDie);
      const senderColumns = yield* sql<{ name: string }>`PRAGMA table_info(delegated_task_senders)`;
      const { mail, deliveries } = yield* setup;
      const sender = botId("sender");
      const before = yield* readMailSender(sql, sender, true);
      yield* sql`UPDATE delegated_task_senders SET paused = 0 WHERE bot_id = ${sender}`.pipe(
        Effect.orDie,
      );
      yield* mail.reconcile(sender);
      return { rows, legacyTables, senderColumns, before, deliveries };
    }).pipe(withDb);

    expect(migrated.legacyTables).toEqual([]);
    expect(migrated.senderColumns.map(({ name }) => name)).toEqual([
      "bot_id",
      "paused",
      "tripped",
      "generation",
    ]);
    expect(migrated.before).toEqual({
      mounted: true,
      paused: true,
      tripped: true,
      undeliveredReports: 0,
    });
    expect(migrated.rows).toEqual([
      {
        id: "legacy-pending",
        from_bot_id: "bot-sender",
        to_bot_id: "bot-target",
        generation: 3,
        dispatch_key: "legacy-key",
        run_id: "run-legacy-pending",
        root_task_id: "legacy-pending",
        parent_task_id: null,
        metadata: null,
        report_json: null,
        reply_to_json: '{"kind":"thread","threadId":"thread-legacy"}',
        text: "legacy work",
        state: "pending",
        receipt_status: "succeeded",
        receipt_summary: "legacy summary",
        created_at: "2026-01-01T00:00:00.000Z",
        completed_at: "2026-01-01T00:01:00.000Z",
        attempts: 0,
      },
      {
        id: "legacy-running",
        from_bot_id: "bot-sender",
        to_bot_id: "bot-target",
        generation: 3,
        dispatch_key: null,
        run_id: "run-legacy-running",
        root_task_id: "legacy-running",
        parent_task_id: null,
        metadata: null,
        report_json: null,
        reply_to_json: '{"kind":"thread","threadId":"thread-legacy"}',
        text: "legacy running",
        state: "running",
        receipt_status: null,
        receipt_summary: null,
        created_at: "2026-01-01T00:02:00.000Z",
        completed_at: null,
        attempts: 0,
      },
    ]);
    expect(migrated.deliveries).toHaveLength(1);
    expect(migrated.deliveries[0]).toMatchObject({
      mailId: "legacy-pending",
      status: "succeeded",
      summary: "legacy summary",
      report: {
        taskId: "legacy-pending",
        rootTaskId: "legacy-pending",
        parentTaskId: null,
        requesterBotId: "bot-sender",
        executorBotId: "bot-target",
        executorRunId: "run-legacy-pending",
        status: "completed",
        summary: "legacy summary",
        synthesized: false,
      },
    });
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("DD-1013 a delegation ping-pong trips the configured hourly breaker", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail } = yield* setup;
      const a = botId("alpha");
      const b = botId("beta");
      const aManualThread = threadId("alpha-manual");
      yield* TestClock.adjust("1 second");
      yield* insertBot(sql, a);
      yield* insertBot(sql, b);
      yield* Wakes.setMaxRunsPerHour(sql, a, 2);
      yield* Wakes.setMaxRunsPerHour(sql, b, 2);
      yield* insertRunningRun(sql, a, aManualThread, "run-alpha-manual");

      const first = yield* mail.send(aManualThread, { toBotId: b, text: "ping 1" });
      const bThread1 = threadId("beta-turn-1");
      yield* sql`UPDATE bot_runs SET thread_id = ${bThread1} WHERE id = ${first.runId}`.pipe(
        Effect.orDie,
      );
      yield* endRun(sql, BotRunId.make("run-alpha-manual"), "succeeded");

      const second = yield* mail.send(bThread1, { toBotId: a, text: "pong 1" });
      const aThread2 = threadId("alpha-turn-2");
      yield* sql`UPDATE bot_runs SET thread_id = ${aThread2} WHERE id = ${second.runId}`.pipe(
        Effect.orDie,
      );
      yield* endRun(sql, first.runId, "succeeded");
      const afterOne = yield* Wakes.readBreaker(
        sql,
        b,
        DateTime.toEpochMillis(yield* DateTime.now),
      );
      expect(afterOne).toMatchObject({ maxRunsPerHour: 2, runsInWindow: 1, trippedAt: null });

      const third = yield* mail.send(aThread2, { toBotId: b, text: "ping 2" });
      const bThread2 = threadId("beta-turn-2");
      yield* sql`UPDATE bot_runs SET thread_id = ${bThread2} WHERE id = ${third.runId}`.pipe(
        Effect.orDie,
      );
      yield* endRun(sql, second.runId, "succeeded");

      const fourth = yield* mail.send(bThread2, { toBotId: a, text: "pong 2" });
      const aThread4 = threadId("alpha-turn-4");
      yield* sql`UPDATE bot_runs SET thread_id = ${aThread4} WHERE id = ${fourth.runId}`.pipe(
        Effect.orDie,
      );
      yield* endRun(sql, third.runId, "succeeded");

      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const beforeTrip = yield* Wakes.readBreaker(sql, b, now);
      expect(beforeTrip).toMatchObject({ maxRunsPerHour: 2, runsInWindow: 2, trippedAt: null });
      const trip = yield* Wakes.checkBreaker(sql, b, now);
      expect(trip).toMatchObject({
        open: true,
        tripped: true,
        breaker: {
          maxRunsPerHour: 2,
          runsInWindow: 2,
          trippedReason: "2 background runs in one hour reached the limit of 2.",
        },
      });
      const otherTrip = yield* Wakes.checkBreaker(sql, a, now);
      expect(otherTrip).toMatchObject({ open: true, tripped: true });
      expect((yield* Wakes.readBreaker(sql, b, now)).trippedAt).toBe(now);

      yield* Wakes.resetBreaker(sql, b, now + 1_000);
      const afterReset = yield* Wakes.checkBreaker(sql, b, now + 1_000);
      expect(afterReset).toMatchObject({
        open: false,
        tripped: false,
        breaker: { maxRunsPerHour: 2, runsInWindow: 0, trippedAt: null },
      });
    }),
  ),
);

it.effect("DD-1013 sending to a Bot stopped by its hourly breaker fails visibly", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail } = yield* setup;
      const sender = botId("sender");
      const target = botId("target");
      const caller = threadId("caller");
      yield* TestClock.adjust("1 second");
      yield* insertBot(sql, sender, { conversationThreadId: caller });
      yield* insertBot(sql, target);
      yield* Wakes.setMaxRunsPerHour(sql, target, 1);
      const first = yield* mail.send(caller, { toBotId: target, text: "first" });
      yield* endRun(sql, first.runId, "succeeded", { summary: "done" });
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      expect(yield* Wakes.checkBreaker(sql, target, now)).toMatchObject({ tripped: true });

      const error = yield* Effect.flip(mail.send(caller, { toBotId: target, text: "second" }));
      expect(error).toMatchObject({
        _tag: "BotValidationError",
        message: "The target Bot hit its hourly run limit; reset it in its Bot settings first.",
      });
      const rows = yield* sql<{ id: string }>`SELECT id FROM delegated_tasks`.pipe(Effect.orDie);
      expect(rows).toEqual([{ id: first.taskId }]);
    }),
  ),
);

it.effect(
  "DD-1013 synthesizes failed reports from run errors and timeouts when no assistant text exists",
  () =>
    withBotDb(
      Effect.gen(function* () {
        const { sql, mail, deliveries } = yield* setup;
        const sender = botId("sender");
        const target = botId("target");
        const caller = threadId("caller");
        yield* insertBot(sql, sender, { conversationThreadId: caller });
        yield* insertBot(sql, target);

        const errored = yield* mail.send(caller, { toBotId: target, text: "fail" });
        yield* endRun(sql, errored.runId, "errored", { reason: "Provider crashed." });
        yield* mail.onRunEnded(errored.runId);
        expect(deliveries[0]!.report).toMatchObject({
          status: "failed",
          synthesized: true,
          summary: "Provider crashed.",
          artifacts: [],
          questions: [],
        });

        const timedOut = yield* mail.send(caller, { toBotId: target, text: "wait" });
        yield* endRun(sql, timedOut.runId, "timed_out");
        yield* mail.onRunEnded(timedOut.runId);
        expect(deliveries[1]!.report).toMatchObject({
          status: "failed",
          synthesized: true,
          summary: "Timed out without a reply.",
          artifacts: [],
          questions: [],
        });
        const status = yield* mail.status(caller);
        expect(status.sender.tripped).toBe(true);
      }),
    ),
);

it.effect("DD-1013 failed deliveries count as undelivered until reset", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveryResult } = yield* setup;
      const sender = botId("sender");
      const target = botId("target");
      const caller = threadId("caller");
      const reason = "The target Bot no longer exists.";
      yield* insertBot(sql, sender);
      yield* insertBot(sql, target);
      yield* insertRunningRun(sql, sender, caller, "run-caller");
      const sent = yield* mail.send(caller, { toBotId: target, text: "work" });
      deliveryResult.run = { ok: false, permanent: true, reason };
      yield* endRun(sql, sent.runId, "succeeded", { summary: "done" });
      yield* mail.onRunEnded(sent.runId);

      const failed = yield* mail.status(caller, sent.taskId);
      expect(failed.mail).toMatchObject({ id: sent.taskId, state: "failed" });
      expect(failed.sender).toMatchObject({
        undeliveredReports: 1,
        lastUndeliveredReason: reason,
      });

      yield* mail.applyAction(sender, { action: "reset" });
      const reset = yield* mail.status(caller);
      expect(reset.sender).toMatchObject({
        paused: false,
        tripped: false,
        undeliveredReports: 0,
      });
      expect("lastUndeliveredReason" in reset.sender).toBe(false);
    }),
  ),
);

it.effect("DD-1016 every Bot can query a complete task chain by root id", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail } = yield* setup;
      const rootRequester = botId("root-req");
      const midWorker = botId("mid-worker");
      const leafWorker = botId("leaf-worker");
      const rootThread = threadId("root-conv");
      const midRunThread = threadId("mid-run");
      yield* insertBot(sql, rootRequester, { conversationThreadId: rootThread });
      yield* insertBot(sql, midWorker);
      yield* insertBot(sql, leafWorker);

      const root = yield* mail.send(rootThread, {
        toBotId: midWorker,
        text: "secret prompt that must not leak",
      });
      yield* sql`UPDATE bot_runs SET thread_id = ${midRunThread} WHERE id = ${root.runId}`;
      const child = yield* mail.send(midRunThread, {
        toBotId: leafWorker,
        text: "another secret child prompt",
      });

      // Also insert a work_session variant row under the same root (M3 alignment).
      const wsReport = JSON.stringify({
        executorKind: "work_session",
        taskId: "task-ws-1",
        rootTaskId: root.rootTaskId,
        parentTaskId: root.taskId,
        requesterBotId: midWorker,
        projectId: "proj-work-1",
        scheduledTaskId: "sched-work-1",
        executorThreadId: "thread-work-session-1",
        status: "completed",
        summary: "Work session finished PR review",
        artifacts: [{ url: "https://example.com/pr/1", title: "PR #1" }],
        questions: [],
        synthesized: false,
      });
      yield* sql`
        INSERT INTO delegated_tasks (
          id, root_task_id, parent_task_id, from_bot_id, to_bot_id, generation,
          run_id, reply_to_json, text, state, report_json, created_at, completed_at
        ) VALUES (
          'task-ws-1', ${root.rootTaskId}, ${root.taskId}, ${midWorker}, ${leafWorker}, 0,
          'run-ws-placeholder', ${JSON.stringify({ kind: "run", runId: root.runId })},
          'work session prompt', 'delivered', ${wsReport}, '2026-12-24T00:05:00.000Z', '2026-12-24T00:06:00.000Z'
        )
      `;

      const chain = yield* mail.queryTaskChain(root.rootTaskId);
      expect(chain.found).toBe(true);
      if (!chain.found) return;

      expect(chain.tasks.map((task) => task.taskId)).toEqual([
        root.taskId,
        child.taskId,
        "task-ws-1",
      ]);
      expect(chain.tasks[0]?.parentTaskId).toBeNull();
      expect(chain.tasks[0]?.requester).toEqual({
        botId: rootRequester,
        replyTo: { kind: "thread", threadId: rootThread },
      });
      expect(chain.tasks[0]?.executor).toMatchObject({
        executorKind: "bot",
        botId: midWorker,
        runId: root.runId,
      });
      expect(chain.tasks[1]?.parentTaskId).toBe(root.taskId);
      expect(chain.tasks[1]?.requester).toEqual({
        botId: midWorker,
        replyTo: { kind: "run", runId: root.runId },
      });
      // Work session executor variant does not fabricate a Bot or Run.
      expect(chain.tasks[2]?.executor).toEqual({
        executorKind: "work_session",
        projectId: "proj-work-1",
        scheduledTaskId: "sched-work-1",
        threadId: "thread-work-session-1",
      });
      // Prompt text is never exposed in the query result.
      expect(JSON.stringify(chain)).not.toContain("secret prompt");
      expect(JSON.stringify(chain)).not.toContain("work session prompt");
    }),
  ),
);

it.effect("DD-1016 task-chain query is read-only and unknown roots are explicit", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail } = yield* setup;
      const missing = yield* mail.queryTaskChain("unknown-root-id");
      expect(missing).toEqual({ found: false, rootTaskId: "unknown-root-id" });

      const sender = botId("ro-sender");
      const target = botId("ro-target");
      const caller = threadId("ro-caller");
      yield* insertBot(sql, sender, { conversationThreadId: caller });
      yield* insertBot(sql, target);
      const sent = yield* mail.send(caller, { toBotId: target, text: "read-only check" });

      const snapshotBefore = yield* sql`SELECT * FROM delegated_tasks WHERE id = ${sent.taskId}`;
      const result = yield* mail.queryTaskChain(sent.rootTaskId);
      const snapshotAfter = yield* sql`SELECT * FROM delegated_tasks WHERE id = ${sent.taskId}`;

      expect(result.found).toBe(true);
      expect(snapshotAfter).toEqual(snapshotBefore);

      // Querying by a non-root child task id returns explicit not-found.
      const childTarget = botId("ro-child-target");
      const targetRunThread = threadId("ro-target-run");
      yield* insertBot(sql, childTarget);
      yield* sql`UPDATE bot_runs SET thread_id = ${targetRunThread} WHERE id = ${sent.runId}`;
      const child = yield* mail.send(targetRunThread, { toBotId: childTarget, text: "child" });
      expect(yield* mail.queryTaskChain(child.taskId)).toEqual({
        found: false,
        rootTaskId: child.taskId,
      });
    }),
  ),
);

it.effect("DD-1016 task-chain cost is aggregated per task without double counting", () =>
  withBotDb(
    Effect.gen(function* () {
      const sql = yield* BotDatabase.BotDatabase;
      const wake = yield* BotDatabase.DelegatedTaskWake;
      const sender = botId("cost-sender");
      const mid = botId("cost-mid");
      const leaf = botId("cost-leaf");
      const caller = threadId("cost-caller");
      const midThread = threadId("cost-mid-run");
      yield* insertBot(sql, sender, { conversationThreadId: caller });
      yield* insertBot(sql, mid);
      yield* insertBot(sql, leaf);

      let nextRun = 0;
      const costsByRun = new Map<string, TaskCostSnapshot>();
      const deliveries: Array<DelegatedTaskReceipt> = [];
      const mail = make({
        sql,
        wake,
        bus: {
          subscribe: () => Stream.empty,
          emit: () => Effect.die("unused"),
        },
        runs: {
          requestWake: (request) =>
            Effect.gen(function* () {
              const runId = BotRunId.make(`cost-run-${++nextRun}`);
              if (request.claim !== undefined && !(yield* request.claim(runId))) return undefined;
              yield* sql`
                INSERT INTO bot_runs (id, bot_id, trigger_json, input, started_at, status)
                VALUES (${runId}, ${request.botId}, ${encodeTrigger(request.trigger)}, ${request.input ?? null}, ${yield* isoNow}, 'running')
              `.pipe(Effect.orDie);
              return { runId, deduped: false, coalesced: false };
            }),
        },
        delivery: {
          group: (r) => Effect.sync(() => (deliveries.push(r), deliveryOk)),
          thread: (r) => Effect.sync(() => (deliveries.push(r), deliveryOk)),
          run: (r) => Effect.sync(() => (deliveries.push(r), deliveryOk)),
        },
        lastAssistantText: () => Effect.undefined,
        readRunCost: (runId) =>
          Effect.succeed(
            costsByRun.get(runId) ?? {
              status: "unavailable",
              source: "unavailable",
              amountUsd: null,
              currency: null,
              tokens: null,
              reason: "missing",
            },
          ),
      });

      const root = yield* mail.send(caller, { toBotId: mid, text: "root task" });
      yield* sql`UPDATE bot_runs SET thread_id = ${midThread} WHERE id = ${root.runId}`;
      const child = yield* mail.send(midThread, { toBotId: leaf, text: "child task" });

      costsByRun.set(root.runId, {
        status: "priced",
        source: "provider_reported",
        amountUsd: 0.12,
        currency: "USD",
        tokens: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
        model: "claude-sonnet-4",
      });
      costsByRun.set(child.runId, {
        status: "priced",
        source: "model_priced",
        amountUsd: 0.08,
        currency: "USD",
        tokens: { inputTokens: 500, outputTokens: 300, totalTokens: 800 },
        model: "gpt-5.4",
      });

      yield* endRun(sql, child.runId, "succeeded", { summary: "child done" });
      yield* mail.onRunEnded(child.runId);
      yield* endRun(sql, root.runId, "succeeded", { summary: "root done" });
      yield* mail.onRunEnded(root.runId);
      // Reconcile again: must not double-count or overwrite recorded snapshots.
      yield* mail.reconcile();

      const chain = yield* mail.queryTaskChain(root.rootTaskId);
      expect(chain.found).toBe(true);
      if (!chain.found) return;
      expect(chain.cost.complete).toBe(true);
      expect(chain.cost.taskCount).toBe(2);
      expect(chain.cost.pricedTaskCount).toBe(2);
      expect(chain.cost.knownCostUsd).toBeCloseTo(0.2, 6);
      expect(chain.cost.knownTokens).toEqual({
        inputTokens: 1500,
        outputTokens: 500,
        totalTokens: 2000,
      });
      expect(chain.cost.sources).toEqual(["provider_reported", "model_priced"]);

      // Direct aggregation also deduplicates repeated taskIds.
      const deduped = aggregateTaskChainCost([
        { taskId: root.taskId, cost: chain.tasks[0]!.cost },
        { taskId: root.taskId, cost: chain.tasks[0]!.cost },
        { taskId: child.taskId, cost: chain.tasks[1]!.cost },
      ]);
      expect(deduped.taskCount).toBe(2);
      expect(deduped.knownCostUsd).toBeCloseTo(0.2, 6);
    }),
  ),
);

it.effect("DD-1016 unpriced and unavailable cost is never displayed as zero", () =>
  Effect.sync(() => {
    const unpricedOnly = aggregateTaskChainCost([
      {
        taskId: "t-unpriced",
        cost: {
          status: "unpriced",
          source: "unpriced",
          amountUsd: null,
          currency: null,
          tokens: { inputTokens: 400, outputTokens: 100, totalTokens: 500 },
          model: "custom-local-model",
          reason: "unpriced_model",
        },
      },
    ]);
    expect(unpricedOnly.knownCostUsd).toBeNull();
    expect(unpricedOnly.currency).toBeNull();
    expect(unpricedOnly.complete).toBe(false);
    const unpricedSection = formatTaskChainCostSection(unpricedOnly);
    expect(unpricedSection).toContain("unpriced");
    expect(unpricedSection).not.toContain("$0");

    const unavailableOnly = aggregateTaskChainCost([
      {
        taskId: "t-unavailable",
        cost: {
          status: "unavailable",
          source: "unavailable",
          amountUsd: null,
          currency: null,
          tokens: null,
          reason: "work_session_cost_unavailable",
        },
      },
    ]);
    expect(unavailableOnly.knownCostUsd).toBeNull();
    expect(unavailableOnly.knownTokens).toBeNull();
    expect(unavailableOnly.complete).toBe(false);
    const unavailableSection = formatTaskChainCostSection(unavailableOnly);
    expect(unavailableSection).toContain("unavailable");
    expect(unavailableSection).toContain("tokens unavailable");
    expect(unavailableSection).not.toContain("$0");
    expect(unavailableSection).not.toContain("0 tokens");

    // Incomplete, partial, subagent, or thread-level-only turn usage must never be priced as complete or coerce missing tokens to 0.
    const makeProjection = (providerTurns: ReadonlyArray<Record<string, unknown>>) =>
      ({
        runs: [
          {
            id: "orch-run-1",
            userMessageId: "bot-run:run-incomplete:prompt",
            modelSelection: { model: "claude-sonnet-4" },
          },
        ],
        attempts: [{ id: "attempt-1", runId: "orch-run-1" }],
        providerTurns,
      }) as never;
    const rateTable = new Map([
      [
        "claude-sonnet-4",
        {
          inputCostPerToken: 0.00001,
          outputCostPerToken: 0.00003,
          cacheReadCostPerToken: 0.000001,
          cacheCreationCostPerToken: 0.0000125,
          cacheCreation1hCostPerToken: 0.0000125,
          fast: null,
          ultrafast: null,
          contextTiers: [],
        },
      ],
    ]);

    const partialSnap = snapshotBotRunCost(
      makeProjection([
        {
          runAttemptId: "attempt-1",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "partial",
            inputTokens: 1000,
            hasSubagents: false,
          },
        },
      ]),
      BotRunId.make("run-incomplete"),
      { rateTable },
    );
    expect(partialSnap.status).toBe("unavailable");
    expect(partialSnap.amountUsd).toBeNull();
    expect(partialSnap.tokens).toBeNull();

    const subagentSnap = snapshotBotRunCost(
      makeProjection([
        {
          runAttemptId: "attempt-1",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            inputTokens: 1000,
            outputTokens: 200,
            hasSubagents: true,
          },
        },
      ]),
      BotRunId.make("run-incomplete"),
      { rateTable },
    );
    expect(subagentSnap.status).toBe("unavailable");
    expect(subagentSnap.amountUsd).toBeNull();
    expect(subagentSnap.tokens).toBeNull();

    const threadLevelOnlySnap = snapshotBotRunCost(
      makeProjection([
        {
          runAttemptId: "attempt-1",
          tokenUsage: {
            usedTokens: 1000,
            inputTokens: 1000,
            updatedAt: "2026-12-24T00:00:00.000Z",
          },
        },
      ]),
      BotRunId.make("run-incomplete"),
      { rateTable },
    );
    expect(threadLevelOnlySnap.status).toBe("unavailable");
    expect(threadLevelOnlySnap.amountUsd).toBeNull();
    expect(threadLevelOnlySnap.tokens).toBeNull();

    // Zero otherUsage with hasSubagents: false means verified zero extra usage (Claude first turn) and prices normally.
    const zeroOtherUsageSnap = snapshotBotRunCost(
      makeProjection([
        {
          runAttemptId: "attempt-1",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            inputTokens: 1700,
            outputTokens: 50,
            hasSubagents: false,
            otherUsage: { inputTokens: 0, outputTokens: 0 },
          },
        },
      ]),
      BotRunId.make("run-incomplete"),
      { rateTable },
    );
    expect(zeroOtherUsageSnap.status).toBe("priced");
    expect(zeroOtherUsageSnap.source).toBe("model_priced");
    expect(zeroOtherUsageSnap.amountUsd).toBeCloseTo(0.0185, 6);
    expect(zeroOtherUsageSnap.tokens).toEqual({
      inputTokens: 1700,
      outputTokens: 50,
      totalTokens: 1750,
    });

    // Non-zero otherUsage is still treated as incomplete.
    const nonZeroOtherUsageSnap = snapshotBotRunCost(
      makeProjection([
        {
          runAttemptId: "attempt-1",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            inputTokens: 1700,
            outputTokens: 50,
            hasSubagents: false,
            otherUsage: { inputTokens: 10, outputTokens: 0 },
          },
        },
      ]),
      BotRunId.make("run-incomplete"),
      { rateTable },
    );
    expect(nonZeroOtherUsageSnap.status).toBe("unavailable");
    expect(nonZeroOtherUsageSnap.amountUsd).toBeNull();
    expect(nonZeroOtherUsageSnap.tokens).toBeNull();

    // One token total cannot be split across models, so a mixed turn is never priced as one model.
    const mixedModelSnap = snapshotBotRunCost(
      makeProjection([
        {
          runAttemptId: "attempt-1",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            inputTokens: 1700,
            outputTokens: 50,
            hasSubagents: false,
            models: ["claude-sonnet-4", "claude-opus-4"],
          },
        },
      ]),
      BotRunId.make("run-incomplete"),
      { rateTable },
    );
    expect(mixedModelSnap).toMatchObject({
      status: "unpriced",
      amountUsd: null,
      tokens: { totalTokens: 1750 },
      reason: "multiple_models",
    });
  }),
);

it.effect("DD-1016 Task Report includes the host-rendered task-chain cost once", () =>
  withBotDb(
    Effect.gen(function* () {
      const sql = yield* BotDatabase.BotDatabase;
      const wake = yield* BotDatabase.DelegatedTaskWake;
      const sender = botId("fmt-sender");
      const target = botId("fmt-target");
      const caller = threadId("fmt-caller");
      yield* insertBot(sql, sender, { conversationThreadId: caller });
      yield* insertBot(sql, target);

      const posted: Array<{
        readonly commandId: string;
        readonly messageId: string;
        readonly text: string;
      }> = [];
      const threadDeliver = makeThreadDelivery(((command: {
        readonly commandId: string;
        readonly messageId: string;
        readonly text: string;
      }) =>
        Effect.sync(() => {
          if (!posted.some((entry) => entry.commandId === command.commandId)) {
            posted.push(command);
          }
        })) as never);

      let nextRun = 0;
      const mail = make({
        sql,
        wake,
        bus: {
          subscribe: () => Stream.empty,
          emit: () => Effect.die("unused"),
        },
        runs: {
          requestWake: (request) =>
            Effect.gen(function* () {
              const runId = BotRunId.make(`fmt-run-${++nextRun}`);
              if (request.claim !== undefined && !(yield* request.claim(runId))) return undefined;
              yield* sql`
                INSERT INTO bot_runs (id, bot_id, trigger_json, input, started_at, status)
                VALUES (${runId}, ${request.botId}, ${encodeTrigger(request.trigger)}, ${request.input ?? null}, ${yield* isoNow}, 'running')
              `.pipe(Effect.orDie);
              return { runId, deduped: false, coalesced: false };
            }),
        },
        delivery: {
          group: () => Effect.succeed(deliveryOk),
          thread: threadDeliver,
          run: () => Effect.succeed(deliveryOk),
        },
        lastAssistantText: () => Effect.undefined,
        readRunCost: () =>
          Effect.succeed({
            status: "priced",
            source: "model_priced",
            amountUsd: 0.0042,
            currency: "USD",
            tokens: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 },
            model: "claude-sonnet-4",
          }),
      });

      const sent = yield* mail.send(caller, { toBotId: target, text: "analyze" });
      yield* endRun(sql, sent.runId, "succeeded", { summary: "Analysis complete." });
      yield* mail.onRunEnded(sent.runId);
      yield* mail.reconcile();

      expect(posted).toHaveLength(1);
      expect(posted[0]!.commandId).toBe(`bot-mail-receipt:${sent.taskId}`);
      expect(posted[0]!.messageId).toBe(`bot-mail:${sent.taskId}`);
      expect(posted[0]!.text).toContain("**Task Report**");
      expect(posted[0]!.text).toContain("Analysis complete.");
      expect(posted[0]!.text).toContain("**Task-Chain Cost**");
      expect(posted[0]!.text).toContain("$0.0042 USD (model-priced)");
      expect(posted[0]!.text).toContain("1,000 tokens");
      expect(posted[0]!.text.match(/\*\*Task-Chain Cost\*\*/g)).toHaveLength(1);
    }),
  ),
);

it.effect("DD-1016 finish without status preserves report artifacts and questions", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries } = yield* setup;
      const sender = botId("f1-sender");
      const target = botId("f1-target");
      const caller = threadId("f1-caller");
      yield* insertBot(sql, sender, { conversationThreadId: caller });
      yield* insertBot(sql, target);

      const sent = yield* mail.send(caller, { toBotId: target, text: "draft plan" });
      const reportWithoutStatus = JSON.stringify({
        artifacts: [{ url: "https://example.com/spec", title: "Draft Spec" }],
        questions: ["Should we enable feature flag X?"],
      });
      yield* sql`
        UPDATE bot_runs
        SET status = 'succeeded', finish_summary = 'Draft complete', finish_report_json = ${reportWithoutStatus}
        WHERE id = ${sent.runId}
      `;
      yield* mail.onRunEnded(sent.runId);

      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]!.report).toMatchObject({
        status: "completed",
        summary: "Draft complete",
        artifacts: [{ url: "https://example.com/spec", title: "Draft Spec" }],
        questions: ["Should we enable feature flag X?"],
        synthesized: false,
      });
    }),
  ),
);

it.effect("DD-1016 host-synthesized report never has an empty summary", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail, deliveries } = yield* setup;
      const sender = botId("f2-sender");
      const target = botId("f2-target");
      const caller = threadId("f2-caller");
      yield* insertBot(sql, sender, { conversationThreadId: caller });
      yield* insertBot(sql, target);

      const blankError = yield* mail.send(caller, { toBotId: target, text: "blank error" });
      yield* endRun(sql, blankError.runId, "errored", { reason: "   " });
      yield* mail.onRunEnded(blankError.runId);

      const emptyTimeout = yield* mail.send(caller, { toBotId: target, text: "empty timeout" });
      yield* endRun(sql, emptyTimeout.runId, "timed_out", { reason: "" });
      yield* mail.onRunEnded(emptyTimeout.runId);

      expect(deliveries[0]!.report.synthesized).toBe(true);
      expect(deliveries[0]!.report.summary.trim().length).toBeGreaterThan(0);
      expect(deliveries[1]!.report.synthesized).toBe(true);
      expect(deliveries[1]!.report.summary).toBe("Timed out without a reply.");

      const rows = yield* sql<{ receipt_summary: string | null }>`
        SELECT receipt_summary FROM delegated_tasks WHERE id IN (${blankError.taskId}, ${emptyTimeout.taskId})
      `;
      for (const row of rows) {
        expect(row.receipt_summary?.trim().length).toBeGreaterThan(0);
      }
    }),
  ),
);

it.effect("DD-1016 task-chain query returns stored and synthesized reports unchanged", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail } = yield* setup;
      const sender = botId("f3-sender");
      const mid = botId("f3-mid");
      const leaf = botId("f3-leaf");
      const caller = threadId("f3-caller");
      const midThread = threadId("f3-mid-thread");
      yield* insertBot(sql, sender, { conversationThreadId: caller });
      yield* insertBot(sql, mid);
      yield* insertBot(sql, leaf);

      const root = yield* mail.send(caller, { toBotId: mid, text: "root" });
      yield* sql`UPDATE bot_runs SET thread_id = ${midThread} WHERE id = ${root.runId}`;
      const child = yield* mail.send(midThread, { toBotId: leaf, text: "child" });

      yield* endRun(sql, child.runId, "errored", { reason: "   " });
      yield* mail.onRunEnded(child.runId);
      yield* sql`
        UPDATE bot_runs
        SET status = 'succeeded', finish_summary = 'Root done',
          finish_report_json = ${JSON.stringify({
            artifacts: [{ url: "https://example.com/out", title: "Out" }],
            questions: ["Confirm rollout?"],
          })}
        WHERE id = ${root.runId}
      `;
      yield* mail.onRunEnded(root.runId);
      yield* mail.reconcile();

      const chain = yield* mail.queryTaskChain(root.rootTaskId);
      expect(chain.found).toBe(true);
      if (!chain.found) return;
      expect(chain.tasks).toHaveLength(2);
      expect(chain.tasks[0]?.report).toMatchObject({
        taskId: root.taskId,
        status: "completed",
        summary: "Root done",
        artifacts: [{ url: "https://example.com/out", title: "Out" }],
        questions: ["Confirm rollout?"],
        synthesized: false,
      });
      expect(chain.tasks[1]?.report).toMatchObject({
        taskId: child.taskId,
        status: "failed",
        synthesized: true,
      });
      expect(
        String((chain.tasks[1]?.report as { summary?: string } | null)?.summary ?? "").trim()
          .length,
      ).toBeGreaterThan(0);
    }),
  ),
);
