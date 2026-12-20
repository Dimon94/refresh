import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  BOT_MAIL_MOUNT_ID,
  BotBusyError,
  BotId,
  BotNotFoundError,
  BotRunId,
  BotRunTrigger,
  ThreadId,
  type BotRun,
  type ProjectId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { SqlClient } from "effect/sql/SqlClient";
import * as NodeSqlite from "node:sqlite";

import * as ServerConfig from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import * as BotDatabase from "../BotDatabase.ts";
import {
  applyLegacyMailMounts,
  applyMailSenderAction,
  make,
  readMailSender,
  type BotMailReceipt,
  type BotMailRuns,
} from "./BotMail.ts";

const encodeTrigger = Schema.encodeSync(Schema.fromJsonString(BotRunTrigger));

const isoNow = Effect.map(DateTime.now, DateTime.formatIso);

const botId = (name: string) => BotId.make(`bot-${name}`);
const threadId = (name: string) => ThreadId.make(`thread-${name}`);

const insertBot = (
  sql: SqlClient,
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
  sql: SqlClient,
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

const runningBotRun = (
  id: BotRunId,
  target: BotId,
  trigger: BotRunTrigger,
  input: string | null,
  startedAt: string,
): BotRun => ({
  id,
  botId: target,
  trigger,
  input,
  threadId: null,
  templateVersion: null,
  startedAt,
  startReceivedAt: null,
  finishReceivedAt: null,
  endedAt: null,
  outcome: { status: "running" },
  outputCount: 0,
});

/** The real single-flight reserve, minimal: one running run per Bot, inserted into bot_runs. */
const fakeTrigger = (sql: SqlClient): BotMailRuns["trigger"] =>
  Effect.fnUntraced(function* (target: BotId, trigger: BotRunTrigger, input?: string) {
    const id = BotRunId.make(SecureRandom.uuidV4Unsafe());
    const now = yield* isoNow;
    const rows = yield* sql<{ id: BotRunId }>`
      INSERT INTO bot_runs (id, bot_id, trigger_json, input, started_at, status)
      SELECT ${id}, id, ${encodeTrigger(trigger)}, ${input ?? null}, ${now}, 'running'
      FROM bots WHERE id = ${target} AND status <> 'deleted'
      ON CONFLICT (bot_id) WHERE status = 'running' DO NOTHING RETURNING id
    `.pipe(Effect.orDie);
    const [row] = rows;
    if (row !== undefined) return runningBotRun(row.id, target, trigger, input ?? null, now);
    const [bot] = yield* sql<{ id: BotId }>`
      SELECT id FROM bots WHERE id = ${target} AND status <> 'deleted'
    `.pipe(Effect.orDie);
    return bot === undefined
      ? yield* new BotNotFoundError({ botId: target })
      : yield* new BotBusyError({ botId: target });
  });

const endRun = (
  sql: SqlClient,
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
  const wake = yield* BotDatabase.BotMailWake;
  const deliveries: BotMailReceipt[] = [];
  // Tests can flip this to make the run delivery adapter report a busy sender.
  const deliveryResult = { run: true };
  const mail = make({
    sql,
    runs: { trigger: fakeTrigger(sql) },
    bus: { subscribe: () => Stream.never },
    wake,
    delivery: {
      group: (receipt) =>
        Effect.sync(() => {
          deliveries.push(receipt);
          return true;
        }),
      thread: (receipt) =>
        Effect.sync(() => {
          deliveries.push(receipt);
          return true;
        }),
      run: (receipt) =>
        Effect.sync(() => {
          deliveries.push(receipt);
          return deliveryResult.run;
        }),
    },
  });
  return { sql, mail, deliveries, deliveryResult };
});

const withBotDb = <A, E, R>(test: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "botmail-" });
    return yield* test.pipe(
      Effect.provide(BotDatabase.layer.pipe(Layer.provide(ServerConfig.layerTest(home, home)))),
    );
  }).pipe(Effect.provide(NodeServices.layer));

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
          SELECT from_bot_id, to_bot_id FROM bot_mail WHERE id = ${result.mailId}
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

it.effect("a repeated dispatchKey returns the original mail without a round or a run", () =>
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

      const [senders] = yield* sql<{ used_rounds: number }>`
        SELECT used_rounds FROM bot_mail_senders WHERE bot_id = ${sender}
      `.pipe(Effect.orDie);
      expect(senders?.used_rounds).toBe(1);
      const mailCount = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM bot_mail WHERE from_bot_id = ${sender}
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
      expect(third.mailId).not.toBe(first.mailId);
      const after = yield* readMailSender(sql, sender, true);
      expect(after.usedRounds).toBe(2);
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

        // Racing two mails at the same target: exactly one wins the run, the loser is busy
        // and consumes no round.
        const outcomes = yield* Effect.all(
          [
            Effect.result(mail.send(caller, { toBotId: botId("alpha"), text: "race a" })),
            Effect.result(mail.send(caller, { toBotId: botId("alpha"), text: "race b" })),
          ],
          { concurrency: 2 },
        );
        const succeeded = outcomes.filter((outcome) => outcome._tag === "Success");
        const failed = outcomes.filter((outcome) => outcome._tag === "Failure");
        expect(succeeded).toHaveLength(1);
        expect(failed).toHaveLength(1);
        expect(failed[0]).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "BotBusyError" },
        });
        const senderRows = yield* sql<{ used_rounds: number }>`
          SELECT used_rounds FROM bot_mail_senders WHERE bot_id = ${sender}
        `.pipe(Effect.orDie);
        expect(senderRows[0]?.used_rounds).toBe(3);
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

      // The sender is busy: the delivery adapter cannot deliver and reports false.
      deliveryResult.run = false;
      yield* mail.onRunEnded(sent.runId);
      const [pendingRow] = yield* sql<{ state: string }>`
          SELECT state FROM bot_mail WHERE id = ${sent.mailId}
        `.pipe(Effect.orDie);
      expect(pendingRow?.state).toBe("pending");
      expect(deliveries).toHaveLength(1);

      // Once the sender is free the reconcile retries and delivers exactly once.
      deliveryResult.run = true;
      yield* mail.reconcile(sender);
      const [deliveredRow] = yield* sql<{ state: string }>`
          SELECT state FROM bot_mail WHERE id = ${sent.mailId}
        `.pipe(Effect.orDie);
      expect(deliveredRow?.state).toBe("delivered");
      expect(deliveries).toHaveLength(2);
      yield* mail.reconcile(sender);
      expect(deliveries).toHaveLength(2);
    }),
  ),
);

it.effect("concurrent sends never exceed the round budget", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail } = yield* setup;
      const sender = botId("sender");
      yield* insertBot(sql, sender, { conversationThreadId: threadId("sender-chat") });
      yield* insertBot(sql, botId("alpha"));
      yield* insertBot(sql, botId("beta"));
      const caller = threadId("sender-chat");
      yield* applyMailSenderAction(sql, sender, { action: "setMaxRounds", maxRounds: 1 });

      const outcomes = yield* Effect.all(
        [
          Effect.result(mail.send(caller, { toBotId: botId("alpha"), text: "to alpha" })),
          Effect.result(mail.send(caller, { toBotId: botId("beta"), text: "to beta" })),
        ],
        { concurrency: 2 },
      );
      const succeeded = outcomes.filter((outcome) => outcome._tag === "Success");
      const failed = outcomes.filter((outcome) => outcome._tag === "Failure");
      expect(succeeded).toHaveLength(1);
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "BotValidationError",
          message: expect.stringContaining("round budget"),
        },
      });
      const [senderRow] = yield* sql<{ used_rounds: number }>`
        SELECT used_rounds FROM bot_mail_senders WHERE bot_id = ${sender}
      `.pipe(Effect.orDie);
      expect(senderRow?.used_rounds).toBe(1);
    }),
  ),
);

it.effect("the round budget gates sends until raised", () =>
  withBotDb(
    Effect.gen(function* () {
      const { sql, mail } = yield* setup;
      const sender = botId("sender");
      const target = botId("target");
      yield* insertBot(sql, sender, { conversationThreadId: threadId("sender-chat") });
      yield* insertBot(sql, target);
      const caller = threadId("sender-chat");

      yield* applyMailSenderAction(sql, sender, { action: "setMaxRounds", maxRounds: 1 });
      const first = yield* mail.send(caller, { toBotId: target, text: "one" });
      yield* endRun(sql, first.runId, "succeeded", { summary: "done" });
      const exhausted = yield* Effect.flip(mail.send(caller, { toBotId: target, text: "two" }));
      expect(exhausted._tag).toBe("BotValidationError");
      expect(exhausted.message).toContain("budget");

      yield* applyMailSenderAction(sql, sender, { action: "setMaxRounds", maxRounds: 2 });
      const second = yield* mail.send(caller, { toBotId: target, text: "two" });
      expect(second.deduped).toBe(false);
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

      const pending = yield* mail.status(caller, sent.mailId);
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
        mailId: sent.mailId,
        fromBotId: sender,
        toBotId: target,
        runId: sent.runId,
        replyTo: { kind: "thread", threadId: caller },
        status: "succeeded",
        summary: "finished the work",
      });
      const delivered = yield* mail.status(caller, sent.mailId);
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
      expect(reset.usedRounds).toBe(0);
      expect(reset.tripped).toBe(false);
      const [row] = yield* sql<{
        generation: number;
        state: string;
        receipt_status: string | null;
      }>`
        SELECT generation, state, receipt_status FROM bot_mail WHERE id = ${sent.mailId}
      `.pipe(Effect.orDie);
      expect(row).toMatchObject({ generation: 0, state: "closed", receipt_status: null });
      const [senderRow] = yield* sql<{ generation: number }>`
        SELECT generation FROM bot_mail_senders WHERE bot_id = ${sender}
      `.pipe(Effect.orDie);
      expect(senderRow?.generation).toBe(1);

      // The run end arriving after the reset is a late receipt: no wake, no delivery,
      // and the closed mail gains no receipt.
      yield* mail.onRunEnded(sent.runId);
      expect(deliveries).toHaveLength(0);
      const [after] = yield* sql<{ state: string; receipt_status: string | null }>`
        SELECT state, receipt_status FROM bot_mail WHERE id = ${sent.mailId}
      `.pipe(Effect.orDie);
      expect(after).toMatchObject({ state: "closed", receipt_status: null });

      // The next send belongs to the new generation.
      const next = yield* mail.send(caller, { toBotId: target, text: "fresh" });
      const [fresh] = yield* sql<{ generation: number }>`
        SELECT generation FROM bot_mail WHERE id = ${next.mailId}
      `.pipe(Effect.orDie);
      expect(fresh?.generation).toBe(1);
    }),
  ),
);

const seedLegacyRelay = (file: string) => {
  const db = new NodeSqlite.DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE bots (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE bot_group_relay (
        group_id TEXT PRIMARY KEY,
        coordinator TEXT,
        max_rounds INTEGER NOT NULL DEFAULT 0,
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

it.effect("startup migration merges relay budgets conservatively and is idempotent", () =>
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
        max_rounds: number;
        used_rounds: number;
        paused: number;
        tripped: number;
        generation: number;
      }>`SELECT * FROM bot_mail_senders ORDER BY bot_id`.pipe(Effect.orDie);
    });

    // Providing the layer builds and closes the database within the effect, so each use
    // reopens the file and reruns the startup migration.
    const migrated = yield* readSenders.pipe(withDb);
    // MAX merging across groups: widest budget and usage, OR of the flags, and one past
    // the highest relay generation so late relay receipts stay isolated.
    expect(migrated).toEqual([
      {
        bot_id: "bot-chief",
        max_rounds: 10,
        used_rounds: 7,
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

it.effect("startup migration auto-mounts bot-mail once for legacy managing bots", () =>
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
      yield* sql`DROP TABLE bot_mail_mount_backfill`.pipe(Effect.orDie);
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
            BOT_MAIL_MOUNT_ID
          ],
        ).toBe(true);
        expect(mounted.projectSettingsOverrides["home:bot-peer" as ProjectId]).toBeUndefined();
        yield* Effect.gen(function* () {
          const sql = yield* BotDatabase.BotDatabase;
          const rows = yield* sql<{ bot_id: string; applied: number }>`
            SELECT bot_id, applied FROM bot_mail_mount_backfill
          `.pipe(Effect.orDie);
          expect(rows).toEqual([{ bot_id: "bot-chief", applied: 1 }]);
        }).pipe(withDb);

        // The user unmounts after the backfill; reopening must never re-mount.
        yield* settings.updateSettings({
          projectSettingsOverrides: {
            ["home:bot-chief" as ProjectId]: { plugins: { [BOT_MAIL_MOUNT_ID]: false } },
          },
        });
        yield* Effect.gen(function* () {
          const sql = yield* BotDatabase.BotDatabase;
          yield* applyLegacyMailMounts(sql, settings);
        }).pipe(withDb);
        const afterUnmount = yield* settings.getSettings;
        expect(
          afterUnmount.projectSettingsOverrides["home:bot-chief" as ProjectId]?.plugins?.[
            BOT_MAIL_MOUNT_ID
          ],
        ).toBe(false);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
