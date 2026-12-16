import {
  BotId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  botGroupThreadId,
  isBotGroupThread,
  parseBotGroupThreadId,
  type CreateBotInput,
  type OrchestrationV2ThreadShell,
  type Project,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "@effect/vitest";

import * as ServerConfig from "../../config.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as BotDatabase from "../BotDatabase.ts";
import * as Contract from "../contract/services.ts";
import * as ConversationPrompt from "../conversations/BotConversationPrompt.ts";
import { formatGroupTurnInput, parseGroupMentions } from "./BotGroups.ts";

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
    readonly replyFor?: (input: {
      readonly threadId: ThreadId;
      readonly prompt: string;
      readonly runId: RunId;
    }) => Effect.Effect<{ readonly status: "completed" | "failed"; readonly text?: string }>;
  },
) {
  const threadsById = new Map<ThreadId, MockThreadState>();
  const launchOrder: Array<{ readonly threadId: ThreadId; readonly prompt: string }> = [];
  const activeRunResults = new Map<
    string,
    Deferred.Deferred<{ readonly status: "completed" | "failed" }>
  >();
  let runSeq = 0;

  const projectsLayer = Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
    ensureBotHomeProject: (botId: BotId) =>
      Effect.succeed({
        projectId: ProjectId.make(`bot-home:${botId}`),
        workspaceRoot: `${baseDir}/bots/${botId}`,
        created: true,
      }),
  } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]);

  const runTurn = (threadId: ThreadId, prompt: string, state: MockThreadState) =>
    Effect.gen(function* () {
      runSeq += 1;
      const runId = RunId.make(`run-${runSeq}`);
      launchOrder.push({ threadId, prompt });
      state.prompts.push(prompt);
      const deferred = yield* Deferred.make<{ readonly status: "completed" | "failed" }>();
      activeRunResults.set(runId, deferred);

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
        const runId = yield* runTurn(threadId, prompt, state);
        return {
          threadId,
          projection: { runs: [{ id: runId }] },
          resumed: false,
        };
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
            completedAt: now,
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
    interruptThread: () => Effect.succeed({ type: "no_active_run" }),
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
    prefix: "t3-bot-groups-test-",
  });

  const infraLayer = Layer.mergeAll(
    configLayer,
    ProcessRunner.layer,
    projectsLayer,
    providerRegistryLayer,
    launchLayer,
    managementLayer,
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

  const layer = Layer.mergeAll(Contract.layer, ConversationPrompt.layer, BotDatabase.layer).pipe(
    Layer.provideMerge(infraLayer),
  );

  return { layer, threadsById, launchOrder };
}

it.effect(
  "executes @mention turns serially in order with isolated sessions, MEMORY.md prompt, and zero bot-to-bot auto-loops",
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

        // 2. Plain message without @mention -> stored, 0 turns enqueued
        const plain = yield* groups.sendMessage({
          groupId: created.id,
          text: "Context note before we begin.",
        });
        expect(plain.enqueuedTurns).toHaveLength(0);
        expect(harness.threadsById.size).toBe(0);

        // 3. Mention @Reviewer first, then @Architect -> serial ordered execution
        const roomUpdates = groups.subscribeRoom(created.id);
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

        const archPrompt = yield* prompt(archThread, 1);
        expect(archPrompt).toContain("Release War Room");
        expect(archPrompt).toContain("MEMORY.md");
        expect(archPrompt).toContain(arch.id);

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
        const roomAfterClear = groups.subscribeRoom(created.id);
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
    ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
    const layer = Layer.mergeAll(Contract.layer, BotDatabase.layer).pipe(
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
      const updates1 = groups.subscribeRoom(group.id);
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
      const updates2 = groups.subscribeRoom(group.id);
      yield* groups.sendMessage({ groupId: group.id, text: "@Beta silent turn" });
      const snap2 = Option.getOrThrow(
        yield* updates2.pipe(
          Stream.filter(
            (s) =>
              s !== null &&
              s.group.activeTurn === null &&
              s.group.pendingQueue.length === 0 &&
              s.messages.length >= beforeCount2 + 2,
          ),
          Stream.take(1),
          Stream.runHead,
        ),
      )!;
      expect(snap2.messages[snap2.messages.length - 1]?.text).toBe("(no text reply)");

      // 3. Timeout on Alpha must call interruptThread before advancing to Beta
      emptyNextReply = false;
      timeoutNextWait = true;
      const beforeCount3 = snap2.messages.length;
      const updates3 = groups.subscribeRoom(group.id);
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
