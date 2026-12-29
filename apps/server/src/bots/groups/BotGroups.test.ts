import { layerRunReportsOff } from "../run/runReportsOff.testLayer.ts";
import { PromptGeneration } from "../../textGeneration/PromptGeneration.ts";
import { promptMemory } from "../memory/BotMemory.ts";
import { isClaimToolApproved } from "../run/botRunEnv.ts";
import { BotWakeWindow } from "../run/wakeQueue.ts";
import * as TestClock from "effect/testing/TestClock";
import * as Queue from "effect/Queue";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import {
  applyBotGroupRoomStreamEvent,
  BotDispatchHistory,
  BotGroupId,
  BotId,
  botGroupThreadId,
  isBotGroupThread,
  parseBotGroupThreadId,
  type BotGroup,
  type BotGroupRoomStreamEvent,
  type BotGroupSnapshot,
  type BotRunId,
  type CreateBotInput,
} from "@t3tools/contracts/bots";
import { IsoDateTime, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { type Project } from "@t3tools/contracts/project";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "@effect/vitest";

import * as ServerConfig from "../../config.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as BotAwarenessService from "../awareness/BotAwarenessService.ts";
import * as BotDatabase from "../BotDatabase.ts";
import * as Contract from "../contract/services.ts";
import * as ConversationPrompt from "../conversations/BotConversationPrompt.ts";
import { formatGroupTurnInput, make as makeBotGroups, parseGroupMentions } from "./BotGroups.ts";
import { makeCeoEvidence } from "./ceoEvidence.ts";
import { followThroughKey } from "../commitments/followThrough.ts";
import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";

const ROOM_STREAM_INITIAL = Symbol("room-stream-initial");

function subscribeRoomSnapshots(
  groups: Pick<Contract.BotGroups["Service"], "subscribeRoom">,
  groupId: BotGroupId,
): Stream.Stream<BotGroupSnapshot | null> {
  return groups.subscribeRoom(groupId).pipe(
    Stream.scan(
      (): BotGroupSnapshot | null | typeof ROOM_STREAM_INITIAL => ROOM_STREAM_INITIAL,
      (state, event) =>
        applyBotGroupRoomStreamEvent(state === ROOM_STREAM_INITIAL ? null : state, event),
    ),
    Stream.filter((state): state is BotGroupSnapshot | null => state !== ROOM_STREAM_INITIAL),
  );
}

const now = IsoDateTime.make("2026-12-16T12:00:00.000Z");

describe("parseGroupMentions & formatGroupTurnInput", () => {
  const members = [
    { botId: BotId.make("arch"), name: "Architect", enabled: true },
    { botId: BotId.make("rev"), name: "Reviewer", enabled: true },
    { botId: BotId.make("disabled-bot"), name: "Disabled", enabled: false },
  ];

  it("parses @mentions in appearance order, deduplicates, and filters disabled bots", () => {
    expect(
      parseGroupMentions({
        text: "@Reviewer check first, then @Architect and @Reviewer again, ignore @Disabled",
        members,
      }),
    ).toEqual([BotId.make("rev"), BotId.make("arch")]);
  });

  it("expands @all to all enabled members in roster order and returns empty when unmentioned", () => {
    expect(parseGroupMentions({ text: "just sharing notes for later", members })).toEqual([]);
    expect(
      parseGroupMentions({ text: "@all please review the release checklist", members }),
    ).toEqual([BotId.make("arch"), BotId.make("rev")]);
  });

  it("uses longest-token matching for overlapping names and handles CJK punctuation", () => {
    const overlapping = [
      { botId: BotId.make("code"), name: "Code", enabled: true },
      { botId: BotId.make("code-review"), name: "Code Review", enabled: true },
    ];
    expect(
      parseGroupMentions({
        text: "@Code Review please check this, then @Code，看看结果",
        members: overlapping,
      }),
    ).toEqual([BotId.make("code-review"), BotId.make("code")]);
    expect(
      parseGroupMentions({
        text: "@Code Review please",
        members: overlapping,
      }),
    ).toEqual([BotId.make("code-review")]);
    expect(
      parseGroupMentions({
        text: "contact user@all.com or dev@Code.io for details",
        members: overlapping,
      }),
    ).toEqual([]);
  });

  it("formats shared context delta with speaker labels", () => {
    expect(
      formatGroupTurnInput({
        groupName: "Release War Room",
        messages: [
          { senderLabel: "User", text: "@Architect @Reviewer audit this" },
          { senderLabel: "Architect", text: "Contracts look clean." },
        ],
      }),
    ).toBe(
      "[Group Room: Release War Room]\n\n[User]: @Architect @Reviewer audit this\n\n[Architect]: Contracts look clean.",
    );
  });
});

// Scheduled-task rows are never due in these tests, but BotRunService requires the
// service at construction: wire it with a manual scheduler so nothing scans on its own.
const unavailableSecretRequest = () =>
  Effect.die("No secret requests are used in Bot group tests.");

const stsWiring = (deps: Layer.Layer<never, never, never>) => {
  const manualScheduler = Scheduler.Scheduler.of({ register: () => Effect.void });
  return ScheduledTaskService.layer.pipe(
    Layer.provideMerge(Layer.succeed(Scheduler.Scheduler, manualScheduler)),
    Layer.provide(NodeCrypto.layer),
    Layer.provideMerge(ManagedPolicy.layerTest()),
    Layer.provide(
      Layer.succeed(SecretRequests.SecretRequests, {
        answer: unavailableSecretRequest,
        savedRef: unavailableSecretRequest,
        consume: unavailableSecretRequest,
        saveToFile: unavailableSecretRequest,
        savePasted: unavailableSecretRequest,
      }),
    ),
    Layer.provide(deps),
    Layer.provide(SqlitePersistence.layerMemory),
  );
};

interface MockThreadState {
  readonly projectId: Project["id"];
  readonly prompts: Array<string>;
  readonly messages: Array<{
    readonly id: MessageId;
    readonly role: "user" | "assistant";
    readonly runId: RunId | null;
    readonly text: string;
  }>;
  settled: boolean;
}

function makeTestHarness(
  baseDir: string,
  options?: {
    readonly reconsider?: (prompt: string) => Effect.Effect<string>;
    readonly opened?: Queue.Queue<ThreadId>;
    readonly replyFor?: (input: {
      readonly threadId: ThreadId;
      readonly prompt: string;
      readonly runId: RunId;
    }) => Effect.Effect<{ readonly status: "completed" | "failed"; readonly text?: string }>;
  },
) {
  const threadsById = new Map<ThreadId, MockThreadState>();
  const launchOrder: Array<{
    readonly threadId: ThreadId;
    readonly prompt: string;
    runtimeMode?: string | undefined;
  }> = [];
  const interrupted: ThreadId[] = [];
  const current = new Map<
    ThreadId,
    { id: RunId; userMessageId: MessageId | undefined; status: "running" }
  >();
  const activeRunResults = new Map<
    string,
    Deferred.Deferred<{ readonly status: "completed" | "failed" }>
  >();
  let runSeq = 0;

  const projectsLayer = Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
    ensureBotHomeProject: (botId: BotId) =>
      Effect.succeed({
        projectId: ProjectId.make(`bot-home:${botId}`),
        homeDir: `${baseDir}/bots/${botId}`,
        workspaceRoot: `${baseDir}/bots/${botId}`,
        created: true,
      }),
  } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]);

  const runTurn = (
    threadId: ThreadId,
    prompt: string,
    state: MockThreadState,
    initial?: ThreadLaunch.ThreadLaunchInput,
  ) =>
    Effect.gen(function* () {
      runSeq += 1;
      const runId = RunId.make(`run-${runSeq}`);
      launchOrder.push({ threadId, prompt, runtimeMode: initial?.runtimeMode });
      state.prompts.push(prompt);
      const deferred = yield* Deferred.make<{ readonly status: "completed" | "failed" }>();
      activeRunResults.set(runId, deferred);

      if (options?.opened) {
        current.set(threadId, {
          id: runId,
          userMessageId: initial?.initialMessage?.messageId,
          status: "running",
        });
        yield* Queue.offer(options.opened, threadId);
        return runId;
      }
      const outcome = options?.replyFor
        ? yield* options.replyFor({ threadId, prompt, runId })
        : { status: "completed" as const, text: `Reply from ${threadId}` };

      if (outcome.status === "completed" && outcome.text !== undefined) {
        state.messages.push({
          id: MessageId.make(`asst-${runSeq}`),
          role: "assistant",
          runId,
          text: outcome.text,
        });
      }
      yield* Deferred.succeed(deferred, { status: outcome.status });
      return runId;
    });

  const launchLayer = Layer.succeed(ThreadLaunch.ThreadLaunchService, {
    launch: (input: ThreadLaunch.ThreadLaunchInput) =>
      Effect.gen(function* () {
        const threadId = input.threadId!;
        const state: MockThreadState = {
          projectId: input.projectId,
          prompts: [],
          messages: [],
          settled: false,
        };
        threadsById.set(threadId, state);
        const prompt = input.initialMessage?.text ?? "";
        const runId = yield* runTurn(threadId, prompt, state, input);
        return {
          threadId,
          projection: { runs: [{ id: runId, userMessageId: input.initialMessage?.messageId }] },
          resumed: false,
        };
      }),
  } as unknown as ThreadLaunch.ThreadLaunchService["Service"]);

  const managementLayer = Layer.succeed(ThreadManagement.ThreadManagementService, {
    getThreadTitles: (ids: ThreadId[]) =>
      Effect.succeed(Object.fromEntries(ids.map((id) => [id, "Test"]))),
    getThreadRecords: (threadId: ThreadId) =>
      Effect.succeed({
        thread: { projectId: threadsById.get(threadId)?.projectId },
        runs: [current.get(threadId)],
      }),
    getThreadShell: (threadId: ThreadId) =>
      Effect.sync(() => {
        const state = threadsById.get(threadId);
        if (!state) return null;
        return {
          id: threadId,
          activeRunId: current.get(threadId)?.id,
          projectId: state.projectId,
          deletedAt: null,
          archivedAt: null,
          settledOverride: state.settled ? "settled" : null,
          lastError: null,
        } as unknown as OrchestrationV2ThreadShell;
      }),
    waitForThread: (input: { readonly threadId: ThreadId; readonly runId?: RunId }) =>
      Effect.gen(function* () {
        const deferred = input.runId ? activeRunResults.get(input.runId) : undefined;
        const outcome = deferred
          ? yield* Deferred.await(deferred)
          : { status: "completed" as const };
        return {
          threadId: input.threadId,
          run: {
            id: input.runId ?? RunId.make("run-0"),
            status: outcome.status,
            completedAt: yield* DateTime.now,
          },
          timedOut: false,
        };
      }),
    getThreadProjection: (threadId: ThreadId) =>
      Effect.sync(() => {
        const state = threadsById.get(threadId);
        return {
          messages: state?.messages ?? [],
        };
      }),
    dispatch: (command: {
      readonly type: string;
      readonly threadId?: ThreadId;
      readonly text?: string;
    }) =>
      Effect.gen(function* () {
        if (command.type === "thread.settle" && command.threadId) {
          const state = threadsById.get(command.threadId);
          if (state) state.settled = true;
        } else if (command.type === "message.dispatch" && command.threadId) {
          const state = threadsById.get(command.threadId);
          if (state) {
            yield* runTurn(command.threadId, command.text ?? "", state);
          }
        }
        return {};
      }),
    interruptThread: ({ threadId }: { threadId: ThreadId }) =>
      Effect.sync(() => {
        interrupted.push(threadId);
        return { type: "interrupted" };
      }),
  } as unknown as ThreadManagement.ThreadManagementService["Service"]);

  const providerRegistryLayer = Layer.succeed(ProviderInstanceRegistry, {
    getInstance: () =>
      Effect.succeed({
        id: ProviderInstanceId.make("codex"),
        driver: "codex",
        name: "Codex",
      }),
  } as unknown as ProviderInstanceRegistry["Service"]);

  const configLayer = ServerConfig.ServerConfig.layerTest(
    baseDir,
    options?.opened
      ? baseDir
      : {
          prefix: "t3-bot-groups-test-",
        },
  );

  const infraLayer = Layer.mergeAll(
    configLayer,
    ProcessRunner.layer,
    projectsLayer,
    providerRegistryLayer,
    launchLayer,
    managementLayer,
    Layer.succeed(PromptGeneration, {
      generate: ({ prompt, allowFallback }) => {
        expect(allowFallback).toBe(false);
        return Effect.map(
          options?.reconsider?.(prompt) ?? Effect.die("Unexpected HELD"),
          (text) => ({
            text,
          }),
        );
      },
    }),
  ).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerRunReportsOff)),
  );

  const layer = Layer.mergeAll(
    Contract.layer,
    ConversationPrompt.layer.pipe(
      Layer.provide(BotAwarenessService.layer.pipe(Layer.provide(BotDatabase.layer))),
    ),
    BotDatabase.layer,
  ).pipe(
    Layer.provideMerge(stsWiring(Layer.mergeAll(launchLayer, managementLayer, projectsLayer))),
    Layer.provideMerge(infraLayer),
    Layer.provide(Layer.succeed(BotWakeWindow, 0)),
  );

  const endThread = (id: ThreadId, status: "completed") =>
    Deferred.succeed(activeRunResults.get(current.get(id)!.id)!, { status });
  return { layer, threadsById, launchOrder, interrupted, endThread };
}

it.effect(
  "DD-927 executes @mention turns serially in order with isolated sessions, MEMORY.md prompt, and zero bot-to-bot auto-loops",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-groups-test-" });
      const executionOrder: Array<string> = [];
      let reviewerBotId: BotId | null = null;

      const harness = makeTestHarness(baseDir, {
        replyFor: ({ threadId, prompt }) =>
          Effect.sync(() => {
            const parsed = parseBotGroupThreadId(threadId);
            executionOrder.push(
              `${parsed?.botId}:${prompt.includes("Reviewer says") ? "saw-prev" : "initial"}`,
            );
            if (parsed?.botId === reviewerBotId) {
              // Bot reply intentionally mentions @Architect — must NOT auto-enqueue another turn!
              return {
                status: "completed",
                text: "Reviewer says: looks good, handing context to @Architect.",
              };
            }
            return {
              status: "completed",
              text: "Architect says: confirmed contract purity.",
            };
          }),
      });

      yield* Effect.gen(function* () {
        const registry = yield* Contract.BotRegistry;
        const groups = yield* Contract.BotGroups;
        const prompt = yield* ConversationPrompt.BotConversationPrompt;

        const makeBotInput = (name: string): CreateBotInput => ({
          name,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
          },
          from: { kind: "manual", prompt: `You are ${name}.` },
        });

        const arch = yield* registry.create(makeBotInput("Architect"), { kind: "user" });
        const rev = yield* registry.create(makeBotInput("Reviewer"), { kind: "user" });
        reviewerBotId = rev.id;
        yield* registry.setEnabled(arch.id, true);
        yield* registry.setEnabled(rev.id, true);

        // 1. Create group -> lazy materialization (0 threads launched)
        const created = yield* groups.create({
          name: "Release War Room",
          memberBotIds: [arch.id, rev.id],
        });
        expect(created.members.every((m) => m.threadId === null)).toBe(true);
        expect(harness.threadsById.size).toBe(0);

        expect(created.legacyRelay).toBeUndefined();

        // 2. Plain message without @mention -> stored, 0 turns enqueued
        const plain = yield* groups.sendMessage({
          groupId: created.id,
          text: "Context note before we begin.",
        });
        expect(plain.enqueuedTurns).toHaveLength(0);
        expect(harness.threadsById.size).toBe(0);

        // 3. Mention @Reviewer first, then @Architect -> serial ordered execution
        const roomUpdates = subscribeRoomSnapshots(groups, created.id);
        const sent = yield* groups.sendMessage({
          groupId: created.id,
          text: "@Reviewer check first, then @Architect confirm.",
        });
        expect(sent.enqueuedTurns.map((t) => t.botId)).toEqual([rev.id, arch.id]);

        // Drain until queue settles (both turns completed and no active/pending turns)
        const settled = yield* roomUpdates.pipe(
          Stream.filter(
            (snap) =>
              snap !== null &&
              snap.group.activeTurn === null &&
              snap.group.pendingQueue.length === 0 &&
              snap.messages.length >= 4,
          ),
          Stream.take(1),
          Stream.runHead,
        );
        expect(Option.isSome(settled)).toBe(true);
        const snap = Option.getOrThrow(settled)!;

        // Verify exact serial order & that Architect saw Reviewer's reply in delta context
        expect(executionOrder).toEqual([`${rev.id}:initial`, `${arch.id}:saw-prev`]);

        // Verify only 2 bot replies exist (Reviewer mentioning @Architect did NOT loop!)
        const botReplies = snap.messages.filter((m) => m.sender.kind === "bot");
        expect(botReplies).toHaveLength(2);
        expect(botReplies[0]?.sender.kind === "bot" && botReplies[0].sender.botId).toBe(rev.id);
        expect(botReplies[1]?.sender.kind === "bot" && botReplies[1].sender.botId).toBe(arch.id);

        // Verify isolated per-bot group threads & personal MEMORY.md prompt injection
        const revThread = botGroupThreadId(created.id, rev.id, 1);
        const archThread = botGroupThreadId(created.id, arch.id, 1);
        expect(isBotGroupThread(revThread)).toBe(true);
        expect(harness.threadsById.has(revThread)).toBe(true);
        expect(harness.threadsById.has(archThread)).toBe(true);
        expect(harness.threadsById.get(revThread)?.projectId).not.toBe(
          harness.threadsById.get(archThread)?.projectId,
        );

        const dir = (yield* ServerConfig.ServerConfig).baseDir + "/bots/" + arch.id;
        yield* fs.makeDirectory(dir, { recursive: true });
        const archPrompt = yield* prompt({
          threadId: archThread,
          ordinal: 1,
          providerThreadId: "pt-arch",
          latestCompactionItemId: null,
          mode: "inline",
        });
        expect(archPrompt).toContain("Release War Room");
        expect(archPrompt).toContain("MEMORY.md");
        expect(archPrompt).toContain("Default is silence");
        expect(archPrompt).toContain("Answer identity questions truthfully as an AI");
        expect(archPrompt).toContain("You are Architect.");
        expect(archPrompt).toContain("Do not run shell commands");
        expect(archPrompt).toContain("Do not execute Run steps");
        yield* promptMemory(
          dir,
          '!memory {"action":"remember","text":"Release on Friday","locked":true}',
          true,
        );
        const first = yield* prompt({
          threadId: archThread,
          ordinal: 1,
          providerThreadId: "pt-arch",
          latestCompactionItemId: null,
        });
        expect(first?.split("Release on Friday")).toHaveLength(2);
        expect(
          yield* prompt({
            threadId: archThread,
            ordinal: 2,
            providerThreadId: "pt-arch",
            latestCompactionItemId: null,
          }),
        ).toBeUndefined();
        expect(
          (yield* prompt({
            threadId: revThread,
            ordinal: 2,
            providerThreadId: "pt-rev",
            latestCompactionItemId: null,
          })) ?? "",
        ).not.toContain("Release on Friday");
        yield* fs.writeFileString(dir + "/MEMORY.md", "unverified replacement");
        yield* promptMemory(
          dir,
          "!memory " +
            JSON.stringify({
              action: "remember",
              text: "中".repeat(8000) + "tail",
              locked: true,
              constraint: true,
            }),
          true,
        );
        const longPrompt = yield* prompt({
          threadId: archThread,
          ordinal: 1,
          providerThreadId: "pt-arch",
          latestCompactionItemId: null,
        });
        expect(longPrompt).toContain("Memory truncated");
        expect(longPrompt).not.toContain("unverified replacement");
        expect(longPrompt).not.toContain("tail");

        // 4. Clear context bumps epoch & settles old threads; archive/unarchive toggles status
        const cleared = yield* groups.clearContext(created.id);
        expect(cleared.epoch).toBe(2);
        expect(cleared.members.every((m) => m.threadId === null)).toBe(true);
        expect(harness.threadsById.get(archThread)?.settled).toBe(true);

        const archived = yield* groups.archive(created.id);
        expect(archived.status).toBe("archived");
        const restored = yield* groups.unarchive(created.id);
        expect(restored.status).toBe("active");

        // 5. After clearContext, adding a new member does not replay epoch-1 history
        const third = yield* registry.create(makeBotInput("Third"), { kind: "user" });
        yield* registry.setEnabled(third.id, true);
        yield* groups.update({
          groupId: created.id,
          memberBotIds: [arch.id, rev.id, third.id],
        });
        const afterClearCount = (yield* groups.getRoom(created.id))!.messages.length;
        const roomAfterClear = subscribeRoomSnapshots(groups, created.id);
        yield* groups.sendMessage({
          groupId: created.id,
          text: "@Third fresh epoch check",
        });
        const settledAfterClear = yield* roomAfterClear.pipe(
          Stream.filter(
            (s) =>
              s !== null &&
              s.group.activeTurn === null &&
              s.group.pendingQueue.length === 0 &&
              s.messages.length >= afterClearCount + 2,
          ),
          Stream.take(1),
          Stream.runHead,
        );
        expect(Option.isSome(settledAfterClear)).toBe(true);
        const thirdThread = botGroupThreadId(created.id, third.id, 2);
        const thirdPrompts = harness.threadsById.get(thirdThread)?.prompts ?? [];
        expect(thirdPrompts).toHaveLength(1);
        expect(thirdPrompts[0]).toContain("fresh epoch check");
        expect(thirdPrompts[0]).not.toContain("Context note before we begin");
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "holds unseen drafts once and leaves changes during reconsideration for the next turn",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-held-" });
      const drafts = yield* Queue.unbounded<string>();
      const replies = yield* Queue.unbounded<string>();
      const holds = yield* Queue.unbounded<string>();
      const revisions = yield* Queue.unbounded<string>();
      const harness = makeTestHarness(baseDir, {
        replyFor: ({ prompt }) =>
          Effect.gen(function* () {
            yield* Queue.offer(drafts, prompt);
            return { status: "completed" as const, text: yield* Queue.take(replies) };
          }),
        reconsider: (prompt) => Effect.andThen(Queue.offer(holds, prompt), Queue.take(revisions)),
      });
      yield* Effect.gen(function* () {
        const registry = yield* Contract.BotRegistry;
        const groups = yield* Contract.BotGroups;
        const bot = yield* registry.create(
          { name: "Lee", from: { kind: "manual", prompt: "Release manager" } },
          { kind: "user" },
        );
        yield* registry.setEnabled(bot.id, true);
        const room = yield* groups.create({ name: "Release", memberBotIds: [bot.id] });
        const send = (text: string) => groups.sendMessage({ groupId: room.id, text });
        const settled = () =>
          subscribeRoomSnapshots(groups, room.id).pipe(
            Stream.filter((s) => s !== null && !s.group.activeTurn && !s.group.pendingQueue.length),
            Stream.runHead,
            Effect.map((opt) => Option.getOrThrow(opt)!.messages.map((m) => m.text)),
          );
        yield* send("@Lee version?");
        yield* Queue.take(drafts);
        yield* send("correction: 3");
        yield* Queue.offer(replies, "old draft");
        const firstHold = yield* Queue.take(holds);
        expect(firstHold).toContain("correction: 3");
        expect(firstHold).toContain("Release manager");
        expect(firstHold).toContain("MEMORY.md");
        const prompt = yield* ConversationPrompt.BotConversationPrompt;
        const initial = yield* prompt({
          threadId: harness.launchOrder[0]!.threadId,
          ordinal: 1,
          providerThreadId: null,
          latestCompactionItemId: null,
          mode: "inline",
        });
        expect(firstHold.startsWith(initial!)).toBe(true);
        yield* Queue.offer(revisions, "shipped 3");
        expect(yield* settled()).toEqual(["@Lee version?", "correction: 3", "shipped 3"]);
        yield* send("@Lee next?");
        yield* Queue.take(drafts);
        yield* send("correction: 4");
        yield* Queue.offer(replies, "old again");
        const hold = yield* Queue.take(holds);
        expect(hold).toContain("correction: 4");
        expect(hold).toContain("correction: 3");
        expect(hold).toContain("shipped 3");
        expect(hold).not.toContain("old draft");
        expect(hold.split('"newer":').at(-1)).not.toContain("correction: 3");
        yield* send("correction: 5");
        yield* Queue.offer(revisions, "stale revision");
        expect((yield* settled()).slice(3)).toEqual([
          "@Lee next?",
          "correction: 4",
          "correction: 5",
        ]);
        yield* send("@Lee confirm");
        expect(yield* Queue.take(drafts)).toContain("correction: 5");
        yield* Queue.offer(replies, "  @Lee confirm ");
        expect(yield* settled()).toHaveLength(7);
        yield* send("@Lee FYI");
        yield* Queue.take(drafts);
        yield* Queue.offer(replies, "[SILENT]");
        expect(yield* settled()).toHaveLength(8);
        expect(harness.launchOrder).toHaveLength(4);

        const sql = yield* BotDatabase.BotDatabase;
        for (const age of [599_999, 600_000]) {
          yield* send("@Lee update");
          yield* Queue.take(drafts);
          const at = DateTime.formatIso(yield* DateTime.now);
          yield* sql`INSERT INTO bot_group_messages(id, group_id, sender_kind, sender_bot_id, text, mentions_json, created_at)
            VALUES (${"result:" + age}, ${room.id}, 'bot', ${bot.id}, 'assignment result', '[]', ${at})`;
          yield* TestClock.adjust(age);
          yield* Queue.offer(replies, "follow-up");
          expect((yield* settled()).at(-1)).toBe(age < 600_000 ? "assignment result" : "follow-up");
        }
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("isolates launch failures, interrupts on timeout, and never reuses stale replies", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-groups-p1-test-" });
    const interrupted: Array<ThreadId> = [];
    let failNextLaunch = true;
    let timeoutNextWait = false;
    let emptyNextReply = false;
    let runSeq = 0;
    const threadsById = new Map<ThreadId, MockThreadState>();

    const projectsLayer = Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
      ensureBotHomeProject: (botId: BotId) =>
        Effect.succeed({
          projectId: ProjectId.make(`bot-home:${botId}`),
          workspaceRoot: `${baseDir}/bots/${botId}`,
          created: true,
        }),
    } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]);

    const launchLayer = Layer.succeed(ThreadLaunch.ThreadLaunchService, {
      launch: (input: ThreadLaunch.ThreadLaunchInput) =>
        Effect.gen(function* () {
          if (failNextLaunch) {
            failNextLaunch = false;
            return yield* Effect.fail({
              _tag: "SimulatedLaunchError",
              message: "Simulated launch failure",
            });
          }
          runSeq += 1;
          const runId = RunId.make(`run-${runSeq}`);
          const threadId = input.threadId!;
          const state: MockThreadState = {
            projectId: input.projectId,
            prompts: [input.initialMessage?.text ?? ""],
            messages: emptyNextReply
              ? []
              : [
                  {
                    id: MessageId.make(`asst-${runSeq}`),
                    role: "assistant",
                    runId,
                    text: `Reply ${runSeq}`,
                  },
                ],
            settled: false,
          };
          threadsById.set(threadId, state);
          return { threadId, projection: { runs: [{ id: runId }] }, resumed: false };
        }),
    } as unknown as ThreadLaunch.ThreadLaunchService["Service"]);

    const managementLayer = Layer.succeed(ThreadManagement.ThreadManagementService, {
      getThreadShell: (threadId: ThreadId) =>
        Effect.sync(() => {
          const state = threadsById.get(threadId);
          if (!state) return null;
          return {
            id: threadId,
            projectId: state.projectId,
            deletedAt: null,
            archivedAt: null,
            settledOverride: state.settled ? "settled" : null,
            activeRunId: RunId.make(`run-${runSeq}`),
            latestRunId: RunId.make(`run-${runSeq}`),
            lastError: null,
          } as unknown as OrchestrationV2ThreadShell;
        }),
      waitForThread: (input: { readonly threadId: ThreadId; readonly runId?: RunId }) =>
        Effect.sync(() => {
          if (timeoutNextWait) {
            timeoutNextWait = false;
            return { threadId: input.threadId, run: null, timedOut: true };
          }
          return {
            threadId: input.threadId,
            run: {
              id: input.runId ?? RunId.make(`run-${runSeq}`),
              status: "completed",
              completedAt: now,
            },
            timedOut: false,
          };
        }),
      getThreadProjection: (threadId: ThreadId) =>
        Effect.sync(() => ({ messages: threadsById.get(threadId)?.messages ?? [] })),
      dispatch: (command: {
        readonly type: string;
        readonly threadId?: ThreadId;
        readonly text?: string;
      }) =>
        Effect.sync(() => {
          if (command.type === "message.dispatch" && command.threadId) {
            const state = threadsById.get(command.threadId);
            if (state) {
              runSeq += 1;
              state.prompts.push(command.text ?? "");
              if (!emptyNextReply) {
                state.messages.push({
                  id: MessageId.make(`asst-${runSeq}`),
                  role: "assistant",
                  runId: RunId.make(`run-${runSeq}`),
                  text: `Reply ${runSeq}`,
                });
              }
            }
          }
          return {};
        }),
      interruptThread: (input: { readonly threadId: ThreadId }) =>
        Effect.sync(() => {
          interrupted.push(input.threadId);
          return { type: "interrupt_requested" };
        }),
    } as unknown as ThreadManagement.ThreadManagementService["Service"]);

    const providerRegistryLayer = Layer.succeed(ProviderInstanceRegistry, {
      getInstance: () =>
        Effect.succeed({
          id: ProviderInstanceId.make("codex"),
          driver: "codex",
          name: "Codex",
        }),
    } as unknown as ProviderInstanceRegistry["Service"]);

    const configLayer = ServerConfig.ServerConfig.layerTest(baseDir, {
      prefix: "t3-bot-groups-p1-",
    });
    const infraLayer = Layer.mergeAll(
      configLayer,
      ProcessRunner.layer,
      projectsLayer,
      providerRegistryLayer,
      launchLayer,
      managementLayer,
    ).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerRunReportsOff)),
    );
    const layer = Layer.mergeAll(Contract.layer, BotDatabase.layer).pipe(
      Layer.provideMerge(stsWiring(Layer.mergeAll(launchLayer, managementLayer, projectsLayer))),
      Layer.provideMerge(infraLayer),
    );

    yield* Effect.gen(function* () {
      const registry = yield* Contract.BotRegistry;
      const groups = yield* Contract.BotGroups;

      const makeBotInput = (name: string): CreateBotInput => ({
        name,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        from: { kind: "manual", prompt: `You are ${name}.` },
      });

      const botA = yield* registry.create(makeBotInput("Alpha"), { kind: "user" });
      const botB = yield* registry.create(makeBotInput("Beta"), { kind: "user" });
      yield* registry.setEnabled(botA.id, true);
      yield* registry.setEnabled(botB.id, true);

      const group = yield* groups.create({
        name: "Fault Room",
        memberBotIds: [botA.id, botB.id],
      });

      // 1. Alpha fails launch -> Beta still runs and replies!
      const updates1 = subscribeRoomSnapshots(groups, group.id);
      yield* groups.sendMessage({ groupId: group.id, text: "@Alpha fail then @Beta succeed" });
      const snap1 = Option.getOrThrow(
        yield* updates1.pipe(
          Stream.filter(
            (s) =>
              s !== null &&
              s.group.activeTurn === null &&
              s.group.pendingQueue.length === 0 &&
              s.messages.some((m) => m.sender.kind === "bot" && m.sender.botId === botB.id),
          ),
          Stream.take(1),
          Stream.runHead,
        ),
      )!;
      expect(snap1.messages.filter((m) => m.sender.kind === "bot")).toHaveLength(1);

      // 2. Second turn for Beta produces no assistant message -> must NOT reuse "Reply 1"
      emptyNextReply = true;
      const beforeCount2 = snap1.messages.length;
      const updates2 = subscribeRoomSnapshots(groups, group.id);
      yield* groups.sendMessage({ groupId: group.id, text: "@Beta silent turn" });
      const snap2 = Option.getOrThrow(
        yield* updates2.pipe(
          Stream.filter(
            (s) =>
              s !== null &&
              s.group.activeTurn === null &&
              s.group.pendingQueue.length === 0 &&
              s.messages.length >= beforeCount2 + 1,
          ),
          Stream.take(1),
          Stream.runHead,
        ),
      )!;
      expect(snap2.messages[snap2.messages.length - 1]?.text).toBe("@Beta silent turn");

      // 3. Timeout on Alpha must call interruptThread before advancing to Beta
      emptyNextReply = false;
      timeoutNextWait = true;
      const beforeCount3 = snap2.messages.length;
      const updates3 = subscribeRoomSnapshots(groups, group.id);
      yield* groups.sendMessage({ groupId: group.id, text: "@Alpha timeout then @Beta go" });
      yield* updates3.pipe(
        Stream.filter(
          (s) =>
            s !== null &&
            s.group.activeTurn === null &&
            s.group.pendingQueue.length === 0 &&
            s.messages.length >= beforeCount3 + 2,
        ),
        Stream.take(1),
        Stream.runHead,
      );
      expect(interrupted).toContain(botGroupThreadId(group.id, botA.id, 1));
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

const manual = { kind: "manual", by: "user" } as const;
const page = { limit: 10 };

// Legacy relay rows are read-only history in the product, so tests seed and mutate them
// with direct SQL exactly as a pre-retirement installation would have written them.
const seedLegacyRelay = Effect.fnUntraced(function* (
  groupId: string,
  coordinator: string,
  maxRounds: number,
) {
  const sql = yield* BotDatabase.BotDatabase;
  yield* sql`INSERT INTO bot_group_relay(group_id,coordinator,max_rounds) VALUES(${groupId},${coordinator},${maxRounds})`;
});
const grantBotControl = Effect.fnUntraced(function* (botId: string, granted = true) {
  const sql = yield* BotDatabase.BotDatabase;
  yield* sql`UPDATE bots SET can_manage_bots=${granted ? 1 : 0} WHERE id=${botId}`;
});
const readDispatchState = Effect.fnUntraced(function* (runId: string) {
  const sql = yield* BotDatabase.BotDatabase;
  const rows = yield* sql<{
    state: string;
  }>`SELECT state FROM bot_group_dispatch WHERE run_id=${runId}`;
  return rows[0]?.state;
});
const readRelayRow = Effect.fnUntraced(function* (groupId: string) {
  const sql = yield* BotDatabase.BotDatabase;
  const rows = yield* sql<{
    coordinator: string | null;
    max_rounds: number;
    used: number;
    paused: number;
    tripped: number;
    generation: number;
    revoked: number;
  }>`SELECT coordinator,max_rounds,used,paused,tripped,generation,revoked FROM bot_group_relay WHERE group_id=${groupId}`;
  return rows[0];
});
const setRelayPaused = Effect.fnUntraced(function* (groupId: string, paused: boolean) {
  const sql = yield* BotDatabase.BotDatabase;
  yield* sql`UPDATE bot_group_relay SET paused=${paused ? 1 : 0} WHERE group_id=${groupId}`;
});
const setRelayMaxRounds = Effect.fnUntraced(function* (groupId: string, maxRounds: number) {
  const sql = yield* BotDatabase.BotDatabase;
  yield* sql`UPDATE bot_group_relay SET max_rounds=${maxRounds} WHERE group_id=${groupId}`;
});
// Mirrors the retired reset relay action: a fresh generation abandons in-flight dispatches
// while the round budget and trip breaker clear.
const resetLegacyRelay = Effect.fnUntraced(function* (groupId: string) {
  const sql = yield* BotDatabase.BotDatabase;
  yield* sql`UPDATE bot_group_relay SET generation=generation+1,used=0,tripped=0 WHERE group_id=${groupId}`;
  yield* sql`UPDATE bot_group_turns SET status='cancelled' WHERE group_id=${groupId} AND status='queued' AND id IN (SELECT 'relay:'||run_id FROM bot_group_dispatch WHERE group_id=${groupId})`;
  yield* sql`UPDATE bot_group_dispatch SET state='closed' WHERE group_id=${groupId} AND state!='closed'`;
});
const decodeHistory = Schema.decodeUnknownEffect(BotDispatchHistory);
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-relay-" });
  const opened = yield* Queue.unbounded<ThreadId>();
  const {
    layer,
    launchOrder: launches,
    endThread,
    interrupted,
  } = makeTestHarness(baseDir, { opened });
  const open = Effect.fnUntraced(function* () {
    const scope = yield* Scope.make();
    const stop = Scope.close(scope, Exit.void);
    yield* Effect.addFinalizer(() => stop);
    const context = yield* Layer.buildWithScope(layer, scope);
    return { context, stop };
  });
  const { context, stop } = yield* open();
  return { context, stop, open, opened, launches, endThread, interrupted };
});
const withFixture = <A, E, R>(
  test: (harness: Effect.Success<typeof fixture>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const harness = yield* fixture;
    return yield* test(harness).pipe(Effect.provide(harness.context));
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

it.effect(
  "executes a coordinator snapshot once and limits automatic receipts to the active claim",
  () =>
    withFixture(({ launches }) =>
      Effect.gen(function* () {
        const registry = yield* Contract.BotRegistry;
        const groups = yield* Contract.BotGroups;
        const runs = yield* Contract.BotRunService;
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "claim-tools-" });
        const inspect = "plugin_weather_forecast";
        yield* fs.writeFileString(
          dir + "/template.json",
          JSON.stringify({
            id: "inspection",
            displayName: "Worker",
            allowedTopics: ["refresh.inbox"],
            credentialRefs: [],
            defaultSchedules: [],
            autoApprovedTools: [inspect, "refresh_bots"],
          }),
        );
        yield* fs.writeFileString(dir + "/prompt.md", "Inspect");
        yield* fs.writeFileString(dir + "/soul.md", "Worker");
        yield* (yield* Contract.TemplateLoader).importDir(dir);
        const [chief, worker, other] = yield* Effect.forEach(["Chief", "Worker", "Other"], (name) =>
          registry.create(
            {
              name,
              allowedTopics: ["refresh.inbox"],
              from:
                name === "Worker"
                  ? { kind: "template", templateId: "inspection" }
                  : { kind: "manual", prompt: name },
            },
            { kind: "user" },
          ),
        );
        if (!chief || !worker || !other) return yield* Effect.die("Missing fixture");
        for (const bot of [chief, worker, other]) yield* registry.setEnabled(bot.id, true);
        const room = yield* groups.create({
          name: "Release",
          memberBotIds: [chief.id, worker.id],
        });
        yield* seedLegacyRelay(room.id, chief.id, 1);
        const principal = yield* runs.trigger(chief.id, manual);
        const thread = principal.threadId!;
        const ask = {
          action: "trigger_bot",
          groupId: room.id,
          botId: worker.id,
          dispatchId: "first",
          input: "Review",
        } as const;
        expect((yield* groups.executeCoordinatorAction(thread, ask).pipe(Effect.flip))._tag).toBe(
          "BotValidationError",
        );
        yield* grantBotControl(chief.id);
        const repeat = (req: Parameters<typeof groups.executeCoordinatorAction>[1]) =>
          Effect.forEach(
            [1, 2],
            () => groups.executeCoordinatorAction(thread, req).pipe(Effect.result),
            { concurrency: 2 },
          );
        const results = yield* repeat(ask);
        expect(results.some((r) => r._tag === "Success")).toBe(true);
        const jobs = yield* runs.listForBot(worker.id, { limit: 10 });
        expect(jobs).toHaveLength(1);
        const job = jobs[0]!;
        expect(yield* groups.executeCoordinatorAction(thread, ask)).toEqual({ runId: job.id });
        expect((yield* readRelayRow(room.id))?.used).toBe(1);
        expect(launches.map((x) => x.runtimeMode)).toEqual(["auto", "approval-required"]);
        for (const action of ["runStart", "runFinish"]) {
          expect(isClaimToolApproved(job.threadId!, "refresh_bots", { action })).toBe(true);
          expect(
            isClaimToolApproved(job.threadId!, "refresh_bots", { action, runId: job.id }),
          ).toBe(true);
          expect(
            isClaimToolApproved(job.threadId!, "refresh_bots", { action, runId: principal.id }),
          ).toBe(false);
          expect(isClaimToolApproved(thread, "refresh_bots", { action })).toBe(false);
          expect(isClaimToolApproved(job.threadId!, "other", { action })).toBe(false);
        }
        expect(isClaimToolApproved(job.threadId!, "refresh_bots", { action: "emit" })).toBe(false);
        expect(isClaimToolApproved(job.threadId!, inspect, {})).toBe(true);
        expect(isClaimToolApproved(thread, inspect, {})).toBe(false);
        expect(
          isClaimToolApproved(job.threadId!, "refresh_bots", {
            action: "emit",
            topic: "refresh.inbox",
          }),
        ).toBe(true);
        expect(
          isClaimToolApproved(job.threadId!, "refresh_bots", {
            action: "emit",
            topic: "refresh.inbox",
            threadId: thread,
          }),
        ).toBe(false);
        const escalation = {
          action: "escalate_inbox",
          groupId: room.id,
          dedupeKey: "stall",
          payload: {
            title: "Review",
            detail: "Details",
            basis: "Three nudges",
            proposedAction: "Review",
          },
        } as const;
        const emitted = yield* repeat(escalation);
        const receipts = emitted.flatMap((r) =>
          r._tag === "Success" && "duplicate" in r.success ? [r.success] : [],
        );
        expect(receipts.map((r) => r.duplicate).sort()).toEqual([false, true]);
        expect(new Set(receipts.map((r) => r.message.id)).size).toBe(1);
        expect(
          (yield* groups.executeCoordinatorAction(job.threadId!, escalation).pipe(Effect.flip))
            ._tag,
        ).toBe("BotValidationError");
      }),
    ),
);
it.effect(
  "limits concurrent coordinator assignments, holds one return and rejects stale authority",
  () =>
    withFixture(({ endThread, launches, opened, interrupted }) =>
      Effect.gen(function* () {
        const registry = yield* Contract.BotRegistry;
        const groups = yield* Contract.BotGroups;
        const runs = yield* Contract.BotRunService;
        const [chief, worker, other] = yield* Effect.forEach(["Chief", "Worker", "Other"], (name) =>
          registry.create({ name, from: { kind: "manual", prompt: name } }, { kind: "user" }),
        );
        if (!chief || !worker || !other) return yield* Effect.die("Missing fixture");
        for (const bot of [chief, worker, other]) yield* registry.setEnabled(bot.id, true);
        const room = yield* groups.create({
          name: "Release",
          memberBotIds: [chief.id, worker.id],
        });
        yield* seedLegacyRelay(room.id, chief.id, 1);
        const principal = yield* runs.trigger(chief.id, manual);
        const thread = principal.threadId!;
        const ask = {
          action: "trigger_bot",
          groupId: room.id,
          botId: worker.id,
          dispatchId: "first",
          input: "Review",
        } as const;
        expect((yield* groups.control(thread, ask).pipe(Effect.flip))._tag).toBe(
          "BotValidationError",
        );
        yield* grantBotControl(chief.id);
        expect(yield* groups.control(thread, { action: "list_bots", groupId: room.id })).toEqual([
          { id: worker.id, name: "Worker", status: "enabled" },
        ]);
        for (const botId of [other.id, chief.id])
          expect((yield* groups.control(thread, { ...ask, botId }).pipe(Effect.flip))._tag).toBe(
            "BotValidationError",
          );
        const scope = yield* groups.dispatchReceipts(thread);
        expect(scope.groups[0]?.targets).toMatchObject([
          { botId: worker.id, complete: true, receipts: [], running: false },
        ]);
        const attempts = [ask, { ...ask, dispatchId: "second" }];
        const requests = yield* Effect.forEach(
          attempts,
          (req) => groups.control(thread, req).pipe(Effect.result),
          { concurrency: 2 },
        );
        const winners = attempts.filter((_, index) => requests[index]?._tag === "Success");
        expect(winners).toHaveLength(1);
        const winner = winners[0]!;
        const [run] = yield* runs.listForBot(worker.id, { limit: 10 });
        if (!run) return yield* Effect.die("No dispatch");
        expect(launches.map((x) => x.runtimeMode)).toEqual(["auto", "approval-required"]);
        expect(yield* groups.control(thread, winner)).toEqual({ runId: run.id });
        expect((yield* readRelayRow(room.id))?.used).toBe(1);
        expect((yield* groups.dispatchReceipts(thread)).groups[0]?.targets).toMatchObject([
          { running: true, receipts: [{ runId: run.id, dispatchId: winner.dispatchId }] },
        ]);
        const history = (groupId: string) =>
          groups.control(thread, {
            action: "list_runs",
            groupId,
            botId: worker.id,
            dispatchHistory: true,
          });
        const otherRoom = yield* groups.create({
          name: "Other team",
          memberBotIds: [chief.id, worker.id],
        });
        yield* seedLegacyRelay(otherRoom.id, chief.id, 1);
        expect(yield* history(otherRoom.id)).toEqual({
          groupId: otherRoom.id,
          botId: worker.id,
          complete: true,
          incompletenessCauses: [],
          receipts: [],
        });
        expect(yield* history(room.id)).toEqual({
          groupId: room.id,
          botId: worker.id,
          complete: true,
          incompletenessCauses: [],
          receipts: [
            {
              runId: run.id,
              dispatchId: winner.dispatchId,
              dispatchedAt: run.startedAt,
            },
          ],
        });
        const [observed] = yield* runs.diagnose(worker.id);
        expect(
          yield* groups.control(thread, {
            action: "list_runs",
            groupId: room.id,
            botId: worker.id,
          }),
        ).toEqual([observed]);
        expect(
          yield* groups.control(thread, {
            action: "repair_stuck_run",
            groupId: room.id,
            botId: worker.id,
            runId: run.id,
            observedRevision: observed!.observedRevision,
          }),
        ).toEqual({ repaired: false });
        yield* setRelayPaused(room.id, true);
        yield* runs.finish(run.id, "Review complete");
        yield* endThread(run.threadId!, "completed");
        yield* runs.awaitOutcome(run.id);
        yield* groups.onRunEnded(run.id);
        yield* groups.onRunEnded(run.id);
        const snapshot = yield* groups.getRoom(room.id);
        expect(snapshot?.messages.map((m) => m.text)).toEqual(["Review complete"]);
        expect(yield* readDispatchState(run.id)).toBe("pending");
        expect(launches).toHaveLength(2);
        yield* resetLegacyRelay(room.id);
        yield* setRelayPaused(room.id, false);
        yield* groups.onRunEnded(run.id);
        expect(launches).toHaveLength(2);
        yield* groups.control(thread, { ...ask, dispatchId: "third" });
        const [next] = (yield* runs.listForBot(worker.id, page)).filter((r) => r.id !== run.id);
        if (!next) return yield* Effect.die("Missing next run");
        yield* runs.finish(next.id, "Checked");
        yield* endThread(next.threadId!, "completed");
        const finished = yield* runs.awaitOutcome(next.id);
        const bus = yield* Contract.TopicBus;
        expect((yield* bus.readRunEnded(next.id))?.payload).toMatchObject({
          runId: next.id,
          botId: worker.id,
          outcome: finished.outcome,
          endedAt: finished.endedAt,
        });
        for (let i = 0; i < 3; i++) yield* Queue.take(opened);
        const returned = yield* Queue.take(opened);
        expect(isBotGroupThread(returned)).toBe(true);
        yield* groups.onRunEnded(next.id);
        expect(launches).toHaveLength(4);
        expect(launches.at(-1)?.prompt).toContain("Checked");
        expect(
          (yield* groups.control(thread, { ...ask, dispatchId: "fourth" }).pipe(Effect.flip))._tag,
        ).toBe("BotBusyError");
        yield* setRelayMaxRounds(room.id, 2);
        yield* groups.control(thread, { ...ask, dispatchId: "fourth" });
        const [stuck] = (yield* runs.listForBot(worker.id, page)).filter(
          (r) => r.outcome.status === "running",
        );
        if (!stuck) return yield* Effect.die("Expected running assignment");
        const before = (yield* runs.diagnose(worker.id)).find((r) => r.runId === stuck.id)!;
        yield* runs.start(stuck.id);
        yield* TestClock.adjust("60 minutes");
        const repair = (observedRevision: string) =>
          groups.control(thread, {
            action: "repair_stuck_run",
            groupId: room.id,
            botId: worker.id,
            runId: stuck.id,
            observedRevision,
          });
        expect(yield* repair(before!.observedRevision)).toEqual({ repaired: false });
        const after = (yield* runs.diagnose(worker.id)).find((r) => r.runId === stuck.id)!;
        expect(after.stuck).toBe(true);
        expect(yield* repair(after.observedRevision)).toEqual({ repaired: true });
        expect(yield* repair(after.observedRevision)).toEqual({ repaired: false });
        expect(interrupted).toEqual([stuck.threadId]);
        yield* groups.onRunEnded(stuck.id);
        yield* setRelayMaxRounds(room.id, 20);
        expect(yield* readRelayRow(room.id)).toMatchObject({ tripped: 1, used: 2 });
        expect(
          (yield* groups.control(thread, { ...ask, dispatchId: "fifth" }).pipe(Effect.flip))._tag,
        ).toBe("BotBusyError");
        const sql = yield* BotDatabase.BotDatabase;
        yield* sql`DELETE FROM bot_group_dispatch WHERE run_id=${run.id}`;
        expect(yield* history(room.id)).toMatchObject({
          complete: false,
          incompletenessCauses: ["missing_identity"],
        });
        expect(yield* history(otherRoom.id)).toMatchObject({
          complete: true,
          incompletenessCauses: [],
          receipts: [],
        });
        yield* sql`UPDATE bot_runs SET trigger_json=json_remove(trigger_json,'$.dispatchGroupId')
          WHERE id=${run.id}`;
        expect(yield* history(room.id)).toMatchObject({ complete: false });
        expect(
          (yield* groups.dispatchReceipts(thread)).groups.find((g) => g.groupId === room.id)
            ?.targets[0]?.complete,
        ).toBe(false);
        yield* grantBotControl(chief.id, false);
        expect((yield* groups.dispatchReceipts(thread).pipe(Effect.flip))._tag).toBe(
          "BotValidationError",
        );
        expect((yield* history(room.id).pipe(Effect.flip))._tag).toBe("BotValidationError");
        expect(
          (yield* groups
            .control(thread, { action: "list_runs", botId: worker.id, groupId: room.id })
            .pipe(Effect.flip))._tag,
        ).toBe("BotValidationError");
      }),
    ),
);

it.effect("recovers a paused assignment after restart and enforces the twentieth round", () =>
  withFixture(({ open, stop, opened, endThread, launches }) =>
    Effect.gen(function* () {
      const registry = yield* Contract.BotRegistry;
      const groups = yield* Contract.BotGroups;
      const runs = yield* Contract.BotRunService;
      const chief = yield* registry.create(
        { name: "Lead", from: { kind: "manual", prompt: "Review" } },
        { kind: "user" },
      );
      const worker = yield* registry.create(
        { name: "Writer", from: { kind: "manual", prompt: "Write" } },
        { kind: "user" },
      );
      yield* registry.setEnabled(chief.id, true);
      yield* registry.setEnabled(worker.id, true);
      yield* registry.update(worker.id, { maxRunsPerHour: 200 });
      yield* grantBotControl(chief.id);
      const room = yield* groups.create({
        name: "Relay",
        memberBotIds: [chief.id, worker.id],
      });
      yield* seedLegacyRelay(room.id, chief.id, 20);
      const principal = yield* runs.trigger(chief.id, manual);
      const thread = yield* Queue.take(opened);
      expect(thread).toBe(principal.threadId);
      const assign = (round: number) =>
        ({
          action: "trigger_bot",
          groupId: room.id,
          botId: worker.id,
          dispatchId: String(round),
          input: "Review",
        }) as const;
      yield* groups.control(thread, assign(0));
      const [prior] = yield* runs.listForBot(worker.id, page);
      yield* resetLegacyRelay(room.id);
      yield* runs.finish(prior!.id, "Before reset");
      yield* endThread(yield* Queue.take(opened), "completed");
      yield* runs.awaitOutcome(prior!.id);
      yield* TestClock.adjust("1 second");
      yield* groups.control(thread, assign(1));
      yield* setRelayPaused(room.id, true);
      const [first] = yield* runs.listForBot(worker.id, page);
      yield* runs.finish(first!.id, "First");
      yield* endThread(yield* Queue.take(opened), "completed");
      yield* runs.awaitOutcome(first!.id);
      yield* stop;
      const restarted = yield* open();
      yield* Effect.gen(function* () {
        const recovered = yield* Contract.BotGroups;
        const service = yield* Contract.BotRunService;
        expect(yield* readRelayRow(room.id)).toMatchObject({ paused: 1, used: 1 });
        expect(yield* readDispatchState(first!.id)).toBe("pending");
        yield* setRelayPaused(room.id, false);
        yield* recovered.onRunEnded(first!.id);
        const history = {
          action: "list_runs",
          groupId: room.id,
          botId: worker.id,
          dispatchHistory: true,
        } as const;
        for (let round = 2; round <= 21; round++) {
          const caller = yield* Queue.take(opened);
          expect(isBotGroupThread(caller)).toBe(true);
          const active = yield* subscribeRoomSnapshots(recovered, room.id).pipe(
            Stream.filter((r) => r?.group.activeTurn?.threadId === caller),
            Stream.runHead,
          );
          expect(active._tag).toBe("Some");
          if (round === 2) {
            expect(yield* recovered.control(caller, history)).toEqual({
              groupId: room.id,
              botId: worker.id,
              complete: true,
              incompletenessCauses: [],
              receipts: [
                { runId: first!.id, dispatchId: "1", dispatchedAt: first!.startedAt },
                { runId: prior!.id, dispatchId: "0", dispatchedAt: prior!.startedAt },
              ],
            });
          }
          if (round === 21) {
            const result = yield* decodeHistory(yield* recovered.control(caller, history));
            expect(result.receipts.map((receipt) => receipt.dispatchId)).toEqual(
              Array.from({ length: 20 }, (_, i) => String(20 - i)),
            );
            expect(result.complete).toBe(false);
            expect(result.incompletenessCauses).toEqual(["truncated"]);
            expect((yield* recovered.control(caller, assign(round)).pipe(Effect.flip))._tag).toBe(
              "BotBusyError",
            );
            break;
          }
          yield* recovered.control(caller, assign(round));
          const work = yield* Queue.take(opened);
          const [run] = yield* service
            .listRunning()
            .pipe(Effect.map((rows) => rows.filter((r) => r.botId === worker.id)));
          yield* service.finish(run!.id, "Reviewed");
          yield* endThread(work, "completed");
          yield* service.awaitOutcome(run!.id);

          yield* endThread(caller, "completed");
        }
        expect((yield* readRelayRow(room.id))?.used).toBe(20);
        expect(launches).toHaveLength(42);
      }).pipe(Effect.provide(restarted.context));
    }),
  ),
);

it.effect(
  "returns a group assignment only once even when its owner subscribes to run completion",
  () =>
    withFixture(({ opened, endThread, launches }) =>
      Effect.gen(function* () {
        const registry = yield* Contract.BotRegistry,
          groups = yield* Contract.BotGroups,
          runs = yield* Contract.BotRunService;
        const create = (name: string) =>
          registry.create({ name, from: { kind: "manual", prompt: name } }, { kind: "user" });
        const chief = yield* create("Lead"),
          worker = yield* create("Reviewer");
        yield* registry.update(chief.id, {
          topicSubscriptions: [{ topic: "refresh.bot.run.ended", sourceBotId: worker.id }],
        });
        for (const bot of [chief, worker]) yield* registry.setEnabled(bot.id, true);
        const group = yield* groups.create({
          name: "Release",
          memberBotIds: [chief.id, worker.id],
        });
        yield* seedLegacyRelay(group.id, chief.id, 1);
        yield* grantBotControl(chief.id);
        yield* groups.sendMessage({ groupId: group.id, text: "@Lead verify" });
        const caller = yield* Queue.take(opened);
        yield* subscribeRoomSnapshots(groups, group.id).pipe(
          Stream.filter((r) => r?.group.activeTurn?.threadId === caller),
          Stream.runHead,
        );
        yield* groups.control(caller, {
          action: "trigger_bot",
          groupId: group.id,
          botId: worker.id,
          dispatchId: "one",
          input: "verify",
        });
        yield* endThread(caller, "completed");
        const work = yield* Queue.take(opened);
        const [task] = yield* runs.listForBot(worker.id, page);
        yield* runs.finish(task!.id, "verified");
        yield* endThread(work, "completed");
        expect(yield* Queue.take(opened)).toBe(caller);
        expect(launches.at(-1)?.prompt).toContain("verified");
        yield* endThread(caller, "completed");
        yield* TestClock.adjust("2 seconds");
        expect(yield* runs.listForBot(chief.id, page)).toHaveLength(0);
        const outside = yield* runs.trigger(worker.id, manual);
        expect(yield* Queue.take(opened)).toBe(outside.threadId);
        yield* runs.finish(outside.id, "independent");
        yield* endThread(outside.threadId!, "completed");
        yield* runs.awaitOutcome(outside.id);
        yield* TestClock.adjust("1 second");
        const topicThread = yield* Queue.take(opened);
        expect(yield* runs.listForBot(chief.id, page)).toMatchObject([
          { threadId: topicThread, trigger: { kind: "topic" } },
        ]);
      }),
    ),
);

it.effect(
  "S7 dispatch history distinguishes truncation, missing identity, removed and deleted targets in incompleteness causes",
  () =>
    withFixture(({ open, stop, opened }) =>
      Effect.gen(function* () {
        const registry = yield* Contract.BotRegistry;
        const groups = yield* Contract.BotGroups;
        const runs = yield* Contract.BotRunService;
        const sql = yield* BotDatabase.BotDatabase;
        const chief = yield* registry.create(
          { name: "Lead", from: { kind: "manual", prompt: "Review" } },
          { kind: "user" },
        );
        const worker = yield* registry.create(
          { name: "Writer", from: { kind: "manual", prompt: "Write" } },
          { kind: "user" },
        );
        const other = yield* registry.create(
          { name: "Gone", from: { kind: "manual", prompt: "Gone" } },
          { kind: "user" },
        );
        for (const bot of [chief, worker, other]) yield* registry.setEnabled(bot.id, true);
        yield* grantBotControl(chief.id);
        const room = yield* groups.create({
          name: "Causes",
          memberBotIds: [chief.id, worker.id, other.id],
        });
        yield* seedLegacyRelay(room.id, chief.id, 20);
        const principal = yield* runs.trigger(chief.id, manual);
        yield* Queue.take(opened);
        const thread = principal.threadId!;
        const readHistory = (target: typeof worker.id) =>
          groups.control(thread, {
            action: "list_runs",
            groupId: room.id,
            botId: target,
            dispatchHistory: true,
          });
        const targets = Effect.map(
          groups.dispatchReceipts(thread),
          (scope) => scope.groups.find((g) => g.groupId === room.id)?.targets,
        );

        expect(yield* readHistory(worker.id)).toMatchObject({
          complete: true,
          incompletenessCauses: [],
          receipts: [],
        });

        const startedAt = (slot: number) =>
          IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(1765900000000 + slot * 60000)));
        for (let slot = 0; slot < 21; slot++) {
          yield* sql`INSERT INTO bot_runs(id,bot_id,trigger_json,started_at,status)
            VALUES(${`causes-run-${slot}`},${worker.id},${JSON.stringify({ kind: "agent", dispatchGroupId: room.id })},${startedAt(slot)},'succeeded')`;
          yield* sql`INSERT INTO bot_group_dispatch(group_id,generation,dispatch_id,run_id,coordinator,target,state)
            VALUES(${room.id},0,${String(slot)},${`causes-run-${slot}`},${chief.id},${worker.id},'closed')`;
        }
        expect(yield* readHistory(worker.id)).toMatchObject({
          complete: false,
          incompletenessCauses: ["truncated"],
        });
        expect(yield* targets).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              botId: worker.id,
              complete: false,
              incompletenessCauses: ["truncated"],
            }),
            expect.objectContaining({ botId: other.id, complete: true, incompletenessCauses: [] }),
          ]),
        );

        yield* sql`DELETE FROM bot_group_dispatch WHERE run_id='causes-run-5'`;
        expect(yield* readHistory(worker.id)).toMatchObject({
          complete: false,
          incompletenessCauses: ["truncated", "missing_identity"],
        });

        // A group-level cause needs a dispatch row pointing at the removed/deleted target.
        yield* sql`INSERT INTO bot_runs(id,bot_id,trigger_json,started_at,status)
          VALUES('causes-other-run',${other.id},${JSON.stringify({ kind: "agent", dispatchGroupId: room.id })},${startedAt(21)},'succeeded')`;
        yield* sql`INSERT INTO bot_group_dispatch(group_id,generation,dispatch_id,run_id,coordinator,target,state)
          VALUES(${room.id},0,'21','causes-other-run',${chief.id},${other.id},'closed')`;
        yield* sql`DELETE FROM bot_group_members WHERE group_id=${room.id} AND bot_id=${other.id}`;
        expect(yield* targets).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              botId: worker.id,
              complete: false,
              incompletenessCauses: ["truncated", "missing_identity", "target_removed"],
            }),
          ]),
        );

        yield* sql`UPDATE bots SET status='deleted' WHERE id=${other.id}`;
        const withDeleted = yield* targets;
        expect(withDeleted).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              botId: worker.id,
              complete: false,
              incompletenessCauses: [
                "truncated",
                "missing_identity",
                "target_removed",
                "target_deleted",
              ],
            }),
          ]),
        );
        expect(withDeleted?.map((target) => target.botId)).toEqual([worker.id]);

        // The complete snapshot is durable state, so a service restart reads back the same causes.
        yield* stop;
        const restarted = yield* open();
        const replayed = yield* Effect.gen(function* () {
          const recovered = yield* Contract.BotGroups;
          const scope = yield* recovered.dispatchReceipts(thread);
          const targets = scope.groups.find((g) => g.groupId === room.id)?.targets;
          const perMember = yield* recovered.control(thread, {
            action: "list_runs",
            groupId: room.id,
            botId: worker.id,
            dispatchHistory: true,
          });
          return { targets, perMember };
        }).pipe(Effect.provide(restarted.context));
        expect(replayed.perMember).toMatchObject({
          complete: false,
          incompletenessCauses: ["truncated", "missing_identity"],
        });
        expect(replayed.targets).toMatchObject(withDeleted ?? []);
      }),
    ),
);

it.effect(
  "batches list into 3 SQLite queries and fans out one shared refresh across concurrent subscribers",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-groups-batch-" });
      const harness = makeTestHarness(baseDir);

      yield* Effect.gen(function* () {
        const rawSql = yield* BotDatabase.BotDatabase;
        const registry = yield* Contract.BotRegistry;
        const runs = yield* Contract.BotRunService;
        const bus = yield* Contract.TopicBus;

        const recordedQueries: Array<{ readonly sql: string; readonly rowCount: number }> = [];
        let recording = false;

        const countedSql = new Proxy(rawSql, {
          apply(target, thisArg, argArray) {
            const strings = argArray[0] as TemplateStringsArray;
            const sqlText = strings.join("?").replace(/\s+/g, " ").trim();
            const statement = Reflect.apply(target, thisArg, argArray) as Effect.Effect<
              ReadonlyArray<unknown>,
              SqlError.SqlError
            >;
            if (!recording) return statement;
            return statement.pipe(
              Effect.tap((rows) =>
                Effect.sync(() => {
                  recordedQueries.push({
                    sql: sqlText,
                    rowCount: Array.isArray(rows) ? rows.length : 0,
                  });
                }),
              ),
            );
          },
        });

        const groups = yield* makeBotGroups(runs, bus).pipe(
          Effect.provideService(BotDatabase.BotDatabase, countedSql),
        );

        const chief = yield* registry.create(
          { name: "Chief", from: { kind: "manual", prompt: "Chief" } },
          { kind: "user" },
        );
        const worker = yield* registry.create(
          { name: "Worker", from: { kind: "manual", prompt: "Worker" } },
          { kind: "user" },
        );
        yield* registry.setEnabled(chief.id, true);
        yield* registry.setEnabled(worker.id, true);

        const createdIds: Array<BotGroupId> = [];
        for (let i = 0; i < 25; i++) {
          const group = yield* groups.create({
            name: `Group ${String(i).padStart(2, "0")}`,
            memberBotIds: i % 2 === 0 ? [chief.id, worker.id] : [worker.id],
          });
          if (i === 0) {
            yield* rawSql`INSERT INTO bot_group_relay(group_id,coordinator,max_rounds,used) VALUES(${group.id},${chief.id},3,1)`;
          }
          if (i === 1) {
            yield* groups.archive(group.id);
          }
          createdIds.push(group.id);
        }

        // Verify list() runs exactly 3 SQLite queries for N = 25 groups and matches getRoom().group.
        recordedQueries.length = 0;
        recording = true;
        const listed = yield* groups.list();
        recording = false;

        expect(listed).toHaveLength(25);
        expect(recordedQueries).toHaveLength(3);

        for (const id of [createdIds[0]!, createdIds[1]!, createdIds[2]!]) {
          const fromList = listed.find((group) => group.id === id);
          const fromRoom = yield* groups.getRoom(id);
          expect(fromList).toEqual(fromRoom?.group);
        }

        // Subscribe C = 5 concurrent clients and wait until all 5 have received their initial snapshot.
        const initialReady = yield* Queue.unbounded<void>();
        const updatedQueues = yield* Effect.all(
          Array.from({ length: 5 }, () => Queue.unbounded<ReadonlyArray<BotGroup>>()),
        );
        const subscriberFibers = yield* Effect.forEach(updatedQueues, (queue) =>
          groups.subscribe().pipe(
            Stream.zipWithIndex,
            Stream.runForEach(([snapshot, index]) =>
              index === 0 ? Queue.offer(initialReady, undefined) : Queue.offer(queue, snapshot),
            ),
            Effect.forkScoped,
          ),
        );
        for (let i = 0; i < 5; i++) {
          yield* Queue.take(initialReady);
        }

        // Trigger a single notify via sendMessage (no @mentions) and count only SELECT queries from the fan-out.
        const targetGroupId = createdIds[2]!;
        yield* groups.sendMessage({ groupId: targetGroupId, text: "warmup" });
        for (const queue of updatedQueues) {
          yield* Queue.take(queue);
        }

        recordedQueries.length = 0;
        recording = true;
        yield* groups.update({ groupId: targetGroupId, name: "Group 02 Updated" });
        const receivedByClients = yield* Effect.forEach(updatedQueues, (queue) =>
          Queue.take(queue),
        );
        recording = false;

        for (const fiber of subscriberFibers) {
          yield* Fiber.interrupt(fiber);
        }

        // Every client received the updated shared snapshot.
        for (const snapshot of receivedByClients) {
          expect(snapshot).toHaveLength(25);
          expect(snapshot.find((g) => g.id === targetGroupId)?.name).toBe("Group 02 Updated");
        }

        // List fan-out queries: only 1 batched list() (3 queries) ran for all 5 subscribers,
        // NOT 5 * (1 + 4 * 25) = 505 queries.
        const fanoutListQueries = recordedQueries.filter(
          (entry) =>
            entry.sql.includes(
              "FROM bot_groups g LEFT JOIN bot_group_relay r ON r.group_id = g.id ORDER BY",
            ) ||
            entry.sql.includes("FROM bot_group_members ORDER BY") ||
            entry.sql.includes(
              "FROM bot_group_turns WHERE status IN ('running', 'queued') ORDER BY",
            ),
        );
        expect(fanoutListQueries).toHaveLength(3);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "streams only newly appended messages on subscribeRoom after initial snapshot for M = 200 messages",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-groups-delta-" });
      const harness = makeTestHarness(baseDir);

      yield* Effect.gen(function* () {
        const rawSql = yield* BotDatabase.BotDatabase;
        const registry = yield* Contract.BotRegistry;
        const runs = yield* Contract.BotRunService;
        const bus = yield* Contract.TopicBus;

        const messageQueries: Array<{ readonly sql: string; readonly rowCount: number }> = [];
        let recording = false;

        const countedSql = new Proxy(rawSql, {
          apply(target, thisArg, argArray) {
            const strings = argArray[0] as TemplateStringsArray;
            const sqlText = strings.join("?").replace(/\s+/g, " ").trim();
            const statement = Reflect.apply(target, thisArg, argArray) as Effect.Effect<
              ReadonlyArray<unknown>,
              SqlError.SqlError
            >;
            if (!recording || !sqlText.includes("FROM bot_group_messages")) return statement;
            return statement.pipe(
              Effect.tap((rows) =>
                Effect.sync(() => {
                  messageQueries.push({
                    sql: sqlText,
                    rowCount: Array.isArray(rows) ? rows.length : 0,
                  });
                }),
              ),
            );
          },
        });

        const groups = yield* makeBotGroups(runs, bus).pipe(
          Effect.provideService(BotDatabase.BotDatabase, countedSql),
        );

        const worker = yield* registry.create(
          { name: "Worker", from: { kind: "manual", prompt: "Worker" } },
          { kind: "user" },
        );
        yield* registry.setEnabled(worker.id, true);
        const room = yield* groups.create({ name: "Long Room", memberBotIds: [worker.id] });

        for (let i = 1; i <= 200; i++) {
          yield* groups.sendMessage({ groupId: room.id, text: `History message ${i}` });
        }

        const events = yield* Queue.unbounded<BotGroupRoomStreamEvent>();
        const fiber = yield* groups.subscribeRoom(room.id).pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );

        const initialEvent = yield* Queue.take(events);
        expect(initialEvent.kind).toBe("snapshot");
        if (initialEvent.kind !== "snapshot" || initialEvent.snapshot === null) {
          throw new Error("Expected non-null initial snapshot");
        }
        expect(initialEvent.snapshot.messages).toHaveLength(200);
        const lastInitialSeq = initialEvent.snapshot.messages.at(-1)!.seq;

        messageQueries.length = 0;
        recording = true;
        yield* groups.sendMessage({ groupId: room.id, text: "Message 201" });
        const deltaEvent = yield* Queue.take(events);
        recording = false;

        yield* Fiber.interrupt(fiber);

        expect(deltaEvent.kind).toBe("delta");
        if (deltaEvent.kind !== "delta") {
          throw new Error("Expected delta event");
        }
        expect(deltaEvent.appendedMessages).toHaveLength(1);
        expect(deltaEvent.appendedMessages[0]?.text).toBe("Message 201");
        expect(deltaEvent.appendedMessages[0]?.seq).toBeGreaterThan(lastInitialSeq);
        expect(messageQueries).toHaveLength(1);
        expect(messageQueries[0]?.sql).toContain("seq >");
        expect(messageQueries[0]?.rowCount).toBe(1);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("uses each Bot's configured runtimeMode when launching group member threads", () =>
  withFixture(({ launches, opened }) =>
    Effect.gen(function* () {
      const registry = yield* Contract.BotRegistry;
      const groups = yield* Contract.BotGroups;
      const bot = yield* registry.create(
        { name: "AutoBot", from: { kind: "manual", prompt: "Help in group" } },
        { kind: "user" },
      );
      yield* registry.update(bot.id, { runtimeMode: "full-access" });
      yield* registry.setEnabled(bot.id, true);
      const room = yield* groups.create({ name: "Ops Room", memberBotIds: [bot.id] });
      yield* groups.sendMessage({ groupId: room.id, text: "@AutoBot run check" });
      yield* Queue.take(opened);
      expect(launches.at(-1)?.runtimeMode).toBe("full-access");
    }),
  ),
);

it.effect("creates and renames pure chatroom groups and projects legacy relay rows read-only", () =>
  withFixture(() =>
    Effect.gen(function* () {
      const registry = yield* Contract.BotRegistry;
      const groups = yield* Contract.BotGroups;
      const sql = yield* BotDatabase.BotDatabase;
      const create = (name: string) =>
        registry.create({ name, from: { kind: "manual", prompt: name } }, { kind: "user" });
      const chief = yield* create("Lead");
      const worker = yield* create("Reviewer");
      for (const bot of [chief, worker]) yield* registry.setEnabled(bot.id, true);

      const room = yield* groups.create({ name: "Room", memberBotIds: [chief.id, worker.id] });
      expect([...room.memberBotIds].sort()).toEqual([chief.id, worker.id].sort());
      expect(room.legacyRelay).toBeUndefined();
      const renamed = yield* groups.update({ groupId: room.id, name: "Renamed Room" });
      expect(renamed.name).toBe("Renamed Room");
      expect(renamed.legacyRelay).toBeUndefined();

      yield* sql`INSERT INTO bot_group_relay(group_id,coordinator,max_rounds,used) VALUES(${room.id},${chief.id},7,3)`;
      const projected = yield* groups.getRoom(room.id);
      expect(projected?.group.legacyRelay).toEqual({
        coordinatorBotId: chief.id,
      });
      // Rows without a coordinator never formed a legacy relay.
      yield* sql`UPDATE bot_group_relay SET coordinator=NULL WHERE group_id=${room.id}`;
      expect((yield* groups.getRoom(room.id))?.group.legacyRelay).toBeUndefined();
    }),
  ),
);

it.effect("explicit revocation retires the legacy relay authority and is idempotent", () =>
  withFixture(({ opened, endThread }) =>
    Effect.gen(function* () {
      const registry = yield* Contract.BotRegistry;
      const groups = yield* Contract.BotGroups;
      const runs = yield* Contract.BotRunService;
      const sql = yield* BotDatabase.BotDatabase;
      const chief = yield* registry.create(
        { name: "Lead", from: { kind: "manual", prompt: "Review" } },
        { kind: "user" },
      );
      const worker = yield* registry.create(
        { name: "Writer", from: { kind: "manual", prompt: "Write" } },
        { kind: "user" },
      );
      yield* registry.setEnabled(chief.id, true);
      yield* registry.setEnabled(worker.id, true);
      yield* grantBotControl(chief.id);
      const room = yield* groups.create({
        name: "Relay",
        memberBotIds: [chief.id, worker.id],
      });
      yield* seedLegacyRelay(room.id, chief.id, 5);
      const principal = yield* runs.trigger(chief.id, manual);
      const thread = yield* Queue.take(opened);
      expect(thread).toBe(principal.threadId);
      yield* groups.control(thread, {
        action: "trigger_bot",
        groupId: room.id,
        botId: worker.id,
        dispatchId: "one",
        input: "Review",
      });
      const [dispatched] = yield* runs.listForBot(worker.id, page);

      const revoked = yield* groups.revokeLegacyRelay(room.id);
      expect(revoked.legacyRelay).toBeUndefined();
      const relayRow = yield* readRelayRow(room.id);
      expect(relayRow).toMatchObject({ revoked: 1, generation: 1 });
      expect(yield* readDispatchState(dispatched!.id)).toBe("closed");

      // Revocation is a one-way but idempotent operation.
      const again = yield* groups.revokeLegacyRelay(room.id);
      expect((yield* readRelayRow(room.id))?.generation).toBe(1);
      expect(again.id).toBe(room.id);

      // The retired relay authorizes nothing: dispatch, evidence reads, and return turns
      // all fail closed while accepted work remains readable.
      expect(
        (yield* groups
          .control(thread, {
            action: "trigger_bot",
            groupId: room.id,
            botId: worker.id,
            dispatchId: "two",
            input: "Review",
          })
          .pipe(Effect.flip))._tag,
      ).toBe("BotValidationError");
      expect(
        (yield* groups
          .control(thread, {
            action: "list_runs",
            botId: worker.id,
            groupId: room.id,
          })
          .pipe(Effect.flip))._tag,
      ).toBe("BotValidationError");
      yield* runs.finish(dispatched!.id, "done");
      yield* endThread(yield* Queue.take(opened), "completed");
      yield* runs.awaitOutcome(dispatched!.id);
      yield* TestClock.adjust("1 second");
      const [queuedTurn] = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM bot_group_turns
        WHERE group_id=${room.id} AND id LIKE 'relay:%' AND status='queued'
      `.pipe(Effect.orDie);
      expect(queuedTurn?.count).toBe(0);
    }),
  ),
);

it.effect("a queued relay return is cancelled when the coordinator loses bot management", () =>
  withFixture(({ opened, endThread }) =>
    Effect.gen(function* () {
      const registry = yield* Contract.BotRegistry;
      const groups = yield* Contract.BotGroups;
      const sql = yield* BotDatabase.BotDatabase;
      const chief = yield* registry.create(
        { name: "Lead", from: { kind: "manual", prompt: "Review" } },
        { kind: "user" },
      );
      const worker = yield* registry.create(
        { name: "Writer", from: { kind: "manual", prompt: "Write" } },
        { kind: "user" },
      );
      yield* registry.setEnabled(chief.id, true);
      yield* registry.setEnabled(worker.id, true);
      yield* grantBotControl(chief.id);
      const room = yield* groups.create({
        name: "Relay",
        memberBotIds: [chief.id, worker.id],
      });
      yield* seedLegacyRelay(room.id, chief.id, 5);
      const at = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
      // A dispatched run already finished and the return turn is queued but not yet
      // claimed: claim validation, not the queue-time authorization, is the gate under
      // test. Rows are seeded directly so the drain cannot race the grant removal.
      yield* sql`INSERT INTO bot_runs(id,bot_id,trigger_json,started_at,status)
        VALUES('relay-dispatch-run',${worker.id},${JSON.stringify({
          kind: "group_dispatch",
          groupId: room.id,
          by: chief.id,
        })},${at},'succeeded')`.pipe(Effect.orDie);
      yield* sql`INSERT INTO bot_group_dispatch(group_id,generation,dispatch_id,run_id,coordinator,target,state)
        VALUES(${room.id},0,'d1','relay-dispatch-run',${chief.id},${worker.id},'queued')`.pipe(
        Effect.orDie,
      );
      yield* sql`INSERT INTO bot_group_turns(id,group_id,bot_id,source_message_id,status,position,created_at)
        VALUES('relay:relay-dispatch-run',${room.id},${chief.id},'msg-1','queued',1,${at})`.pipe(
        Effect.orDie,
      );

      // The grant is removed after queueing. Starting the drain claims the return turn,
      // which must fail validation: the turn is cancelled, the dispatch closes, and the
      // coordinator is never launched. The worker mention turn is claimed after it in
      // position order, so its launch is the synchronization point.
      yield* grantBotControl(chief.id, false);
      yield* groups.sendMessage({ groupId: room.id, text: `@${worker.name} wake` });
      yield* endThread(yield* Queue.take(opened), "completed");
      const [turn] = yield* sql<{ status: string }>`
        SELECT status FROM bot_group_turns WHERE id='relay:relay-dispatch-run'
      `.pipe(Effect.orDie);
      expect(turn?.status).toBe("cancelled");
      const [dispatch] = yield* sql<{ state: string }>`
        SELECT state FROM bot_group_dispatch WHERE run_id='relay-dispatch-run'
      `.pipe(Effect.orDie);
      expect(dispatch?.state).toBe("closed");
    }),
  ),
);

it.effect("relay dispatch denial and CEO evidence authority share the management grant", () =>
  withFixture(() =>
    Effect.gen(function* () {
      const registry = yield* Contract.BotRegistry;
      const groups = yield* Contract.BotGroups;
      const runs = yield* Contract.BotRunService;
      const sql = yield* BotDatabase.BotDatabase;
      const chief = yield* registry.create(
        { name: "Lead", from: { kind: "manual", prompt: "Review" } },
        { kind: "user" },
      );
      const worker = yield* registry.create(
        { name: "Writer", from: { kind: "manual", prompt: "Write" } },
        { kind: "user" },
      );
      yield* registry.setEnabled(chief.id, true);
      yield* registry.setEnabled(worker.id, true);
      const room = yield* groups.create({
        name: "Relay",
        memberBotIds: [chief.id, worker.id],
      });
      yield* seedLegacyRelay(room.id, chief.id, 5);
      yield* grantBotControl(chief.id);
      const projections = {
        latestAssistantMessageAt: (_threadId: ThreadId) => Effect.succeed(null),
        latestAssistantMessageAtForThreads: (_threadIds: ReadonlyArray<ThreadId>) =>
          Effect.succeed(null),
      } as unknown as ProjectionStoreV2["Service"];
      const evidence = makeCeoEvidence(sql, projections, () => Effect.succeed(false));
      const openedAt = IsoDateTime.make(yield* DateTime.now.pipe(Effect.map(DateTime.formatIso)));

      // Without the grant both surfaces fail closed; the legacy work row exists either way.
      yield* sql`INSERT INTO bot_commitment_coordinator_work (group_id, subject_id, opened_at, target, adopted_by)
        VALUES (${room.id}, 'subject', ${openedAt}, ${worker.id}, ${chief.id})`.pipe(Effect.orDie);
      yield* grantBotControl(chief.id, false);
      const principal = yield* runs.trigger(chief.id, manual);
      const thread = principal.threadId!;
      expect(
        (yield* groups
          .control(thread, {
            action: "trigger_bot",
            groupId: room.id,
            botId: worker.id,
            dispatchId: "denied",
            input: "Review",
          })
          .pipe(Effect.flip))._tag,
      ).toBe("BotValidationError");
      expect(yield* evidence.readCeoFollowUp(chief.id, "subject", openedAt)).toBeUndefined();

      // With the grant restored both surfaces read through the same authority, so the
      // accepted (if unstarted) work is open evidence rather than missing.
      yield* grantBotControl(chief.id, true);
      const read = yield* evidence.readCeoFollowUp(chief.id, "subject", openedAt);
      expect(read).toMatchObject({ status: "open" });
    }),
  ),
);

it.effect(
  "delivers a Delegated Task receipt into the room exactly once and wakes the original sender",
  () =>
    withFixture(({ opened, endThread, launches }) =>
      Effect.gen(function* () {
        const registry = yield* Contract.BotRegistry;
        const groups = yield* Contract.BotGroups;
        const sql = yield* BotDatabase.BotDatabase;
        const create = (name: string) =>
          registry.create({ name, from: { kind: "manual", prompt: name } }, { kind: "user" });
        const chief = yield* create("Lead");
        const worker = yield* create("Reviewer");
        for (const bot of [chief, worker]) yield* registry.setEnabled(bot.id, true);
        const room = yield* groups.create({ name: "Room", memberBotIds: [chief.id, worker.id] });
        const receipt = {
          groupId: room.id,
          fromBotId: chief.id,
          toBotId: worker.id,
          mailId: "mail-1",
          runId: "run-mail-1" as BotRunId,
          status: "succeeded",
          summary: "Review complete",
        };
        yield* groups.deliverMailReceipt(receipt);
        const woke = yield* Queue.take(opened);
        expect(isBotGroupThread(woke)).toBe(true);
        expect(launches.at(-1)?.prompt).toContain("Review complete");
        yield* endThread(woke, "completed");

        const snapshot = yield* groups.getRoom(room.id);
        const replies = snapshot?.messages.filter((m) => m.id === "mail-result:mail-1");
        expect(replies).toHaveLength(1);
        expect(replies?.[0]?.sender).toMatchObject({ kind: "bot", botId: worker.id });
        expect(replies?.[0]?.mentions).toEqual([chief.id]);

        const countMailTurns = Effect.map(
          sql<{
            count: number;
          }>`SELECT count(*) AS count FROM bot_group_turns WHERE group_id=${room.id} AND id=${"mail:mail-1"}`,
          (rows) => rows[0]!.count,
        );
        expect(yield* countMailTurns).toBe(1);
        const launchCount = launches.length;
        // Redelivering the same mail inserts nothing and wakes nobody.
        yield* groups.deliverMailReceipt(receipt);
        expect(yield* countMailTurns).toBe(1);
        expect(launches).toHaveLength(launchCount);
        expect((yield* groups.getRoom(room.id))?.messages).toHaveLength(1);

        yield* groups.deliverMailReceipt({ ...receipt, mailId: "mail-2", summary: "" });
        const fallback = (yield* groups.getRoom(room.id))?.messages.find(
          (m) => m.id === "mail-result:mail-2",
        );
        expect(fallback?.text).toBe("Delegated task reply (succeeded)");
        yield* endThread(yield* Queue.take(opened), "completed");
      }),
    ),
);

const createMailTables = Effect.gen(function* () {
  const sql = yield* BotDatabase.BotDatabase;
  yield* sql`CREATE TABLE IF NOT EXISTS delegated_tasks (
    id TEXT PRIMARY KEY NOT NULL,
    from_bot_id TEXT NOT NULL,
    to_bot_id TEXT NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    dispatch_key TEXT,
    run_id TEXT,
    state TEXT NOT NULL DEFAULT 'queued',
    created_at TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS delegated_task_senders (
    bot_id TEXT PRIMARY KEY NOT NULL,
    paused INTEGER NOT NULL DEFAULT 0,
    tripped INTEGER NOT NULL DEFAULT 0
  )`;
});

it.effect(
  "reads groupless CEO activity and delegated-task follow-up without legacy group membership",
  () =>
    withFixture(() =>
      Effect.gen(function* () {
        const registry = yield* Contract.BotRegistry;
        const sql = yield* BotDatabase.BotDatabase;
        const create = (name: string) =>
          registry.create({ name, from: { kind: "manual", prompt: name } }, { kind: "user" });
        const chief = yield* registry.setEnabled((yield* create("Lead")).id, true);
        const worker = yield* registry.setEnabled((yield* create("Reviewer")).id, true);
        yield* createMailTables;
        const projections = {
          latestAssistantMessageAt: (_threadId: ThreadId) => Effect.succeed(null),
          latestAssistantMessageAtForThreads: (_threadIds: ReadonlyArray<ThreadId>) =>
            Effect.succeed(null),
        } as unknown as ProjectionStoreV2["Service"];
        const evidence = makeCeoEvidence(sql, projections, () => Effect.succeed(true));

        // An enabled bot with delegated tasks mounted and no groups is never-active, not absent.
        expect(yield* evidence.readCeoActivity(chief.id)).toEqual({ lastActiveAt: null });
        const openedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        yield* sql`INSERT INTO delegated_task_senders(bot_id,paused,tripped) VALUES(${chief.id},0,0)`;
        expect(yield* evidence.readCeoFollowUp(chief.id, "finding", openedAt)).toEqual({
          status: "not_adopted",
          nextEligibleAt: openedAt,
          blocked: false,
        });

        const sentAt = DateTime.formatIso(yield* DateTime.now);
        yield* sql`INSERT INTO bot_runs(id,bot_id,trigger_json,started_at,status)
          VALUES('mail-run-1',${worker.id},${JSON.stringify({ kind: "manual", by: "user" })},${sentAt},'succeeded')`;
        yield* sql`INSERT INTO delegated_tasks(id,from_bot_id,to_bot_id,generation,dispatch_key,run_id,reply_to_json,text,state,receipt_status,created_at)
          VALUES('mail-x',${chief.id},${worker.id},0,${followThroughKey("finding", openedAt, 0)},'mail-run-1','{"kind":"run","runId":"mail-run-1"}','Check','delivered','succeeded',${sentAt})`;
        expect(yield* evidence.readCeoFollowUp(chief.id, "finding", openedAt)).toEqual({
          status: "fulfilled",
        });
        // Sent mail counts as CEO activity for a groupless bot.
        expect(yield* evidence.readCeoActivity(chief.id)).toEqual({
          lastActiveAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(sentAt))),
        });

        // An undelivered dispatch keeps the cadence open under the sender's breaker state,
        // with the next nudge eligible 45 minutes after the accepted receipt.
        yield* sql`INSERT INTO bot_runs(id,bot_id,trigger_json,started_at,status)
          VALUES('mail-run-2',${worker.id},${JSON.stringify({ kind: "manual", by: "user" })},${sentAt},'running')`;
        yield* sql`INSERT INTO delegated_tasks(id,from_bot_id,to_bot_id,generation,dispatch_key,run_id,reply_to_json,text,state,created_at)
          VALUES('mail-y',${chief.id},${worker.id},0,${followThroughKey("still-open", openedAt, 0)},'mail-run-2','{"kind":"run","runId":"mail-run-2"}','Check','pending',${sentAt})`;
        expect(yield* evidence.readCeoFollowUp(chief.id, "still-open", openedAt)).toEqual({
          status: "open",
          nextEligibleAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(sentAt) + 45 * 60_000)),
          blocked: false,
        });

        // A live peer from the same template does not make Bot activity ambiguous.
        const peer = yield* registry.create(
          { name: "Peer", from: { kind: "manual", prompt: "peer" } },
          { kind: "user" },
        );
        yield* registry.setEnabled(peer.id, true);
        yield* sql`UPDATE bots SET source_json=json_set(source_json,'$.templateId','chief') WHERE id IN (${chief.id},${peer.id})`;
        expect(yield* evidence.readCeoActivity(chief.id)).toEqual({
          lastActiveAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(sentAt))),
        });

        // With delegated tasks unmounted and no legacy groups the same bot has no evidence
        // authority at all: both reads fail closed to undefined.
        const unmounted = makeCeoEvidence(sql, projections, () => Effect.succeed(false));
        expect(yield* unmounted.readCeoActivity(chief.id)).toBeUndefined();
        expect(yield* unmounted.readCeoFollowUp(chief.id, "finding", openedAt)).toBeUndefined();
      }),
    ),
);
