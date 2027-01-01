import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BotId,
  type BotUserTodoId,
  botConversationThreadId,
  botStructuredMemoryScope,
} from "@t3tools/contracts/bots";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";

import * as BotDatabase from "../../../bots/BotDatabase.ts";
import { BotThreadGuard } from "../../../bots/contract/services.ts";
import { makeStructuredMemory } from "../../../bots/memory/StructuredMemoryService.ts";
import { makeBotUserTodos } from "../../../bots/todos/BotUserTodosService.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as OrchestratorHandlers from "./handlers.ts";
import { OrchestratorToolkit } from "./tools.ts";

it("refuses a t3_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});

it.effect(
  "orchestrator_capabilities and delegate_task attach active standingRules for Bot callers only",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-orch-standing-rules-" });
      const configLayer = ServerConfig.layerTest(baseDir, baseDir);
      const dbLayer = BotDatabase.layer.pipe(Layer.provide(configLayer));
      const botId = BotId.make("bot-dispatcher");
      const botThreadId = botConversationThreadId(botId, 1);
      const ordinaryThreadId = ThreadId.make("thread:ordinary");
      const guardLayer = Layer.succeed(BotThreadGuard, {
        actingBot: (threadId: ThreadId) => Effect.succeed(threadId === botThreadId ? botId : null),
        recordLaunched: () => Effect.void,
        check: () => Effect.void,
        handTo: () => Effect.die("unused"),
        attribution: () => Effect.succeed(null),
        changes: Stream.empty,
      } as unknown as BotThreadGuard["Service"]);
      const builtBot = yield* Layer.build(Layer.merge(dbLayer, guardLayer));
      const sql = Context.get(builtBot, BotDatabase.BotDatabase);
      const memory = makeStructuredMemory(sql, yield* SecureRandom.SecureRandom);
      yield* memory.confirm({
        scope: botStructuredMemoryScope(botId),
        kind: "preference",
        key: "dispatch_model_policy",
        content: "Read latest delivery-pipeline-setup before choosing dispatch models.",
      });
      yield* memory.confirm({
        scope: "global",
        kind: "fact",
        key: "background_fact",
        content: "Ordinary fact omitted from standingRules.",
      });

      const fakeService = Layer.succeed(OrchestratorMcpService.OrchestratorMcpService, {
        capabilities: () =>
          Effect.succeed({
            parentThreadId: botThreadId,
            inheritedProviderInstanceId: ProviderInstanceId.make("codex"),
            inheritedModel: "gpt-5.4",
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            providers: [],
            features: {
              appOwnedSubagents: true,
              asyncPolling: true,
              cancellation: true,
              batchThreadCreation: true,
              threadManagement: true,
              incrementalThreadRead: true,
              scheduledTasks: true,
              maxBatchThreads: 20,
            },
          }),
        delegateTask: () =>
          Effect.succeed({
            taskId: NodeId.make("task-1"),
            childThreadId: ThreadId.make("child-1"),
            childRunId: RunId.make("run-1"),
            childNodeId: NodeId.make("node-1"),
            status: "starting" as const,
            workState: "working" as const,
            hasPendingChildRuns: false,
            latestTerminalRunId: null,
            latestTerminalStatus: null,
            latestTerminalSummary: null,
            latestTerminalResultContextTransferId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
            summary: null,
            resultContextTransferId: null,
            hasPendingQuestion: false,
            pendingApproval: null,
            waitTimedOut: false,
          }),
      } as unknown as OrchestratorMcpService.OrchestratorMcpService["Service"]);

      const fakeThreads = Layer.succeed(ThreadManagementService.ThreadManagementService, {
        getThreadShell: (threadId: ThreadId) => Effect.succeed(liveThreadShell(threadId)),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

      const runWithThread = (threadId: ThreadId) =>
        Effect.gen(function* () {
          const toolkit = yield* OrchestratorToolkit;
          const caps = yield* toolkit
            .handle("orchestrator_capabilities", {})
            .pipe(Stream.unwrap, Stream.runCollect);
          const delegated = yield* toolkit
            .handle("delegate_task", { task: "Inspect delivery pipeline config" })
            .pipe(Stream.unwrap, Stream.runCollect);
          return {
            caps: [...caps].at(-1)?.result,
            delegated: [...delegated].at(-1)?.result,
          };
        }).pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(OrchestratorHandlers.layer).pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  fakeService,
                  fakeThreads,
                  Layer.succeedContext(builtBot),
                  Layer.succeed(McpInvocationContext.McpInvocationContext, {
                    environmentId: EnvironmentId.make("env-1"),
                    requestNamespace: "thread:test",
                    thread: {
                      threadId,
                      providerSessionId: "session-1",
                      providerInstanceId: ProviderInstanceId.make("codex"),
                    },
                    client: undefined,
                    issuedAt: 0,
                    capabilities: new Set(["orchestration" as const]),
                  }),
                ),
              ),
            ),
          ),
        );

      const botResult = yield* runWithThread(botThreadId);
      const expectedRules = [
        `[${botStructuredMemoryScope(botId)} | preference] dispatch_model_policy: Read latest delivery-pipeline-setup before choosing dispatch models.`,
      ];
      expect(botResult.caps).toMatchObject({ standingRules: expectedRules });
      expect(botResult.delegated).toMatchObject({ standingRules: expectedRules });

      const ordinaryResult = yield* runWithThread(ordinaryThreadId);
      expect(ordinaryResult.caps).not.toHaveProperty("standingRules");
      expect(ordinaryResult.delegated).not.toHaveProperty("standingRules");

      yield* memory.revoke({
        scope: botStructuredMemoryScope(botId),
        key: "dispatch_model_policy",
      });
      const afterRevoke = yield* runWithThread(botThreadId);
      expect(afterRevoke.caps).not.toHaveProperty("standingRules");
      expect(afterRevoke.delegated).not.toHaveProperty("standingRules");
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "delegate_task skips auto-creating an outcome todo for deterministic_notify unless explicitly bound",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-orch-det-todo-skip-" });
      const configLayer = ServerConfig.layerTest(baseDir, baseDir);
      const dbLayer = BotDatabase.layer.pipe(Layer.provide(configLayer));
      const botId = BotId.make("bot-det-handler");
      const botThreadId = botConversationThreadId(botId, 1);
      const guardLayer = Layer.succeed(BotThreadGuard, {
        actingBot: (threadId: ThreadId) => Effect.succeed(threadId === botThreadId ? botId : null),
        recordLaunched: () => Effect.void,
        check: () => Effect.void,
        handTo: () => Effect.die("unused"),
        attribution: () => Effect.succeed(null),
        changes: Stream.empty,
      } as unknown as BotThreadGuard["Service"]);
      const builtBot = yield* Layer.build(Layer.merge(dbLayer, guardLayer));
      const sql = Context.get(builtBot, BotDatabase.BotDatabase);
      yield* sql`
        INSERT INTO bots (
          id, name, avatar_json, home_project_id, conversation_thread_id,
          model_selection_json, credential_refs_json, allowed_topics_json,
          source_json, manual_prompt, status, created_by_json
        ) VALUES (
          ${botId}, 'Helper', '{}', 'proj-1', NULL,
          '{}', '[]', '[]',
          '{"kind":"manual"}', NULL, 'enabled', '{"kind":"user"}'
        )
      `.pipe(Effect.orDie);
      const todos = makeBotUserTodos(sql, yield* SecureRandom.SecureRandom);
      let nextTask = 0;
      const fakeService = Layer.succeed(OrchestratorMcpService.OrchestratorMcpService, {
        delegateTask: (_scope: unknown, input: { readonly completionDeliveryMode?: string }) => {
          nextTask += 1;
          return Effect.succeed({
            taskId: NodeId.make(`task-${nextTask}`),
            childThreadId: ThreadId.make(`child-${nextTask}`),
            childRunId: RunId.make(`run-${nextTask}`),
            childNodeId: NodeId.make(`node-${nextTask}`),
            status: "starting" as const,
            workState: "working" as const,
            hasPendingChildRuns: false,
            latestTerminalRunId: null,
            latestTerminalStatus: null,
            latestTerminalSummary: null,
            latestTerminalResultContextTransferId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
            summary: null,
            resultContextTransferId: null,
            hasPendingQuestion: false,
            pendingApproval: null,
            waitTimedOut: false,
            ...(input.completionDeliveryMode === undefined
              ? {}
              : { completionDeliveryMode: input.completionDeliveryMode }),
          });
        },
      } as unknown as OrchestratorMcpService.OrchestratorMcpService["Service"]);
      const fakeThreads = Layer.succeed(ThreadManagementService.ThreadManagementService, {
        getThreadShell: (threadId: ThreadId) => Effect.succeed(liveThreadShell(threadId)),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

      const runDelegate = (args: {
        readonly task: string;
        readonly completionDeliveryMode?: "wake_parent" | "deterministic_notify";
        readonly outcomeTodoId?: BotUserTodoId;
      }) =>
        Effect.gen(function* () {
          const toolkit = yield* OrchestratorToolkit;
          const entries = yield* toolkit
            .handle("delegate_task", args)
            .pipe(Stream.unwrap, Stream.runCollect);
          return [...entries].at(-1)?.result;
        }).pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(OrchestratorHandlers.layer).pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  fakeService,
                  fakeThreads,
                  Layer.succeedContext(builtBot),
                  Layer.succeed(McpInvocationContext.McpInvocationContext, {
                    environmentId: EnvironmentId.make("env-1"),
                    requestNamespace: "thread:bot-det",
                    thread: {
                      threadId: botThreadId,
                      providerSessionId: "session-1",
                      providerInstanceId: ProviderInstanceId.make("codex"),
                    },
                    client: undefined,
                    issuedAt: 0,
                    capabilities: new Set(["orchestration" as const]),
                  }),
                ),
              ),
            ),
          ),
        );

      const unbound = yield* runDelegate({
        task: "Check status deterministically",
        completionDeliveryMode: "deterministic_notify",
      });
      expect(unbound).toMatchObject({ completionDeliveryMode: "deterministic_notify" });
      expect(unbound).not.toHaveProperty("outcomeTodoId");
      expect(yield* todos.list({ botId })).toEqual([]);

      const explicitTodo = yield* todos.upsert({
        botId,
        callerThreadId: botThreadId,
        title: "Verify explicit outcome",
      });
      const bound = yield* runDelegate({
        task: "Check status for explicit outcome",
        completionDeliveryMode: "deterministic_notify",
        outcomeTodoId: explicitTodo.id,
      });
      expect(bound).toMatchObject({
        completionDeliveryMode: "deterministic_notify",
        outcomeTodoId: explicitTodo.id,
      });
      expect(yield* todos.hasOpenLinkedTask(botThreadId, "delegate:task-2")).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
