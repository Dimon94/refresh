import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { parseBotConversationThreadId } from "@t3tools/contracts/bots";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as BotUserTodosService from "../bots/todos/BotUserTodosService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { terminalRunOutcome } from "../bots/todos/BotTodoSyncReactor.ts";
import { runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { LAUNCH_NOTICE_MESSAGE_PREFIX } from "./launchNoticeMessage.ts";
import { forkParked, withoutParentSpan } from "../serverActivation.ts";

const NOTICE_WAIT = Duration.hours(24);
/** A notice that expired while the server was down still gets one look at its run. */
const MIN_WAIT = Duration.minutes(1);
const REMOTE_WAIT_MS = 45_000;
export const LOCAL_LAUNCH_NOTICE_BATCH_WINDOW_MS = 2_000;
export const LAUNCH_NOTICE_READ_MAX_CHARS = 6_000;
const retryBackoff = Schedule.exponential(Duration.seconds(2)).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(5))),
  ),
  Schedule.upTo({ duration: NOTICE_WAIT }),
);

const formatThreadReadHint = (threadId: ThreadId, environmentId: EnvironmentId | null): string =>
  environmentId === null
    ? `t3_thread_read({ threadId: "${threadId}", maxCharsPerItem: ${LAUNCH_NOTICE_READ_MAX_CHARS} })`
    : `t3_thread_read({ threadId: "${threadId}", environmentId: "${environmentId}", maxCharsPerItem: ${LAUNCH_NOTICE_READ_MAX_CHARS} })`;

const toNotificationOutcome = (status: string): "completed" | "failed" | "cancelled" | "unknown" =>
  status === "completed" || status === "failed"
    ? status
    : status === "cancelled" || status === "interrupted"
      ? "cancelled"
      : "unknown";

const combineBatchOutcome = (
  statuses: ReadonlyArray<string>,
): "completed" | "failed" | "cancelled" | "unknown" => {
  const outcomes = statuses.map(toNotificationOutcome);
  if (outcomes.includes("failed")) return "failed";
  if (outcomes.includes("cancelled")) return "cancelled";
  if (outcomes.every((outcome) => outcome === "completed")) return "completed";
  return "unknown";
};

const fnv1a64 = (input: string, seed: bigint): string => {
  let hash = seed;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
};

const localBatchHash = (keys: ReadonlyArray<string>): string => {
  const canonical = keys.toSorted().join("\0");
  return `${fnv1a64(canonical, 0xcbf29ce484222325n)}${fnv1a64(canonical, 0x84222325cbf29ce4n)}`;
};

const isRetryableNoticeError = (error: { readonly _tag?: string }): boolean =>
  error._tag === "ThreadManagementProjectionLoadError" ||
  error._tag === "OrchestratorProjectionError" ||
  error._tag === "OrchestratorDispatchError";

export interface LaunchNotice {
  readonly callerId: ThreadId;
  /** The linked environment the thread runs in; null when it runs here. */
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly link: string | null;
}

interface StoredNotice extends LaunchNotice {
  readonly expiresAt: string;
  readonly deliveryBatchKey?: string | null | undefined;
}

/**
 * For `notifyOnCompletion`: sends one message to the caller once the launch's first run and the
 * work it delegated end. Pending notices are stored, so a restart waits for them again. A failed
 * read or write is retried until the notice expires; a refusal drops it.
 */
export class LaunchNotices extends Context.Service<
  LaunchNotices,
  {
    /** Returns once the notice is stored. Asking again for the same run sends no second message. */
    readonly watch: (notice: LaunchNotice) => Effect.Effect<void>;
  }
>()("t3/mcp/LaunchNotices") {}

const noticeKey = (notice: LaunchNotice) =>
  `${notice.environmentId ?? "here"}:${notice.threadId}:${notice.runId}`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const userTodosOpt = yield* Effect.serviceOption(BotUserTodosService.BotUserTodosService);
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Waits end with this service, before the services they read, so a shutdown keeps their rows.
  const waits = yield* Scope.Scope;

  const readCaller = (callerId: ThreadId) =>
    threads
      .getThreadShell(callerId)
      .pipe(
        Effect.map((caller) =>
          caller === null || caller.deletedAt !== null || caller.archivedAt !== null
            ? undefined
            : caller,
        ),
      );

  /** How the launch ended, or undefined when it outlasted the wait. */
  const awaitEnd = Effect.fn("LaunchNotices.awaitEnd")(function* (notice: StoredNotice) {
    const remaining = Duration.max(
      MIN_WAIT,
      DateTime.distance(yield* DateTime.now, DateTime.makeUnsafe(notice.expiresAt)),
    );
    const wait = {
      threadId: notice.threadId,
      runId: notice.runId,
      untilDelegatedWorkSettled: true,
    };
    if (notice.environmentId === null) {
      const result = yield* threads.waitForThread({
        ...wait,
        projectId: notice.projectId,
        timeoutMs: Duration.toMillis(remaining),
      });
      const run = result.timedOut ? undefined : (result.resultRun ?? result.run);
      if (run == null) return undefined;
      const status = runOutcome(run);
      return { status, todoOutcome: terminalRunOutcome(run) };
    }
    const caller = yield* readCaller(notice.callerId);
    if (caller === undefined) return undefined;
    const result = yield* forwarding
      .waitForThread(
        {
          environmentId: hereId,
          requestNamespace: `launch-notice:${notice.callerId}`,
          thread: {
            threadId: notice.callerId,
            providerSessionId: `launch-notice:${notice.threadId}`,
            providerInstanceId: caller.providerInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        notice.environmentId,
        { ...wait, timeoutMs: REMOTE_WAIT_MS },
      )
      .pipe(
        Effect.repeat({
          while: (waited) => waited.timedOut,
          schedule: Schedule.spaced("1 second"),
        }),
        // Every other code is a refusal no retry changes. This one is also how a machine that is
        // restarting or out of reach reads.
        Effect.retry({
          schedule: retryBackoff,
          while: (error) => error.code === "orchestration_error",
        }),
        Effect.timeoutOption(remaining),
      );
    return Option.match(result, {
      onNone: () => undefined,
      onSome: (waited) => {
        const status = waited.resultRun?.status ?? waited.status;
        return {
          status,
          todoOutcome:
            status === "completed"
              ? ("completed" as const)
              : status === "failed"
                ? ("failed" as const)
                : ("cancelled" as const),
        };
      },
    });
  });

  interface ReadyLocalNotice {
    readonly notice: StoredNotice;
    readonly status: string;
    readonly todoOutcome: "completed" | "failed" | "cancelled" | null | undefined;
  }

  interface LocalCallerBatch {
    readonly ready: Array<ReadyLocalNotice>;
    wake: Deferred.Deferred<void>;
    flushing: boolean;
  }

  const trackedKeys = new Set<string>();
  const activeLocalWatches = new Map<ThreadId, Set<string>>();
  const localBatches = new Map<ThreadId, LocalCallerBatch>();

  const removeActiveLocalWatch = (callerId: ThreadId, key: string): boolean => {
    const active = activeLocalWatches.get(callerId);
    if (active === undefined) return true;
    active.delete(key);
    if (active.size === 0) {
      activeLocalWatches.delete(callerId);
      return true;
    }
    return false;
  };

  const syncOutcomeTodo = Effect.fn("LaunchNotices.syncOutcomeTodo")(function* (
    notice: StoredNotice,
    status: string,
    todoOutcome: "completed" | "failed" | "cancelled" | null | undefined,
  ) {
    const botConversation = parseBotConversationThreadId(notice.callerId);
    const effectiveOutcome =
      todoOutcome ??
      (status === "completed" ? "completed" : status === "failed" ? "failed" : "cancelled");
    return notice.environmentId === null && botConversation !== null && Option.isSome(userTodosOpt)
      ? yield* userTodosOpt.value
          .syncLinkedTaskOutcome({
            botId: botConversation.botId,
            linkedTaskId: `thread:${notice.threadId}`,
            originThreadId: notice.callerId,
            sourceRunId: notice.runId,
            outcome: effectiveOutcome,
            summary:
              effectiveOutcome === "completed"
                ? "Work session finished, awaiting Bot verification"
                : `Work session ${effectiveOutcome === "failed" && status === "completed" ? "failed" : status}`,
          })
          .pipe(Effect.orElseSucceed(() => null))
      : null;
  });

  const formatSingleNoticeText = (
    notice: StoredNotice,
    status: string,
    linkedTodoId: string | null,
  ): string => {
    const todoHint =
      linkedTodoId === null
        ? ""
        : ` Linked outcome todo: ${linkedTodoId} (read the checklist and verify the result before closing).`;
    return `The thread you launched, ${notice.link ?? notice.threadId}, ended: ${status}. Read it with ${formatThreadReadHint(notice.threadId, notice.environmentId)} (paginate with textOffset=nextTextOffset if truncated).${todoHint}`;
  };

  const formatBatchNoticeText = (
    entries: ReadonlyArray<{
      readonly notice: StoredNotice;
      readonly status: string;
      readonly linkedTodoId: string | null;
    }>,
  ): string => {
    const lines = entries.map((entry) => {
      const todoHint =
        entry.linkedTodoId === null
          ? ""
          : ` Linked outcome todo: ${entry.linkedTodoId} (read the checklist and verify the result before closing).`;
      return `- ${entry.notice.link ?? entry.notice.threadId}: ${entry.status}. Read with ${formatThreadReadHint(entry.notice.threadId, null)}.${todoHint}`;
    });
    return `${entries.length} threads you launched ended:\n${lines.join("\n")}\nPaginate with textOffset=nextTextOffset if any item is truncated.`;
  };

  const deleteStoredNotices = (keys: ReadonlyArray<string>) =>
    (keys.length === 0
      ? Effect.void
      : sql.withTransaction(
          Effect.forEach(keys, (key) => sql`DELETE FROM launch_notices WHERE notice_key = ${key}`, {
            discard: true,
          }),
        )
    ).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          for (const key of keys) trackedKeys.delete(key);
        }),
      ),
      Effect.ignoreCause({ log: true }),
    );

  const resolveLocalBatchIds = (
    batchKey: string,
  ): { readonly commandId: CommandId; readonly messageId: MessageId } => {
    if (batchKey.startsWith("batch:")) {
      const hash = batchKey.slice("batch:".length);
      return {
        commandId: CommandId.make(`server:launch-notice-batch:${hash}`),
        messageId: MessageId.make(`${LAUNCH_NOTICE_MESSAGE_PREFIX}batch:${hash}`),
      };
    }
    const singleKey = batchKey.startsWith("single:") ? batchKey.slice("single:".length) : batchKey;
    return {
      commandId: CommandId.make(`server:launch-notice:${singleKey}`),
      messageId: MessageId.make(`${LAUNCH_NOTICE_MESSAGE_PREFIX}${singleKey}`),
    };
  };

  const deliverRemote = Effect.fn("LaunchNotices.deliverRemote")(function* (
    notice: StoredNotice,
    terminal: { ended?: Exclude<Effect.Success<ReturnType<typeof awaitEnd>>, undefined> },
  ) {
    const ended = terminal.ended ?? (yield* awaitEnd(notice));
    if (ended === undefined) return;
    // A failed dispatch can retry without waiting for the same child result again.
    terminal.ended = ended;
    if ((yield* readCaller(notice.callerId)) === undefined) return;
    const { status, todoOutcome } = ended;
    const { environmentId, threadId } = notice;
    // Stable ids make a second delivery of the same notice a replay.
    const key = noticeKey(notice);
    const linkedTodo = yield* syncOutcomeTodo(notice, status, todoOutcome);
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:launch-notice:${key}`),
      threadId: notice.callerId,
      messageId: MessageId.make(`${LAUNCH_NOTICE_MESSAGE_PREFIX}${key}`),
      text: formatSingleNoticeText(notice, status, linkedTodo?.id ?? null),
      notification: {
        source: { kind: "system", launchedThreadId: threadId },
        threads: [{ threadId, ...(environmentId === null ? {} : { environmentId }) }],
        outcome: toNotificationOutcome(status),
        summary: `Launched thread ${status}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const deliverLocalBatch = Effect.fn("LaunchNotices.deliverLocalBatch")(function* (
    callerId: ThreadId,
    initialEntries: ReadonlyArray<ReadyLocalNotice>,
    persistedBatchKey?: string,
  ) {
    let entries = initialEntries;
    if (entries.length === 0) return;
    const batchKey =
      persistedBatchKey ??
      (entries.length === 1
        ? `single:${noticeKey(entries[0]!.notice)}`
        : `batch:${localBatchHash(entries.map((entry) => noticeKey(entry.notice)))}`);
    if (persistedBatchKey === undefined) {
      const keys = entries.map((entry) => noticeKey(entry.notice));
      yield* sql
        .withTransaction(
          Effect.forEach(
            keys,
            (key) =>
              sql`
                UPDATE launch_notices
                SET delivery_batch_key = ${batchKey}
                WHERE notice_key = ${key} AND delivery_batch_key IS NULL
              `,
            { discard: true },
          ),
        )
        .pipe(Effect.ignoreCause({ log: true }));
    }
    let attempt = 0;
    const dispatchOnce = Effect.gen(function* () {
      const currentAttempt = attempt;
      attempt += 1;
      if (currentAttempt > 0) {
        const now = yield* DateTime.now;
        const expired = entries.filter(
          (entry) => !DateTime.isLessThan(now, DateTime.makeUnsafe(entry.notice.expiresAt)),
        );
        if (expired.length > 0) {
          yield* deleteStoredNotices(expired.map((entry) => noticeKey(entry.notice)));
          entries = entries.filter((entry) =>
            DateTime.isLessThan(now, DateTime.makeUnsafe(entry.notice.expiresAt)),
          );
        }
      }
      if (entries.length === 0) return;
      if ((yield* readCaller(callerId)) === undefined) return;
      const enriched: Array<{
        readonly notice: StoredNotice;
        readonly status: string;
        readonly linkedTodoId: string | null;
      }> = [];
      for (const entry of entries) {
        const linkedTodo = yield* syncOutcomeTodo(entry.notice, entry.status, entry.todoOutcome);
        enriched.push({
          notice: entry.notice,
          status: entry.status,
          linkedTodoId: linkedTodo?.id ?? null,
        });
      }
      const { commandId, messageId } = resolveLocalBatchIds(batchKey);
      if (enriched.length === 1) {
        const only = enriched[0]!;
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId,
          threadId: callerId,
          messageId,
          text: formatSingleNoticeText(only.notice, only.status, only.linkedTodoId),
          notification: {
            source: { kind: "system", launchedThreadId: only.notice.threadId },
            threads: [{ threadId: only.notice.threadId }],
            outcome: toNotificationOutcome(only.status),
            summary: `Launched thread ${only.status}`,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        return;
      }
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId,
        threadId: callerId,
        messageId,
        text: formatBatchNoticeText(enriched),
        notification: {
          source: { kind: "system", launchedThreadId: enriched[0]!.notice.threadId },
          threads: enriched.map((entry) => ({ threadId: entry.notice.threadId })),
          outcome: combineBatchOutcome(enriched.map((entry) => entry.status)),
          summary: `${enriched.length} launched threads finished`,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    });

    yield* dispatchOnce.pipe(
      Effect.retry({
        schedule: retryBackoff,
        while: (error) =>
          isRetryableNoticeError(error)
            ? Effect.map(DateTime.now, (now) =>
                entries.some((entry) =>
                  DateTime.isLessThan(now, DateTime.makeUnsafe(entry.notice.expiresAt)),
                ),
              )
            : false,
      }),
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("A launch notice was dropped", {
              callerId,
              threadIds: entries.map((entry) => entry.notice.threadId),
              cause,
            }),
      ),
      Effect.andThen(deleteStoredNotices(entries.map((entry) => noticeKey(entry.notice)))),
    );
  });

  const flushLocalBatch = Effect.fn("LaunchNotices.flushLocalBatch")(function* (
    callerId: ThreadId,
  ): Effect.fn.Return<void> {
    const ownedBatch = localBatches.get(callerId);
    if (ownedBatch === undefined) return;
    yield* Effect.gen(function* () {
      while (true) {
        const batch = localBatches.get(callerId);
        if (batch === undefined || batch !== ownedBatch) return;
        if (batch.ready.length === 0) {
          batch.flushing = false;
          localBatches.delete(callerId);
          return;
        }
        const hasActiveSiblings = (activeLocalWatches.get(callerId)?.size ?? 0) > 0;
        if (hasActiveSiblings) {
          yield* Effect.raceFirst(
            Deferred.await(batch.wake),
            Effect.sleep(Duration.millis(LOCAL_LAUNCH_NOTICE_BATCH_WINDOW_MS)),
          );
        }
        const entries = batch.ready.splice(0, batch.ready.length);
        if (entries.length === 0) {
          batch.flushing = false;
          localBatches.delete(callerId);
          return;
        }
        batch.wake = Deferred.makeUnsafe<void>();
        yield* deliverLocalBatch(callerId, entries);
      }
    }).pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          if (localBatches.get(callerId) !== ownedBatch) return;
          if (ownedBatch.ready.length === 0) {
            ownedBatch.flushing = false;
            localBatches.delete(callerId);
            return;
          }
          if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)) {
            ownedBatch.flushing = false;
            return;
          }
          ownedBatch.flushing = true;
          yield* flushLocalBatch(callerId).pipe(
            withoutParentSpan,
            Effect.forkIn(waits),
            Effect.asVoid,
          );
        }),
      ),
      Effect.ignoreCause({ log: true }),
    );
  });

  const enqueueLocalNotice = Effect.fn("LaunchNotices.enqueueLocalNotice")(function* (
    ready: ReadyLocalNotice,
  ) {
    const callerId = ready.notice.callerId;
    const key = noticeKey(ready.notice);
    const allSiblingsDone = removeActiveLocalWatch(callerId, key);
    let batch = localBatches.get(callerId);
    if (batch === undefined) {
      batch = {
        ready: [],
        wake: Deferred.makeUnsafe<void>(),
        flushing: false,
      };
      localBatches.set(callerId, batch);
    }
    batch.ready.push(ready);
    if (!batch.flushing) {
      batch.flushing = true;
      yield* flushLocalBatch(callerId).pipe(withoutParentSpan, Effect.forkIn(waits), Effect.asVoid);
      return;
    }
    if (allSiblingsDone) {
      yield* Deferred.succeed(batch.wake, undefined);
    }
  });

  const recoverBoundLocalBatch = Effect.fn("LaunchNotices.recoverBoundLocalBatch")(function* (
    callerId: ThreadId,
    batchKey: string,
    group: ReadonlyArray<StoredNotice>,
  ) {
    const freshNotices: Array<StoredNotice> = [];
    for (const notice of group) {
      const key = noticeKey(notice);
      if (trackedKeys.has(key)) continue;
      trackedKeys.add(key);
      freshNotices.push(notice);
    }
    if (freshNotices.length === 0) return;
    const groupKeys = freshNotices.map(noticeKey);
    yield* Effect.forEach(
      freshNotices,
      (notice) =>
        awaitEnd(notice).pipe(
          Effect.retry({
            schedule: retryBackoff,
            while: (error) =>
              isRetryableNoticeError(error)
                ? Effect.map(
                    DateTime.now,
                    DateTime.isLessThan(DateTime.makeUnsafe(notice.expiresAt)),
                  )
                : false,
          }),
          Effect.map((ended) => ({ notice, ended })),
        ),
      { concurrency: "unbounded" },
    ).pipe(
      Effect.flatMap((results) => {
        const ready: Array<ReadyLocalNotice> = [];
        const timedOutKeys: Array<string> = [];
        for (const result of results) {
          if (result.ended === undefined) {
            timedOutKeys.push(noticeKey(result.notice));
          } else {
            ready.push({
              notice: result.notice,
              status: result.ended.status,
              todoOutcome: result.ended.todoOutcome,
            });
          }
        }
        return deleteStoredNotices(timedOutKeys).pipe(
          Effect.andThen(
            ready.length === 0 ? Effect.void : deliverLocalBatch(callerId, ready, batchKey),
          ),
        );
      }),
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.sync(() => {
              for (const key of groupKeys) trackedKeys.delete(key);
            }).pipe(Effect.andThen(Effect.interrupt))
          : Effect.logWarning("A recovered launch notice batch was dropped", {
              callerId,
              batchKey,
              threadIds: freshNotices.map((notice) => notice.threadId),
              cause,
            }).pipe(Effect.andThen(deleteStoredNotices(groupKeys))),
      ),
      withoutParentSpan,
      Effect.forkIn(waits),
      Effect.asVoid,
    );
  });

  const follow = Effect.fn("LaunchNotices.follow")(function* (notice: StoredNotice) {
    const key = noticeKey(notice);
    if (trackedKeys.has(key)) return;
    trackedKeys.add(key);
    if (notice.environmentId !== null) {
      yield* deliverRemote(notice, {}).pipe(
        Effect.retry({
          schedule: retryBackoff,
          // A recorded rejection comes back as OrchestratorCommandPreviouslyRejectedError and ends this.
          while: (error) =>
            isRetryableNoticeError(error)
              ? Effect.map(DateTime.now, DateTime.isLessThan(DateTime.makeUnsafe(notice.expiresAt)))
              : false,
        }),
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("A launch notice was dropped", {
                threadId: notice.threadId,
                cause,
              }),
        ),
        Effect.andThen(deleteStoredNotices([key])),
        withoutParentSpan,
        Effect.forkIn(waits),
        Effect.asVoid,
      );
      return;
    }
    let active = activeLocalWatches.get(notice.callerId);
    if (active === undefined) {
      active = new Set();
      activeLocalWatches.set(notice.callerId, active);
    }
    active.add(key);
    const releaseActiveWatch = Effect.gen(function* () {
      const allSiblingsDone = removeActiveLocalWatch(notice.callerId, key);
      if (allSiblingsDone) {
        const batch = localBatches.get(notice.callerId);
        if (batch !== undefined) {
          yield* Deferred.succeed(batch.wake, undefined);
        }
      }
    });
    yield* awaitEnd(notice).pipe(
      Effect.retry({
        schedule: retryBackoff,
        while: (error) =>
          isRetryableNoticeError(error)
            ? Effect.map(DateTime.now, DateTime.isLessThan(DateTime.makeUnsafe(notice.expiresAt)))
            : false,
      }),
      Effect.flatMap((ended) =>
        ended === undefined
          ? releaseActiveWatch.pipe(Effect.andThen(deleteStoredNotices([key])))
          : enqueueLocalNotice({
              notice,
              status: ended.status,
              todoOutcome: ended.todoOutcome,
            }),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? releaseActiveWatch.pipe(
              Effect.andThen(Effect.sync(() => trackedKeys.delete(key))),
              Effect.andThen(Effect.interrupt),
            )
          : Effect.logWarning("A launch notice was dropped", {
              threadId: notice.threadId,
              cause,
            }).pipe(Effect.andThen(releaseActiveWatch), Effect.andThen(deleteStoredNotices([key]))),
      ),
      withoutParentSpan,
      Effect.forkIn(waits),
      Effect.asVoid,
    );
  });

  const watch: LaunchNotices["Service"]["watch"] = Effect.fn("LaunchNotices.watch")(
    function* (notice) {
      const expiresAt = DateTime.formatIso(DateTime.addDuration(yield* DateTime.now, NOTICE_WAIT));
      yield* sql`
        INSERT INTO launch_notices (
          notice_key, caller_thread_id, environment_id, thread_id, project_id, run_id, link,
          expires_at
        ) VALUES (
          ${noticeKey(notice)}, ${notice.callerId}, ${notice.environmentId}, ${notice.threadId},
          ${notice.projectId}, ${notice.runId}, ${notice.link}, ${expiresAt}
        )
        ON CONFLICT (notice_key) DO NOTHING
      `.pipe(
        // The launch already happened, so it is not failed for this; only a restart loses the notice.
        Effect.ignoreCause({ log: true }),
      );
      yield* follow({ ...notice, expiresAt });
    },
  );

  yield* forkParked(
    sql<StoredNotice>`
      SELECT caller_thread_id AS "callerId", environment_id AS "environmentId",
        thread_id AS "threadId", project_id AS "projectId", run_id AS "runId", link,
        expires_at AS "expiresAt", delivery_batch_key AS "deliveryBatchKey"
      FROM launch_notices
    `.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Reading the pending launch notices failed; retrying", { cause }),
      ),
      Effect.retry(retryBackoff),
      Effect.flatMap((pending) =>
        Effect.gen(function* () {
          const boundGroups = new Map<
            string,
            {
              readonly callerId: ThreadId;
              readonly batchKey: string;
              readonly notices: Array<StoredNotice>;
            }
          >();
          const unbound: Array<StoredNotice> = [];
          for (const notice of pending) {
            if (notice.environmentId === null && notice.deliveryBatchKey != null) {
              const groupId = `${notice.callerId}\0${notice.deliveryBatchKey}`;
              let group = boundGroups.get(groupId);
              if (group === undefined) {
                group = {
                  callerId: notice.callerId,
                  batchKey: notice.deliveryBatchKey,
                  notices: [],
                };
                boundGroups.set(groupId, group);
              }
              group.notices.push(notice);
            } else {
              unbound.push(notice);
            }
          }
          for (const group of boundGroups.values()) {
            yield* recoverBoundLocalBatch(group.callerId, group.batchKey, group.notices);
          }
          yield* Effect.forEach(unbound, follow, { discard: true });
        }),
      ),
      Effect.ignoreCause({ log: true }),
    ),
  );

  return LaunchNotices.of({ watch });
});

export const layer = Layer.effect(LaunchNotices, make);
