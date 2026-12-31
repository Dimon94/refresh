import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  BotId,
  botConversationThreadId,
  botHomeProjectId,
  botPromiseRecoveryMessageId,
} from "@t3tools/contracts/bots";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../../testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as AuxiliaryModel from "../../textGeneration/AuxiliaryModel.ts";
import * as BotPromiseRecovery from "./BotPromiseRecovery.ts";

const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const bot = BotId.make("promise-recovery");
const threadId = botConversationThreadId(bot, 1);
const promise = "好的，我现在就查一下发布状态。";

const createConversation = Effect.fnUntraced(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  yield* engine.dispatch({
    type: "thread.create",
    threadId,
    projectId: botHomeProjectId(bot),
    commandId: CommandId.make("promise-thread-create"),
    title: "Release bot",
    branch: null,
    worktreePath: null,
    modelSelection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    creationSource: "server",
    createdBy: "user",
  });
});

const send = Effect.fnUntraced(function* (
  id: string,
  text: string,
  creationSource: "web" | "server" = "web",
) {
  const engine = yield* Orchestrator.OrchestratorV2;
  yield* engine.dispatch({
    type: "message.dispatch",
    threadId,
    commandId: CommandId.make(id),
    messageId: MessageId.make(id),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    creationSource,
    createdBy: creationSource === "web" ? "user" : "agent",
  });
});

const completions = Effect.fnUntraced(function* (count: number) {
  const engine = yield* Orchestrator.OrchestratorV2;
  return yield* engine.streamDomainEventsFrom(0).pipe(
    Stream.filter(
      (event) =>
        event.threadId === threadId &&
        event.type === "run.updated" &&
        event.payload.status === "completed" &&
        event.payload.checkpointId === null,
    ),
    Stream.take(count),
    Stream.runCollect,
    Effect.forkScoped({ startImmediately: true }),
  );
});

const makeRuntime = (
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  options: { readonly response?: string; readonly searched?: boolean } = {},
) => {
  const adapter = makeCapturingCodexAdapter(captured, {
    response: options.response ?? promise,
    modelSelection,
  });
  return ProviderReplayHarness.layerWithRegistry(
    { name: "bot-promise-recovery" },
    ProviderAdapterRegistry.layerSingle({
      ...adapter,
      openSession: (input) =>
        adapter.openSession(input).pipe(
          Effect.map((session) => ({
            ...session,
            events:
              options.searched === true
                ? session.events.pipe(
                    Stream.flatMap((event) =>
                      event.type === "turn_item.updated" &&
                      event.turnItem.type === "assistant_message"
                        ? Stream.fromIterable([
                            {
                              ...event,
                              turnItem: {
                                ...event.turnItem,
                                type: "dynamic_tool" as const,
                                id: TurnItemId.make(`${event.turnItem.id}:search`),
                                ordinal: event.turnItem.ordinal - 1,
                                toolName: "search",
                                input: {},
                                output: "Found the release",
                              },
                            },
                            event,
                          ])
                        : Stream.succeed(event),
                    ),
                  )
                : session.events,
          })),
        ),
    }),
  );
};

const layerVerdict = (verdict: Effect.Effect<boolean | undefined>) =>
  Layer.succeed(AuxiliaryModel.AuxiliaryModel, {
    generate: ({ outputSchema }) =>
      verdict.pipe(
        Effect.flatMap((confirmed) =>
          Schema.decodeEffect(Schema.fromJsonString(outputSchema))(
            confirmed === undefined
              ? "{}"
              : confirmed
                ? '{"confirmed":true}'
                : '{"confirmed":false}',
          ),
        ),
        Effect.orElseSucceed(() => undefined),
      ),
  });

it.effect("recovers a missed promise from a real provider terminal event only once", () =>
  Effect.gen(function* () {
    const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const calls = yield* Ref.make(0);
    const runtime = makeRuntime(captured);
    const auxiliary = layerVerdict(Ref.update(calls, (count) => count + 1).pipe(Effect.as(true)));

    yield* Effect.gen(function* () {
      const engine = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* BotPromiseRecovery.BotPromiseRecovery;
      yield* recovery.start();
      const completed = yield* completions(2);
      yield* createConversation();
      yield* send("release-status", "查一下发布状态。");

      const finished = yield* Fiber.join(completed);
      for (const event of finished) yield* recovery.handle(event);
      const turns = yield* Ref.get(captured);
      assert.lengthOf(turns, 2);
      assert.include(turns[1]!.text, "Continue the preceding turn");
      assert.strictEqual(yield* Ref.get(calls), 1);

      const projection = yield* engine.getThreadProjection(threadId);
      const messageId = botPromiseRecoveryMessageId(projection.runs[0]!.id);
      assert.isTrue(projection.messages.some((message) => message.id === messageId));
      assert.isFalse(
        projection.visibleTurnItems.some(
          ({ item }) => item.type === "user_message" && item.messageId === messageId,
        ),
      );
    }).pipe(
      Effect.provide(
        BotPromiseRecovery.layer.pipe(Layer.provideMerge(Layer.merge(runtime, auxiliary))),
      ),
    );
  }),
);

it.effect.each([
  { label: "an ordinary answer", response: "发布已完成。", calls: 0 },
  { label: "a question", response: "我马上查一下，确认是正式环境吗？", calls: 0 },
  { label: "a future plan", response: "我马上查一下发布状态，下次发版前再处理。", calls: 0 },
  { label: "an executed tool", response: promise, searched: true, calls: 0 },
  { label: "an automation message", response: promise, source: "server" as const, calls: 0 },
  { label: "an unavailable classifier", response: promise, calls: 1 },
])("leaves $label alone", (test) =>
  Effect.gen(function* () {
    const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const calls = yield* Ref.make(0);
    const runtime = makeRuntime(captured, test);
    const auxiliary = layerVerdict(
      Ref.update(calls, (count) => count + 1).pipe(Effect.as(undefined)),
    );
    yield* Effect.gen(function* () {
      const engine = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* BotPromiseRecovery.BotPromiseRecovery;
      const completed = yield* completions(1);
      yield* createConversation();
      yield* send("release-status", "查一下发布状态。", test.source);
      const [event] = yield* Fiber.join(completed);
      yield* recovery.handle(event!);
      yield* recovery.handle(event!);
      assert.strictEqual(yield* Ref.get(calls), test.calls);
      assert.lengthOf((yield* engine.getThreadProjection(threadId)).runs, 1);
    }).pipe(
      Effect.provide(
        BotPromiseRecovery.layer.pipe(Layer.provideMerge(Layer.merge(runtime, auxiliary))),
      ),
    );
  }),
);

it.effect("gives a user's new message precedence over an in-flight verdict", () =>
  Effect.gen(function* () {
    const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const started = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<boolean>();
    const runtime = makeRuntime(captured);
    const auxiliary = layerVerdict(
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(resume))),
    );
    yield* Effect.gen(function* () {
      const engine = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* BotPromiseRecovery.BotPromiseRecovery;
      const completed = yield* completions(1);
      yield* createConversation();
      yield* send("release-status", "查一下发布状态。");
      const [event] = yield* Fiber.join(completed);
      const checking = yield* recovery.handle(event!).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      yield* send("new-request", "先停一下。");
      yield* Deferred.succeed(resume, true);
      yield* Fiber.join(checking);
      const { runs } = yield* engine.getThreadProjection(threadId);
      assert.deepEqual(
        runs.map((run) => run.userMessageId),
        ["release-status", "new-request"],
      );
    }).pipe(
      Effect.provide(
        BotPromiseRecovery.layer.pipe(Layer.provideMerge(Layer.merge(runtime, auxiliary))),
      ),
    );
  }),
);
