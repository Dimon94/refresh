import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BotId, BotUserTodoId, botConversationThreadId } from "@t3tools/contracts/bots";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as BotUserTodosService from "../bots/todos/BotUserTodosService.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as LaunchNotices from "./LaunchNotices.ts";
import { LAUNCH_NOTICE_MESSAGE_PREFIX } from "./launchNoticeMessage.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";

const callerId = ThreadId.make("thread:caller");
const threadId = ThreadId.make("thread:launched");
const runId = RunId.make("run:launched");

it.effect(
  "a restart delivers a linked launch's notice after failed reads and an unreachable environment",
  () =>
    Effect.gen(function* () {
      // Its own database: the base layer's service would follow, and drop, a notice it finds.
      const database = yield* Layer.build(
        SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer), Layer.fresh),
      );
      const noticesSql = Context.get(database, SqlClient.SqlClient);
      const threadsSql = yield* SqlClient.SqlClient;
      const pendingReadFailed = yield* Deferred.make<void>();
      const dispatchFailed = yield* Deferred.make<void>();
      /** The service as one server run has it, with what the linked machine answers to a wait. */
      const server = (
        answer: Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>,
      ) =>
        LaunchNotices.layer.pipe(
          Layer.provide(
            Layer.effect(
              PeerForwarding.PeerForwarding,
              Effect.map(PeerForwarding.PeerForwarding, (real) =>
                PeerForwarding.PeerForwarding.of({ ...real, waitForThread: () => answer }),
              ),
            ),
          ),
          // Each hidden table comes back after the first failure it causes.
          Layer.provide(
            Layer.effect(
              ThreadManagement.ThreadManagementService,
              Effect.map(ThreadManagement.ThreadManagementService, (real) =>
                ThreadManagement.ThreadManagementService.of({
                  ...real,
                  dispatch: (command) =>
                    real.dispatch(command).pipe(
                      Effect.tapError(() =>
                        threadsSql`
                          ALTER TABLE hidden_transfers
                          RENAME TO orchestration_v2_projection_context_transfers
                        `.pipe(
                          Effect.andThen(Deferred.succeed(dispatchFailed, undefined)),
                          Effect.orDie,
                        ),
                      ),
                    ),
                }),
              ),
            ),
          ),
          Layer.provide(
            Layer.succeed(
              SqlClient.SqlClient,
              new Proxy(noticesSql, {
                apply: (target, thisArg, args) =>
                  Reflect.apply(target, thisArg, args).pipe(
                    Effect.tapError(() =>
                      noticesSql`ALTER TABLE hidden_notices RENAME TO launch_notices`.pipe(
                        Effect.andThen(Deferred.succeed(pendingReadFailed, undefined)),
                      ),
                    ),
                  ),
              }),
            ),
          ),
          Layer.fresh,
        );
      const eventSink = yield* EventSink.EventSinkV2;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:caller"),
            type: "thread.created",
            threadId: callerId,
            occurredAt: DateTime.makeUnsafe(0),
            payload: idleThreadProjection(liveThreadShell(callerId)).thread,
          },
        ],
      });

      const waiting = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        yield* (yield* LaunchNotices.LaunchNotices).watch({
          callerId,
          environmentId: EnvironmentId.make("env-linked"),
          threadId,
          projectId: ProjectId.make("project:linked"),
          runId,
          link: null,
        });
        yield* Deferred.await(waiting);
      }).pipe(
        Effect.provide(
          server(Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))),
        ),
      );

      yield* noticesSql`ALTER TABLE launch_notices RENAME TO hidden_notices`;
      yield* threadsSql`
        ALTER TABLE orchestration_v2_projection_context_transfers RENAME TO hidden_transfers
      `;
      const refused = yield* Deferred.make<void>();
      let recoveryWaitCalls = 0;
      yield* Effect.gen(function* () {
        for (const failed of [pendingReadFailed, refused, dispatchFailed]) {
          yield* Deferred.await(failed);
          yield* TestClock.adjust("2 seconds");
        }
        yield* eventSink.stream({ afterSequence: 0 }).pipe(
          Stream.filter(({ event }) => event.type === "run.created" && event.threadId === callerId),
          Stream.runHead,
        );
        const { messages } =
          yield* (yield* ThreadManagement.ThreadManagementService).getThreadRecords(callerId, [
            "messages",
          ]);
        expect(recoveryWaitCalls).toBe(2);
        expect(messages.map(({ text }) => text)).toEqual([
          expect.stringContaining("ended: completed"),
        ]);
        yield* TestClock.adjust(0);
        expect(yield* noticesSql`SELECT notice_key FROM launch_notices`).toEqual([]);
      }).pipe(
        Effect.provide(
          server(
            Effect.gen(function* () {
              recoveryWaitCalls++;
              if (yield* Deferred.succeed(refused, undefined))
                return yield* new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "The linked environment did not answer.",
                });
              return { threadId, runId, status: "completed", timedOut: false } as const;
            }),
          ),
        ),
      );
    }).pipe(
      Effect.provide(
        McpToolkitSupport.makeMcpTestBaseLayer({
          name: "launch-notices",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(
            McpToolkitSupport.makeScriptedProviderAdapter({
              instanceId: ProviderInstanceId.make("codex"),
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5",
              cwd: process.cwd(),
              capabilities: CodexProviderCapabilities,
              turns: [],
            }),
          ),
        }),
      ),
    ),
);

it.effect(
  "coalesces local same-caller launch notices within the short window, syncs each outcome independently, and suggests bounded t3_thread_read",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const botId = BotId.make("bot-launch-batch");
      const botCaller = botConversationThreadId(botId, 1);
      const threadA = ThreadId.make("thread:local-a");
      const threadB = ThreadId.make("thread:local-b");
      const threadC = ThreadId.make("thread:local-c");
      const threadD = ThreadId.make("thread:local-d");
      const runA = RunId.make("run:local-a");
      const runB = RunId.make("run:local-b");
      const runC = RunId.make("run:local-c");
      const runD = RunId.make("run:local-d");
      const projectId = ProjectId.make("project:local");

      type FinishSignal = { readonly status: "completed" | "failed" };
      const finishSignals = new Map<ThreadId, Deferred.Deferred<FinishSignal>>([
        [threadA, yield* Deferred.make<FinishSignal>()],
        [threadB, yield* Deferred.make<FinishSignal>()],
        [threadC, yield* Deferred.make<FinishSignal>()],
        [threadD, yield* Deferred.make<FinishSignal>()],
      ]);
      const dispatched: Array<{
        readonly commandId: string;
        readonly messageId: string;
        readonly text: string;
        readonly notification?: {
          readonly threads: ReadonlyArray<{ readonly threadId: ThreadId }> | undefined;
          readonly outcome: string;
        };
      }> = [];
      let dispatchNotify = yield* Deferred.make<void>();
      const syncedTodos: Array<{
        readonly linkedTaskId: string;
        readonly outcome: string;
        readonly sourceRunId: string;
      }> = [];

      const serviceLayer = LaunchNotices.layer.pipe(
        Layer.provide(
          Layer.succeed(
            BotUserTodosService.BotUserTodosService,
            BotUserTodosService.BotUserTodosService.of({
              syncLinkedTaskOutcome: (input: {
                readonly linkedTaskId: string;
                readonly outcome: string;
                readonly sourceRunId: string;
              }) =>
                Effect.sync(() => {
                  syncedTodos.push({
                    linkedTaskId: input.linkedTaskId,
                    outcome: input.outcome,
                    sourceRunId: input.sourceRunId,
                  });
                  return {
                    id: BotUserTodoId.make(`todo:${input.linkedTaskId}`),
                  } as never;
                }),
            } as unknown as BotUserTodosService.BotUserTodosService["Service"]),
          ),
        ),
        Layer.provide(
          Layer.effect(
            ThreadManagement.ThreadManagementService,
            Effect.map(ThreadManagement.ThreadManagementService, (real) =>
              ThreadManagement.ThreadManagementService.of({
                ...real,
                getThreadShell: (id) =>
                  Effect.succeed(id === botCaller ? liveThreadShell(botCaller) : null),
                waitForThread: (input) =>
                  Deferred.await(finishSignals.get(input.threadId)!).pipe(
                    Effect.map(({ status }) => ({
                      threadId: input.threadId,
                      run: {
                        id: input.runId,
                        status,
                        restartCancelledBackgroundWork: undefined,
                      } as never,
                      resultRun: {
                        id: input.runId,
                        status,
                        restartCancelledBackgroundWork: undefined,
                      } as never,
                      timedOut: false,
                    })),
                  ),
                dispatch: (command) => {
                  if (command.type === "message.dispatch") {
                    dispatched.push({
                      commandId: command.commandId,
                      messageId: command.messageId,
                      text: command.text,
                      ...(command.notification === undefined
                        ? {}
                        : {
                            notification: {
                              threads: command.notification.threads,
                              outcome: command.notification.outcome,
                            },
                          }),
                    });
                    return Deferred.succeed(dispatchNotify, undefined).pipe(
                      Effect.as({ sequence: dispatched.length, storedEvents: [] } as never),
                    );
                  }
                  return real.dispatch(command);
                },
              }),
            ),
          ),
        ),
        Layer.fresh,
      );

      yield* Effect.gen(function* () {
        const notices = yield* LaunchNotices.LaunchNotices;
        yield* notices.watch({
          callerId: botCaller,
          environmentId: null,
          threadId: threadA,
          projectId,
          runId: runA,
          link: "[Task A](t3-thread://v2/env/a)",
        });
        yield* notices.watch({
          callerId: botCaller,
          environmentId: null,
          threadId: threadB,
          projectId,
          runId: runB,
          link: "[Task B](t3-thread://v2/env/b)",
        });

        // A ends first; B ends 500ms later within the short window -> one merged dispatch.
        yield* Deferred.succeed(finishSignals.get(threadA)!, { status: "completed" as const });
        yield* TestClock.adjust("500 millis");
        expect(dispatched).toHaveLength(0);

        yield* Deferred.succeed(finishSignals.get(threadB)!, { status: "failed" as const });
        yield* Deferred.await(dispatchNotify);

        expect(dispatched).toHaveLength(1);
        expect(dispatched[0]!.commandId).toMatch(/^server:launch-notice-batch:/);
        expect(dispatched[0]!.messageId).toMatch(
          new RegExp(`^${LAUNCH_NOTICE_MESSAGE_PREFIX}batch:`),
        );
        expect(dispatched[0]!.text).toContain("2 threads you launched ended:");
        expect(dispatched[0]!.text).toContain(
          `t3_thread_read({ threadId: "${threadA}", maxCharsPerItem: ${LaunchNotices.LAUNCH_NOTICE_READ_MAX_CHARS} })`,
        );
        expect(dispatched[0]!.text).toContain(
          `t3_thread_read({ threadId: "${threadB}", maxCharsPerItem: ${LaunchNotices.LAUNCH_NOTICE_READ_MAX_CHARS} })`,
        );
        expect(dispatched[0]!.text).toContain("textOffset=nextTextOffset");
        expect(dispatched[0]!.text).toContain(`Linked outcome todo: todo:thread:${threadA}`);
        expect(dispatched[0]!.text).toContain(`Linked outcome todo: todo:thread:${threadB}`);
        expect(dispatched[0]!.notification).toEqual({
          threads: [{ threadId: threadA }, { threadId: threadB }],
          outcome: "failed",
        });
        expect(syncedTodos).toEqual([
          { linkedTaskId: `thread:${threadA}`, outcome: "completed", sourceRunId: runA },
          { linkedTaskId: `thread:${threadB}`, outcome: "failed", sourceRunId: runB },
        ]);

        const remainingAfterBatch = yield* sql<{ notice_key: string }>`
          SELECT notice_key FROM launch_notices
        `;
        expect(remainingAfterBatch).toEqual([]);

        // When a sibling takes longer than the coalescing window, the ready launch flushes alone on expiry.
        dispatchNotify = yield* Deferred.make<void>();
        yield* notices.watch({
          callerId: botCaller,
          environmentId: null,
          threadId: threadC,
          projectId,
          runId: runC,
          link: null,
        });
        yield* notices.watch({
          callerId: botCaller,
          environmentId: null,
          threadId: threadD,
          projectId,
          runId: runD,
          link: null,
        });

        yield* Deferred.succeed(finishSignals.get(threadC)!, { status: "completed" as const });
        yield* TestClock.adjust(`${LaunchNotices.LOCAL_LAUNCH_NOTICE_BATCH_WINDOW_MS} millis`);
        yield* Deferred.await(dispatchNotify);

        expect(dispatched).toHaveLength(2);
        expect(dispatched[1]!.commandId).toBe(`server:launch-notice:here:${threadC}:${runC}`);
        expect(dispatched[1]!.text).toContain(
          `t3_thread_read({ threadId: "${threadC}", maxCharsPerItem: ${LaunchNotices.LAUNCH_NOTICE_READ_MAX_CHARS} })`,
        );

        const remainingWhileDRuns = yield* sql<{ notice_key: string }>`
          SELECT notice_key FROM launch_notices
        `;
        expect(remainingWhileDRuns).toEqual([{ notice_key: `here:${threadD}:${runD}` }]);

        dispatchNotify = yield* Deferred.make<void>();
        yield* Deferred.succeed(finishSignals.get(threadD)!, { status: "completed" as const });
        yield* Deferred.await(dispatchNotify);
        expect(dispatched).toHaveLength(3);
        expect(dispatched[2]!.commandId).toBe(`server:launch-notice:here:${threadD}:${runD}`);
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(
      Effect.provide(
        McpToolkitSupport.makeMcpTestBaseLayer({
          name: "launch-notices-local-batch",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(
            McpToolkitSupport.makeScriptedProviderAdapter({
              instanceId: ProviderInstanceId.make("codex"),
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5",
              cwd: process.cwd(),
              capabilities: CodexProviderCapabilities,
              turns: [],
            }),
          ),
        }),
      ),
    ),
);

const makeLocalRecoveryLayer = (
  noticesSql: SqlClient.SqlClient,
  onDispatch: (command: {
    readonly commandId: string;
    readonly messageId: string;
    readonly text: string;
  }) => Effect.Effect<unknown>,
  waitResults: ReadonlyMap<ThreadId, Deferred.Deferred<{ readonly status: "completed" }>>,
) =>
  LaunchNotices.layer.pipe(
    Layer.provide(
      Layer.effect(
        ThreadManagement.ThreadManagementService,
        Effect.map(ThreadManagement.ThreadManagementService, (real) =>
          ThreadManagement.ThreadManagementService.of({
            ...real,
            getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
            waitForThread: (input) => {
              const signal = waitResults.get(input.threadId);
              return (
                signal === undefined
                  ? Effect.succeed({ status: "completed" as const })
                  : Deferred.await(signal)
              ).pipe(
                Effect.map(({ status }) => ({
                  threadId: input.threadId,
                  run: {
                    id: input.runId,
                    status,
                    restartCancelledBackgroundWork: undefined,
                  } as never,
                  resultRun: {
                    id: input.runId,
                    status,
                    restartCancelledBackgroundWork: undefined,
                  } as never,
                  timedOut: false,
                })),
              );
            },
            dispatch: (command) =>
              command.type === "message.dispatch"
                ? (onDispatch({
                    commandId: command.commandId,
                    messageId: command.messageId,
                    text: command.text,
                  }) as never)
                : real.dispatch(command),
          }),
        ),
      ),
    ),
    Layer.provide(Layer.succeed(SqlClient.SqlClient, noticesSql)),
    Layer.fresh,
  );

const makeRecoveryBaseLayer = (name: string) =>
  McpToolkitSupport.makeMcpTestBaseLayer({
    name,
    adapterRegistry: ProviderAdapterRegistry.layerSingle(
      McpToolkitSupport.makeScriptedProviderAdapter({
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        model: "gpt-5",
        cwd: process.cwd(),
        capabilities: CodexProviderCapabilities,
        turns: [],
      }),
    ),
  });

it.effect("P1-1: delivers already-expired local notices on attempt === 0 after restart", () =>
  Effect.gen(function* () {
    const database = yield* Layer.build(
      SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer), Layer.fresh),
    );
    const noticesSql = Context.get(database, SqlClient.SqlClient);
    const projectId = ProjectId.make("project:recover-expired");
    const expiredCaller = ThreadId.make("thread:caller-expired");
    const expiredThread = ThreadId.make("thread:launched-expired");
    const expiredRun = RunId.make("run:launched-expired");

    yield* noticesSql`
      INSERT INTO launch_notices (
        notice_key, caller_thread_id, environment_id, thread_id, project_id, run_id, link,
        expires_at
      ) VALUES (
        ${`here:${expiredThread}:${expiredRun}`}, ${expiredCaller}, NULL, ${expiredThread},
        ${projectId}, ${expiredRun}, NULL, ${DateTime.formatIso(DateTime.makeUnsafe(1_000))}
      )
    `;
    // Advance TestClock past expires_at without jumping decades across outer background timers.
    yield* TestClock.adjust("2 minutes");

    const expiredDispatched: Array<{ readonly commandId: string; readonly messageId: string }> = [];
    const expiredDelivered = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      yield* LaunchNotices.LaunchNotices;
      yield* Deferred.await(expiredDelivered);
      // Allow deleteStoredNotices to finish before the test layer scope closes.
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
    }).pipe(
      Effect.provide(
        makeLocalRecoveryLayer(
          noticesSql,
          (command) => {
            expiredDispatched.push({
              commandId: command.commandId,
              messageId: command.messageId,
            });
            return Deferred.succeed(expiredDelivered, undefined).pipe(
              Effect.as({ sequence: 1, storedEvents: [] }),
            );
          },
          new Map(),
        ),
      ),
    );
    expect(expiredDispatched).toEqual([
      {
        commandId: `server:launch-notice:here:${expiredThread}:${expiredRun}`,
        messageId: `${LAUNCH_NOTICE_MESSAGE_PREFIX}here:${expiredThread}:${expiredRun}`,
      },
    ]);
    expect(
      yield* noticesSql<{ notice_key: string }>`SELECT notice_key FROM launch_notices`,
    ).toEqual([]);
  }).pipe(Effect.provide(makeRecoveryBaseLayer("launch-notices-p1-1"))),
);

it.effect(
  "P1-3: persists delivery_batch_key before dispatch and replays the exact commandId/messageId after crash",
  () =>
    Effect.gen(function* () {
      const database = yield* Layer.build(
        SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer), Layer.fresh),
      );
      const noticesSql = Context.get(database, SqlClient.SqlClient);
      const projectId = ProjectId.make("project:recover-batch");
      const batchCaller = ThreadId.make("thread:caller-batch-crash");
      const crashThreadA = ThreadId.make("thread:crash-a");
      const crashThreadB = ThreadId.make("thread:crash-b");
      const extraThreadC = ThreadId.make("thread:crash-c");
      const crashRunA = RunId.make("run:crash-a");
      const crashRunB = RunId.make("run:crash-b");
      const extraRunC = RunId.make("run:crash-c");
      const crashSignalA = yield* Deferred.make<{ readonly status: "completed" }>();
      const crashSignalB = yield* Deferred.make<{ readonly status: "completed" }>();
      const crashDispatched = yield* Deferred.make<{
        readonly commandId: string;
        readonly messageId: string;
      }>();

      yield* Effect.gen(function* () {
        const notices = yield* LaunchNotices.LaunchNotices;
        yield* notices.watch({
          callerId: batchCaller,
          environmentId: null,
          threadId: crashThreadA,
          projectId,
          runId: crashRunA,
          link: null,
        });
        yield* notices.watch({
          callerId: batchCaller,
          environmentId: null,
          threadId: crashThreadB,
          projectId,
          runId: crashRunB,
          link: null,
        });
        yield* Deferred.succeed(crashSignalA, { status: "completed" as const });
        yield* Deferred.succeed(crashSignalB, { status: "completed" as const });
        yield* Deferred.await(crashDispatched);
      }).pipe(
        Effect.provide(
          makeLocalRecoveryLayer(
            noticesSql,
            (command) =>
              Deferred.succeed(crashDispatched, {
                commandId: command.commandId,
                messageId: command.messageId,
              }).pipe(Effect.andThen(Effect.never)),
            new Map([
              [crashThreadA, crashSignalA],
              [crashThreadB, crashSignalB],
            ]),
          ),
        ),
      );

      const firstDispatchIds = yield* Deferred.await(crashDispatched);
      expect(firstDispatchIds.commandId).toMatch(/^server:launch-notice-batch:/);
      const persistedRows = yield* noticesSql<{
        readonly notice_key: string;
        readonly delivery_batch_key: string | null;
      }>`SELECT notice_key, delivery_batch_key FROM launch_notices ORDER BY notice_key ASC`;
      expect(persistedRows).toHaveLength(2);
      expect(persistedRows[0]!.delivery_batch_key).not.toBeNull();
      expect(persistedRows[0]!.delivery_batch_key).toBe(persistedRows[1]!.delivery_batch_key);

      yield* noticesSql`
        INSERT INTO launch_notices (
          notice_key, caller_thread_id, environment_id, thread_id, project_id, run_id, link,
          expires_at
        ) VALUES (
          ${`here:${extraThreadC}:${extraRunC}`}, ${batchCaller}, NULL, ${extraThreadC},
          ${projectId}, ${extraRunC}, NULL, ${DateTime.formatIso(DateTime.makeUnsafe(Date.parse("2026-12-11T12:00:00.000Z")))}
        )
      `;
      const replayDispatches: Array<{
        readonly commandId: string;
        readonly messageId: string;
        readonly text: string;
      }> = [];
      const replayDone = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        yield* LaunchNotices.LaunchNotices;
        yield* Deferred.await(replayDone);
      }).pipe(
        Effect.provide(
          makeLocalRecoveryLayer(
            noticesSql,
            (command) => {
              replayDispatches.push(command);
              const notify =
                replayDispatches.length === 2
                  ? Deferred.succeed(replayDone, undefined)
                  : Effect.void;
              return notify.pipe(
                Effect.as({ sequence: replayDispatches.length, storedEvents: [] }),
              );
            },
            new Map(),
          ),
        ),
      );
      expect(replayDispatches).toHaveLength(2);
      expect(
        replayDispatches.some(
          (entry) =>
            entry.commandId === firstDispatchIds.commandId &&
            entry.messageId === firstDispatchIds.messageId &&
            entry.text.includes(crashThreadA) &&
            entry.text.includes(crashThreadB),
        ),
      ).toBe(true);
      expect(
        replayDispatches.some(
          (entry) =>
            entry.commandId === `server:launch-notice:here:${extraThreadC}:${extraRunC}` &&
            entry.text.includes(extraThreadC),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(makeRecoveryBaseLayer("launch-notices-p1-3"))),
);

it.effect("P1-2: flushLocalBatch exit never strands rapid arrivals after a dispatch defect", () =>
  Effect.gen(function* () {
    const database = yield* Layer.build(
      SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer), Layer.fresh),
    );
    const noticesSql = Context.get(database, SqlClient.SqlClient);
    const projectId = ProjectId.make("project:recover-rapid");
    const rapidCaller = ThreadId.make("thread:caller-rapid");
    const rapidThread1 = ThreadId.make("thread:rapid-1");
    const rapidThread2 = ThreadId.make("thread:rapid-2");
    const rapidRun1 = RunId.make("run:rapid-1");
    const rapidRun2 = RunId.make("run:rapid-2");
    const rapidSig1 = yield* Deferred.make<{ readonly status: "completed" }>();
    const rapidSig2 = yield* Deferred.make<{ readonly status: "completed" }>();
    const rapidFirstHit = yield* Deferred.make<void>();
    const rapidReleaseFirst = yield* Deferred.make<void>();
    const rapidSecondDelivered = yield* Deferred.make<void>();
    const rapidSeen: Array<string> = [];

    yield* Effect.gen(function* () {
      const notices = yield* LaunchNotices.LaunchNotices;
      yield* notices.watch({
        callerId: rapidCaller,
        environmentId: null,
        threadId: rapidThread1,
        projectId,
        runId: rapidRun1,
        link: null,
      });
      yield* Deferred.succeed(rapidSig1, { status: "completed" as const });
      yield* Deferred.await(rapidFirstHit);

      yield* notices.watch({
        callerId: rapidCaller,
        environmentId: null,
        threadId: rapidThread2,
        projectId,
        runId: rapidRun2,
        link: null,
      });
      yield* Deferred.succeed(rapidSig2, { status: "completed" as const });
      yield* Deferred.succeed(rapidReleaseFirst, undefined);
      yield* Deferred.await(rapidSecondDelivered);
    }).pipe(
      Effect.provide(
        makeLocalRecoveryLayer(
          noticesSql,
          (command) => {
            rapidSeen.push(command.commandId);
            if (rapidSeen.length === 1) {
              return Deferred.succeed(rapidFirstHit, undefined).pipe(
                Effect.andThen(Deferred.await(rapidReleaseFirst)),
                Effect.andThen(Effect.die(new Error("transient defect on first batch"))),
              );
            }
            return Deferred.succeed(rapidSecondDelivered, undefined).pipe(
              Effect.as({ sequence: rapidSeen.length, storedEvents: [] }),
            );
          },
          new Map([
            [rapidThread1, rapidSig1],
            [rapidThread2, rapidSig2],
          ]),
        ),
      ),
    );
    expect(rapidSeen).toEqual([
      `server:launch-notice:here:${rapidThread1}:${rapidRun1}`,
      `server:launch-notice:here:${rapidThread2}:${rapidRun2}`,
    ]);
  }).pipe(Effect.provide(makeRecoveryBaseLayer("launch-notices-p1-2"))),
);
