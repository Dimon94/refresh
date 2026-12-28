import { BotId, BotRunId, botConversationThreadId, type TaskReport } from "@t3tools/contracts/bots";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { BotDatabase } from "../BotDatabase.ts";
import { BuiltInDesk, TopicBus, builtInDeskLayer, topicBusLayer } from "../contract/services.ts";
import type { DelegatedTaskReceipt } from "../mail/BotMail.ts";
import { recordHumanNeedsInputInboxCard } from "./inboxCardIntake.ts";
import { resolveInboxDecisionWake } from "./inboxDecisionWake.ts";

const humanThreadId = botConversationThreadId(BotId.make("requester-bot"), 1);
const executorThreadId = ThreadId.make("executor-run-thread");
const executorBotId = BotId.make("executor-bot");
const requesterBotId = BotId.make("requester-bot");
const executorRunId = BotRunId.make("executor-run-1");

const withDesk = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "dd1014-inbox-card-test-" });
    const services = Layer.mergeAll(builtInDeskLayer, topicBusLayer).pipe(
      Layer.provide(
        Layer.succeed(ThreadManagementService, {
          getThreadTitles: (ids: ReadonlyArray<ThreadId>) =>
            Effect.succeed(Object.fromEntries(ids.map((id) => [id, `Title ${id}`]))),
        } as unknown as ThreadManagementService["Service"]),
      ),
      Layer.provideMerge(ServerConfig.layerTest(dir, dir)),
    );
    return yield* body.pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const makeNeedsInputReceipt = (
  replyTo: DelegatedTaskReceipt["replyTo"],
  taskId = "task-needs-input-1",
): DelegatedTaskReceipt => {
  const report: TaskReport = {
    taskId,
    rootTaskId: taskId,
    parentTaskId: null,
    requesterBotId,
    executorBotId,
    executorThreadId,
    executorRunId,
    status: "needs_input",
    summary: "Migration 0042 locks orders table for 4 minutes.",
    artifacts: [{ url: "https://example.test/migration", title: "Migration dry-run" }],
    questions: ["Move migration to 23:00 low-traffic window?"],
    synthesized: false,
  };
  return {
    mailId: taskId,
    fromBotId: requesterBotId,
    toBotId: executorBotId,
    runId: executorRunId,
    replyTo,
    status: "succeeded",
    summary: report.summary,
    report,
    executorName: "Release Bot",
  };
};

it.effect(
  "R1/R13 creates exactly one anchored Inbox Item for human-requester needs_input and none for Bot-requester needs_input",
  () =>
    withDesk(
      Effect.gen(function* () {
        const bus = yield* TopicBus;
        const desk = yield* BuiltInDesk;

        // Bot Requester (replyTo.kind === "run") must NOT create an Inbox Item.
        const botRequesterReceipt = makeNeedsInputReceipt(
          { kind: "run", runId: BotRunId.make("requester-run-1") },
          "task-bot-requester",
        );
        expect(
          yield* recordHumanNeedsInputInboxCard(bus, botRequesterReceipt, "Release Bot"),
        ).toBeNull();
        expect(yield* desk.listInbox("pending", { limit: 10 })).toEqual([]);

        // Human Requester (replyTo.kind === "thread") creates exactly one card even on retry.
        const humanReceipt = makeNeedsInputReceipt(
          { kind: "thread", threadId: humanThreadId },
          "task-human-requester",
        );
        const first = yield* recordHumanNeedsInputInboxCard(bus, humanReceipt, "Release Bot");
        const retry = yield* recordHumanNeedsInputInboxCard(bus, humanReceipt, "Release Bot");
        expect(first).not.toBeNull();
        expect(retry?.duplicate).toBe(true);
        expect(retry?.message.id).toBe(first?.message.id);

        const threadCards = yield* desk.listInboxForThread(humanThreadId);
        expect(threadCards).toHaveLength(1);
        expect(threadCards[0]?.message.id).toBe(first?.message.id);
        expect(yield* desk.listInboxForThread(executorThreadId)).toEqual([]);
        expect(yield* desk.sourceOf(first!.message.id)).toEqual({
          kind: "thread",
          threadId: humanThreadId,
        });

        for (const [index, character] of ["长", "\u0001", "\ud800"].entries()) {
          const longReceipt = makeNeedsInputReceipt(
            { kind: "thread", threadId: humanThreadId },
            `task-long-report-${index}`,
          );
          const longText = character.repeat(20_000);
          const long = yield* recordHumanNeedsInputInboxCard(
            bus,
            {
              ...longReceipt,
              report: {
                ...longReceipt.report!,
                summary: longText,
                questions: Array.from({ length: 30 }, () => longText),
              },
            },
            "Release Bot",
          );
          expect(long?.duplicate).toBe(false);
        }

        // A Bot cannot place a card in another conversation or name the Bot a decision wakes.
        const forged = yield* bus
          .emit(
            { kind: "bot_run", botId: executorBotId, botRunId: executorRunId },
            {
              topic: "refresh.inbox",
              payload: {
                title: "Forged",
                detail: "d",
                basis: "b",
                proposedAction: "p",
                anchorThreadId: humanThreadId,
              },
            },
          )
          .pipe(Effect.flip);
        expect(forged._tag).toBe("PayloadInvalidError");
      }),
    ),
);

it.effect("R2/R6 streams thread inbox updates on decision and enforces first-decision-wins", () =>
  withDesk(
    Effect.gen(function* () {
      const bus = yield* TopicBus;
      const desk = yield* BuiltInDesk;
      const sql = yield* BotDatabase;

      yield* sql`
          INSERT INTO bots (id, name, avatar_json, home_project_id, conversation_thread_id,
            model_selection_json, credential_refs_json, allowed_topics_json, source_json, status, created_by_json)
          VALUES (${executorBotId}, 'Release Bot', '{}', ${ProjectId.make("p-exec")}, ${humanThreadId},
            '{}', '[]', '["refresh.inbox"]', '{"kind":"manual"}', 'enabled', '{"kind":"user"}')
        `;
      yield* sql`
          INSERT INTO bot_runs (id, bot_id, trigger_json, thread_id, started_at, status)
          VALUES (${executorRunId}, ${executorBotId}, '{"kind":"manual","by":"user"}', ${executorThreadId},
            '2026-12-25T00:00:00.000Z', 'running')
        `;

      // Explicit Bot escalation from a bot_run anchors to the Bot's human conversation thread,
      // never to the intermediate non-human executor run thread.
      const escalation = yield* bus.emit(
        { kind: "bot_run", botId: executorBotId, botRunId: executorRunId },
        {
          topic: "refresh.inbox",
          dedupeKey: "cert-expiry",
          payload: {
            title: "Renew staging TLS cert?",
            detail: "Expires in 3 days.",
            basis: "ACME DNS record missing.",
            proposedAction: "Renew now",
            tried: "Restored DNS record",
            diagnostic: "NXDOMAIN",
          },
        },
      );
      expect(yield* desk.listInboxForThread(humanThreadId)).toMatchObject([
        { proposerName: "Release Bot" },
      ]);
      expect(yield* desk.listInbox("pending", { limit: 10 })).toMatchObject([
        { proposerName: "Release Bot" },
      ]);
      expect(yield* desk.listInboxForThread(executorThreadId)).toEqual([]);
      expect(yield* desk.sourceOf(escalation.message.id)).toEqual({
        kind: "thread",
        threadId: humanThreadId,
      });

      const snapshots = yield* Queue.unbounded<number>();
      const fiber = yield* desk.subscribeThreadInbox(humanThreadId).pipe(
        Stream.take(2),
        Stream.runForEach((items) =>
          Queue.offer(snapshots, items.filter((item) => item.decision === null).length),
        ),
        Effect.forkChild({ startImmediately: true }),
      );
      expect(yield* Queue.take(snapshots)).toBe(1);

      const decided = yield* desk.decide(escalation.message.id, {
        kind: "rejected",
        reason: "Wait until tonight",
        reasonCode: "wrong_timing",
      });
      expect(decided.decision).toMatchObject({
        kind: "rejected",
        reason: "Wait until tonight",
        reasonCode: "wrong_timing",
      });
      expect(yield* Queue.take(snapshots)).toBe(0);
      yield* Fiber.join(fiber);

      // Second concurrent/late decision fails with AlreadyDecidedError and never overwrites.
      expect(
        yield* Effect.flip(desk.decide(escalation.message.id, { kind: "adopted" })),
      ).toMatchObject({
        _tag: "AlreadyDecidedError",
        messageId: escalation.message.id,
      });
      const finalCards = yield* desk.listInboxForThread(humanThreadId);
      expect(finalCards[0]?.decision?.kind).toBe("rejected");
    }),
  ),
);

it.effect(
  "R8/R9 resolves wake targets for adopt/reject with original executor context and never wakes on dismiss",
  () =>
    withDesk(
      Effect.gen(function* () {
        const bus = yield* TopicBus;
        const desk = yield* BuiltInDesk;
        const sql = yield* BotDatabase;

        const adoptedReceipt = makeNeedsInputReceipt(
          { kind: "thread", threadId: humanThreadId },
          "task-adopt-wake",
        );
        const rejectedReceipt = makeNeedsInputReceipt(
          { kind: "thread", threadId: humanThreadId },
          "task-reject-wake",
        );
        const dismissedReceipt = makeNeedsInputReceipt(
          { kind: "thread", threadId: humanThreadId },
          "task-dismiss-no-wake",
        );

        const adoptedCard = yield* recordHumanNeedsInputInboxCard(
          bus,
          adoptedReceipt,
          "Release Bot",
        );
        const rejectedCard = yield* recordHumanNeedsInputInboxCard(
          bus,
          rejectedReceipt,
          "Release Bot",
        );
        const dismissedCard = yield* recordHumanNeedsInputInboxCard(
          bus,
          dismissedReceipt,
          "Release Bot",
        );

        yield* desk.decide(adoptedCard!.message.id, { kind: "adopted" });
        yield* desk.decide(rejectedCard!.message.id, {
          kind: "rejected",
          reason: "Use 20:00 instead of 23:00",
          reasonCode: "wrong_timing",
        });
        yield* desk.decide(dismissedCard!.message.id, { kind: "dismissed" });

        const notices = yield* bus.read("refresh.inbox.decided", { limit: 10 });
        expect(notices).toHaveLength(3);

        const adoptWake = yield* resolveInboxDecisionWake(sql, notices[0]!);
        expect(adoptWake?.botId).toBe(executorBotId);
        expect(adoptWake?.dedupeKey).toBe(`inbox-decision:${adoptedCard!.message.id}`);
        expect(adoptWake?.input).toContain("ADOPTED");
        expect(adoptWake?.input).toContain("task-adopt-wake");
        expect(adoptWake?.input).toContain(executorRunId);
        expect(adoptWake?.input).toContain(executorThreadId);
        expect(adoptWake?.input).toContain("Move migration to 23:00 low-traffic window?");

        const rejectWake = yield* resolveInboxDecisionWake(sql, notices[1]!);
        expect(rejectWake?.botId).toBe(executorBotId);
        expect(rejectWake?.dedupeKey).toBe(`inbox-decision:${rejectedCard!.message.id}`);
        expect(rejectWake?.input).toContain("REJECTED");
        expect(rejectWake?.input).toContain("Use 20:00 instead of 23:00");
        expect(rejectWake?.input).toContain("task-reject-wake");

        const dismissWake = yield* resolveInboxDecisionWake(sql, notices[2]!);
        expect(dismissWake).toBeNull();
      }),
    ),
);
