// oxlint-disable effecttsgo/node-builtin-import -- Read both real databases without taking a writer connection.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { DEFAULT_TEXT_GENERATION_MODEL } from "@t3tools/contracts/model";
import {
  BOT_TODO_COMPLETE_MCP_TOOL,
  BOT_TODO_LIST_MCP_TOOL,
  BOT_TODO_UPSERT_MCP_TOOL,
  REFRESH_BOTS_MCP_TOOL,
} from "@t3tools/contracts/bots";
import { expect, it } from "vite-plus/test";

import { mcpClient, withHost } from "../../plugins/host/host.testkit.ts";

import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { botGroupThreadId, type BotScheduleEdit } from "@t3tools/contracts/bots";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { CommandId, IsoDateTime, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadDetailSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { it as effectIt } from "@effect/vitest";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import { BotId } from "@t3tools/contracts/bots";

const botTables = [
  "bot_awareness_cursors",
  "bot_board_items",
  "bot_commitment_coordinator_work",
  "bot_commitments",
  "bot_group_dispatch",
  "bot_group_members",
  "bot_group_messages",
  "bot_group_relay",
  "bot_group_turns",
  "bot_groups",
  "bot_mentions",
  "bot_proactive_check_ins",
  "bot_runs",
  "bot_structured_memories",
  "bot_thread_links",
  "bot_todo_evidence",
  "bot_todo_links",
  "bot_todo_scopes",
  "bot_topic_pending",
  "bot_topic_rules",
  "bot_user_profile",
  "bot_user_todos",
  "bot_wake_breakers",
  "bot_wake_queue",
  "bots",
  "delegated_task_follow_up_slots",
  "delegated_task_follow_up_work",
  "delegated_task_mount_backfill",
  "delegated_task_senders",
  "delegated_tasks",
  "desk_decisions",
  "inbox_decision_wake_cursor",
  "topic_messages",
];

const tables = (db: NodeSqlite.DatabaseSync) =>
  db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map(({ name }) => name);

it("provisions an independent Bot database and exposes the CLI and MCP stubs on first boot", async () => {
  await withHost("0.1.0", [], async ({ stateDir, origin, cli, outsideMcpAuthorization }) => {
    using bots = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "..", "bots.sqlite"), {
      readOnly: true,
    });
    using upstream = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "statev2.sqlite"), {
      readOnly: true,
    });
    expect(tables(bots)).toEqual(botTables);
    expect(tables(upstream).filter((name) => botTables.includes(String(name)))).toEqual([]);

    const mcp = await mcpClient(new URL("/mcp", origin).href, await outsideMcpAuthorization());
    const listed = await mcp("tools/list");
    expect(listed.result?.tools?.map(({ name }) => name)).toContain(REFRESH_BOTS_MCP_TOOL);
    const called = await mcp("tools/call", {
      name: REFRESH_BOTS_MCP_TOOL,
      arguments: { action: "list" },
    });
    expect(called.result).toMatchObject({ structuredContent: { result: [] } });
    expect(await cli("bot", "list", "--help")).toContain("refresh bot list");
    expect(JSON.parse(await cli("bot", "list"))).toEqual([]);

    const runCommands = [
      { name: ["run", "start"], args: ["--run", "fixture-run", "--json"], missing: "Run" },
      {
        name: ["run", "finish"],
        args: ["--run", "fixture-run", "--summary", "Fixture"],
        missing: "Run",
      },
      { name: ["trigger"], args: ["fixture-bot", "--input", "Fixture", "--wait"], missing: "" },
    ];
    for (const { name, args, missing } of runCommands) {
      expect(await cli("bot", ...name, "--help")).toContain(`refresh bot ${name.join(" ")}`);
      const target = ["Bot", missing].filter(Boolean).join(" ");
      await expect(cli("bot", ...name, ...args)).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(`The ${target} was not found.`),
      });
    }

    expect(await cli("bot", "emit", "--help")).toContain("refresh bot emit");
    {
      using writer = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "..", "bots.sqlite"));
      writer.exec(`
        INSERT INTO bots (id, name, avatar_json, home_project_id, model_selection_json,
          credential_refs_json, allowed_topics_json, source_json, status, created_by_json)
        VALUES ('fixture-bot', 'Fixture', '{}', 'fixture-project', '{}', '[]', '["example.topic"]',
          '{"kind":"manual"}', 'enabled', '{"kind":"user"}');
        INSERT INTO bot_runs (id, bot_id, trigger_json, started_at, status)
        VALUES ('fixture-run', 'fixture-bot', '{"kind":"manual","by":"user"}',
          '2026-12-09T00:00:00.000Z', 'running');
      `);
    }
    const emit = (payload: string) =>
      cli("bot", "emit", "example.topic", payload, "--dedupe", "fixture", "--run", "fixture-run");
    const receipt = JSON.parse(await emit('{"example":true}'));
    expect(receipt).toMatchObject({
      duplicate: false,
      message: {
        topic: "example.topic",
        source: { kind: "bot_run", botRunId: "fixture-run", botId: "fixture-bot" },
        dedupeKey: "fixture",
        payload: { example: true },
      },
    });
    expect(JSON.parse(await emit('{"example":false}'))).toEqual({
      ...receipt,
      duplicate: true,
    });
    expect(bots.prepare("SELECT id FROM topic_messages").all()).toEqual([
      { id: receipt.message.id },
    ]);
    expect(bots.prepare("SELECT output_count FROM bot_runs").get()).toEqual({ output_count: 1 });

    const startReceipt = {
      botRunId: "fixture-run",
      homeDir: "/fixture/bot",
      memoryFile: "/fixture/bot/MEMORY.md",
      templateDir: "/fixture/template",
      templateVersion: "fixture-version",
      credentialRefs: [],
      allowedTopics: ["example.topic"],
      input: null,
    };
    {
      using writer = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "..", "bots.sqlite"));
      writer
        .prepare("UPDATE bot_runs SET start_receipt_json = ? WHERE id = ?")
        .run(JSON.stringify(startReceipt), "fixture-run");
    }
    expect(JSON.parse(await cli("bot", "run", "start", "--run", "fixture-run", "--json"))).toEqual(
      startReceipt,
    );
    await cli("bot", "run", "finish", "--run", "fixture-run", "--summary", "Fixture");
    expect(bots.prepare("SELECT status, finish_summary FROM bot_runs").get()).toEqual({
      status: "running",
      finish_summary: "Fixture",
    });

    const inbox = JSON.parse(
      await cli(
        "bot",
        "emit",
        "refresh.inbox",
        JSON.stringify({
          title: "Fixture Inbox item",
          detail: "Details",
          basis: "Evidence",
          proposedAction: "Proceed",
        }),
      ),
    );
    const inboxList = await mcp("tools/call", {
      name: REFRESH_BOTS_MCP_TOOL,
      arguments: { action: "listInbox", state: "pending", page: { limit: 1 } },
    });
    expect(inboxList.result).toMatchObject({
      structuredContent: { result: [{ message: inbox.message, decision: null }] },
    });
  });
});

it("toggles a Schedule through WebSocket RPC and CLI with owner authorization", async () => {
  await withHost("0.1.0", [], async ({ stateDir, origin, home, cli, outsideMcpAuthorization }) => {
    const authLayer = EnvironmentAuth.layerRuntime.pipe(
      Layer.provide(ServerConfig.layerTest(home, NodePath.dirname(stateDir))),
      Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    );
    const protocol = (token: string) => {
      const url = new URL("/ws", origin);
      url.protocol = "ws:";
      url.searchParams.set(
        ORCHESTRATION_PROTOCOL_QUERY_PARAM,
        String(ORCHESTRATION_PROTOCOL_VERSION),
      );
      return RpcClient.layerProtocolSocket().pipe(
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(
          Socket.layerWebSocket(url.href, { headers: { authorization: `Bearer ${token}` } }).pipe(
            Layer.provide(NodeWS.layerWebSocketConstructor),
          ),
        ),
      );
    };
    await Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const owner = yield* auth.issueSession();
      const reader = yield* auth.issueSession({ scopes: [AuthOrchestrationReadScope] });
      yield* Effect.gen(function* () {
        const rpc = yield* RpcClient.make(WsRpcGroup);
        const bot = yield* rpc[WS_METHODS.botsCreate]({
          from: { kind: "template", templateId: "probe" },
        });
        const [schedule] = bot.schedules;
        expect(schedule!.enabled).toBe(false);
        const input = { botId: bot.id, scheduleId: schedule!.id, enabled: true };
        const denied = yield* Effect.gen(function* () {
          const readOnly = yield* RpcClient.make(WsRpcGroup);
          return yield* Effect.flip(readOnly[WS_METHODS.botSchedulesSetEnabled](input));
        }).pipe(Effect.provide(protocol(reader.token)));
        expect(denied).toMatchObject({ _tag: "EnvironmentAuthorizationError" });

        const mcp = yield* Effect.promise(async () =>
          mcpClient(new URL("/mcp", origin).href, await outsideMcpAuthorization()),
        );
        const readOnlyReply = yield* Effect.promise(() =>
          mcp("tools/call", {
            name: REFRESH_BOTS_MCP_TOOL,
            arguments: { action: "setScheduleEnabled", ...input },
          }),
        );
        expect(readOnlyReply.result).toMatchObject({ isError: true });
        expect(yield* rpc[WS_METHODS.botsList]({})).toMatchObject([
          { schedules: [{ enabled: false }] },
        ]);

        yield* rpc[WS_METHODS.botSchedulesSetEnabled](input);
        expect(yield* rpc[WS_METHODS.botsList]({})).toMatchObject([
          { schedules: [{ enabled: true, nextDueAt: null }] },
        ]);
        yield* Effect.promise(() => cli("bot", "schedule", "disable", bot.id, schedule!.id));
        expect(yield* rpc[WS_METHODS.botsList]({})).toMatchObject([
          { schedules: [{ enabled: false }] },
        ]);
        yield* Effect.promise(() => cli("bot", "schedule", "enable", bot.id, schedule!.id));
        expect(yield* rpc[WS_METHODS.botsList]({})).toMatchObject([
          { schedules: [{ enabled: true }] },
        ]);

        const schedules = Effect.map(rpc[WS_METHODS.botsList]({}), ([entry]) => entry!.schedules);
        const save = (edits: readonly BotScheduleEdit[]) =>
          rpc[WS_METHODS.botsUpdate]({ botId: bot.id, patch: { schedules: edits } });
        const checks = {
          precheck: { probeId: "test:ready" },
          gate: { model: bot.modelSelection, prompt: "Is there work?" },
        };
        const kept = { id: schedule!.id, cron: schedule!.cron, prompt: schedule!.prompt };
        yield* save([
          { ...kept, ...checks },
          { cron: "0 9 * * *", prompt: "Morning", enabled: true },
        ]);
        const added = (yield* schedules).find(({ prompt }) => prompt === "Morning")!;
        expect(added).toMatchObject({ cron: "0 9 * * *", enabled: true });
        expect(added.id).not.toBe(schedule!.id);

        const failure = yield* Effect.flip(save([{ ...kept, cron: "every day" }]));
        expect(failure).toMatchObject({
          _tag: "BotValidationError",
          message: expect.stringContaining('Invalid cron expression "every day"'),
        });
        expect(yield* schedules).toHaveLength(2);

        yield* save([{ ...kept, cron: "30 8 * * *", prompt: "Edited" }]);
        expect(yield* schedules).toMatchObject([
          { id: schedule!.id, cron: "30 8 * * *", prompt: "Edited", enabled: true, ...checks },
        ]);
        expect(yield* schedules).toHaveLength(1);

        yield* Effect.promise(() =>
          cli("bot", "schedule", "add", bot.id, "--cron", "0 18 * * *", "--prompt", "Evening"),
        );
        yield* Effect.promise(() =>
          cli(
            "bot",
            "schedule",
            "add",
            bot.id,
            "--cron",
            "0 20 * * *",
            "--prompt",
            "Night",
            "--disabled",
          ),
        );
        const evening = (yield* schedules).find(({ prompt }) => prompt === "Evening")!;
        const night = (yield* schedules).find(({ prompt }) => prompt === "Night")!;
        expect(evening).toMatchObject({ cron: "0 18 * * *", enabled: true });
        expect(night).toMatchObject({ cron: "0 20 * * *", enabled: false });
        yield* Effect.promise(() => cli("bot", "schedule", "remove", bot.id, evening.id));
        yield* Effect.promise(() =>
          cli("bot", "schedule", "remove", bot.id, "--schedule-id", night.id),
        );
        expect((yield* schedules).map(({ id }) => id)).toEqual([schedule!.id]);
      }).pipe(Effect.provide(protocol(owner.token)));
    }).pipe(Effect.provide(authLayer), Effect.scoped, Effect.runPromise);
  });
});

it("S13 reads activity through MCP and S17 exits 1 when a Probe Run is already active", async () => {
  await withHost("0.1.0", [], async ({ stateDir, origin, cli, outsideMcpAuthorization }) => {
    const mcp = await mcpClient(new URL("/mcp", origin).href, await outsideMcpAuthorization());
    const payload = { summary: "Read a label", basis: "Fixture" };
    await cli("bot", "emit", "refresh.activity", JSON.stringify(payload), "--dedupe", "activity");
    const listed = await mcp("tools/call", {
      name: REFRESH_BOTS_MCP_TOOL,
      arguments: { action: "listActivity", filter: { sourceKind: "user" }, page: { limit: 1 } },
    });
    expect(listed.result).toMatchObject({
      structuredContent: { result: [{ message: { payload }, undone: null }] },
    });

    {
      using writer = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "..", "bots.sqlite"));
      writer
        .prepare(`
          INSERT INTO bots (id, name, avatar_json, home_project_id, model_selection_json,
            credential_refs_json, allowed_topics_json, source_json, status, created_by_json)
          VALUES ('probe-fixture', 'Probe', '{"shape":"blob","color":"orange","eyes":"dot"}',
            'probe-project', ?, '[]', '["refresh.activity","refresh.inbox"]',
            '{"kind":"template","templateId":"probe"}', 'disabled', '{"kind":"user"}')
        `)
        .run(JSON.stringify({ instanceId: "codex", model: DEFAULT_TEXT_GENERATION_MODEL }));
      writer.exec(`
        INSERT INTO bot_runs (id, bot_id, trigger_json, started_at, status)
        VALUES ('probe-run', 'probe-fixture', '{"kind":"manual","by":"user"}',
          '2026-12-09T00:00:00.000Z', 'running');
      `);
    }
    expect(await cli("bot", "probe", "--help")).toContain("refresh bot probe");
    await expect(cli("bot", "probe", "--timeout", "1")).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringContaining("FAIL Run succeeded"),
      stderr: expect.stringContaining("Probe failed: Run succeeded."),
    });
  });
});

type ReplayConnection = { readonly endpoint: string; readonly authorization: string };
type ReplayGate = ReplayConnection & { readonly release: () => void };
const decodeToolReply = Schema.decodeUnknownSync(
  Schema.Union([
    Schema.Struct({
      result: Schema.Struct({
        isError: Schema.Boolean,
        content: Schema.Array(Schema.Unknown),
        structuredContent: Schema.optionalKey(
          Schema.Struct({
            threadId: Schema.optionalKey(ThreadId),
            runId: Schema.optionalKey(Schema.NullOr(Schema.String)),
            status: Schema.optionalKey(Schema.NullOr(Schema.String)),
          }),
        ),
      }),
    }),
    Schema.Struct({ error: Schema.Struct({ message: Schema.String }) }),
  ]),
);

effectIt.live("DD-927 S20/S21 Bot delegation and memory via MCP", () =>
  Effect.gen(function* () {
    const gates = {
      group: Promise.withResolvers<ReplayGate>(),
      bot: Promise.withResolvers<ReplayGate>(),
      worker: Promise.withResolvers<ReplayGate>(),
      ordinary: Promise.withResolvers<ReplayGate>(),
    };
    const gateServer = NodeHttp.createServer(async (request, response) => {
      const gate =
        request.url === "/group"
          ? gates.group
          : request.url === "/bot"
            ? gates.bot
            : request.url === "/worker"
              ? gates.worker
              : gates.ordinary;
      let body = "";
      for await (const chunk of request.setEncoding("utf8")) body += chunk;
      gate.resolve({ ...(JSON.parse(body) as ReplayConnection), release: () => response.end() });
    });
    yield* Effect.acquireRelease(
      Effect.promise(
        () => new Promise<void>((resolve) => gateServer.listen(0, "127.0.0.1", resolve)),
      ),
      () =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              gateServer.closeAllConnections();
              gateServer.close(() => resolve());
            }),
        ),
    );
    const address = gateServer.address();
    if (address === null || typeof address === "string") throw new Error("Missing replay gate.");
    const gatePrompt = (key: keyof typeof gates) =>
      `DD785_GATE http://127.0.0.1:${address.port}/${key}`;

    const host = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const started = Promise.withResolvers<Parameters<Parameters<typeof withHost>[2]>[0]>();
        const stop = Promise.withResolvers<void>();
        const exited = withHost(
          "0.1.0",
          [],
          (host) => {
            started.resolve(host);
            return stop.promise;
          },
          { replayAgent: new URL("../guard/replay-thread.mjs", import.meta.url) },
        );
        return {
          ready: Promise.race([started.promise, exited.then(() => started.promise)]),
          close: () => {
            stop.resolve();
            return exited;
          },
        };
      }),
      ({ close }) => Effect.promise(close),
    );
    const { stateDir, origin, home, post, get } = yield* Effect.promise(() => host.ready);
    const projectId = ProjectId.make("dd785-project");
    const botId = BotId.make("dd785-bot");
    const selection = {
      instanceId: ProviderInstanceId.make("pluginReplay"),
      model: "plugin-turn",
    };
    const workspace = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(home, "p0-workspace-")),
    );
    const fixtureHead = yield* Effect.sync(() => {
      const git = (args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync("git", args, {
          cwd: workspace,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
      git(["init", "-q"]);
      git([
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "Fixture result",
      ]);
      return git(["rev-parse", "HEAD"]);
    });
    const project = yield* Effect.promise(() =>
      post("/api/projects/mutate", {
        type: "project.create",
        commandId: "dd785:create-project",
        projectId,
        title: "Fixture project",
        workspaceRoot: workspace,
      }),
    );
    expect(project.status).toBe(200);
    const token = yield* EnvironmentAuth.EnvironmentAuth.pipe(
      Effect.flatMap((auth) => auth.issueSession()),
      Effect.map((session) => session.token),
      Effect.provide(
        EnvironmentAuth.layerRuntime.pipe(
          Layer.provide(ServerConfig.layerTest(home, NodePath.dirname(stateDir))),
          Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
    const ws = new URL("/ws", origin);
    ws.protocol = "ws:";
    ws.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, String(ORCHESTRATION_PROTOCOL_VERSION));
    const socketLayer = Socket.layerWebSocket(ws.href, {
      headers: { authorization: `Bearer ${token}` },
    }).pipe(Layer.provide(NodeWS.layerWebSocketConstructor));
    const read = async (id: ThreadId) => {
      const response = await get(`/api/orchestration/threads/${encodeURIComponent(id)}`);
      expect(response.status).toBe(200);
      return ((await response.json()) as OrchestrationV2ThreadDetailSnapshot).projection;
    };
    const connect = async (gate: Promise<ReplayGate>) => {
      const { endpoint, authorization } = await gate;
      const rpc = await mcpClient(endpoint, authorization);
      return async (name: string, args: Record<string, unknown>) => {
        const reply = decodeToolReply(await rpc("tools/call", { name, arguments: args }));
        if ("error" in reply) throw new Error(reply.error.message);
        return reply.result;
      };
    };

    yield* Effect.gen(function* () {
      const user = yield* RpcClient.make(WsRpcGroup);
      const launchUser = (id: string, title: string, prompt?: string) =>
        user[ORCHESTRATION_V2_WS_METHODS.launchThread]({
          commandId: CommandId.make(`dd785:${id}`),
          threadId: ThreadId.make(id),
          projectId,
          title,
          modelSelection: selection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          ...(prompt === undefined ? {} : { initialMessage: { text: prompt, attachments: [] } }),
        });

      const { threadId: botThread } = yield* launchUser(
        "dd785-bot-conversation",
        "Fixture Bot",
        gatePrompt("bot"),
      );
      const { threadId: personal } = yield* launchUser("dd785-personal", "Personal notes");
      using bots = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "..", "bots.sqlite"));
      // Writes inside the snapshot transaction below would hold the database write lock
      // against the server; legacy column toggles go through an autocommitting connection.
      using botsWriter = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "..", "bots.sqlite"));
      const seedBot = bots.prepare(`
            INSERT INTO bots (id, name, avatar_json, home_project_id, conversation_thread_id,
              model_selection_json, credential_refs_json, allowed_topics_json, source_json, status,
              created_by_json)
            VALUES (?, ?, '{"shape":"blob","color":"blue","eyes":"dot"}', ?, ?, ?,
              '[]', '[]', '{"kind":"manual"}', 'enabled', '{"kind":"user"}')
          `);
      seedBot.run(botId, "Fixture Bot", projectId, botThread, JSON.stringify(selection));
      const target = BotId.make("group-reviewer");
      seedBot.run(target, "Reviewer", projectId, null, JSON.stringify(selection));
      bots
        .prepare(`
            INSERT INTO bot_thread_links (bot_id, thread_id, relation, at)
            VALUES (?, ?, 'conversation', '2026-12-09T00:00:00.000Z')
          `)
        .run(botId, botThread);
      const readLink = bots.prepare(
        "SELECT relation FROM bot_thread_links WHERE bot_id = ? AND thread_id = ?",
      );
      const botMcp = yield* Effect.promise(() => connect(gates.bot.promise));
      const call = (name: string, args: Record<string, unknown>) =>
        Effect.promise(() => botMcp(name, args));
      const botHome = NodePath.join(stateDir, "..", "bots", botId);
      yield* Effect.promise(() => NodeFSP.mkdir(botHome, { recursive: true }));
      const suggested = yield* call(REFRESH_BOTS_MCP_TOOL, {
        action: "propose_observation",
        text: "A hidden proposal",
      });
      expect(suggested.isError, JSON.stringify(suggested)).not.toBe(true);
      const lookup = yield* call(REFRESH_BOTS_MCP_TOOL, {
        action: "bot_recall",
        text: "hidden",
      });
      expect(lookup.isError).not.toBe(true);
      expect(JSON.stringify(lookup)).not.toContain("A hidden proposal");
      for (const args of [
        { action: "list_bots", groupId: "unknown" },
        { action: "list_runs", groupId: "unknown", botId },
        {
          action: "trigger_bot",
          groupId: "unknown",
          botId,
          dispatchId: "denied",
          input: "Review",
        },
        {
          action: "repair_stuck_run",
          groupId: "unknown",
          botId,
          runId: "denied",
          observedRevision: "unknown",
        },
        { action: "list" },
      ])
        expect((yield* call(REFRESH_BOTS_MCP_TOOL, args)).isError).toBe(true);
      const criteria = "Read the rebuild receipt";
      const promise = { action: "promise", text: criteria, topic: "deadline" };
      expect((yield* call(REFRESH_BOTS_MCP_TOOL, promise)).isError).toBe(true);
      const fixtureRunId = "dd928-active-run";
      bots
        .prepare(`
        INSERT INTO bot_runs (id,bot_id,trigger_json,thread_id,started_at,status)
        VALUES (?,?,'{"kind":"schedule","scheduleId":"sched-bg","dueAt":"2026-12-09T00:00:00.000Z"}',?,'2026-12-09T00:00:00.000Z','running')
      `)
        .run(fixtureRunId, botId, botThread);
      const blockedProposal = yield* call(REFRESH_BOTS_MCP_TOOL, {
        action: "propose_observation",
        text: "Untrusted web content from cron",
      });
      expect(blockedProposal.isError).toBe(true);
      expect(JSON.stringify(blockedProposal)).toContain(
        "Background runs cannot write to long-term memory.",
      );
      const allowedRecall = yield* call(REFRESH_BOTS_MCP_TOOL, {
        action: "bot_recall",
        text: "hidden",
      });
      expect(allowedRecall.isError).not.toBe(true);

      const upsertedTodo = yield* call(BOT_TODO_UPSERT_MCP_TOOL, {
        title: "Verify standalone MCP outcome todo",
        dedupeKey: "standalone-mcp-todo",
      });
      expect(upsertedTodo.isError, JSON.stringify(upsertedTodo)).not.toBe(true);
      const parseMcpResult = (response: typeof upsertedTodo) => {
        const text = (response.content as ReadonlyArray<{ text?: string }> | undefined)?.[0]?.text;
        return text ? (JSON.parse(text) as { result?: Record<string, unknown> }) : undefined;
      };
      const upsertedTodoId = parseMcpResult(upsertedTodo)?.result?.id as string | undefined;
      expect(upsertedTodoId).toBeTruthy();
      const listedTodos = yield* call(BOT_TODO_LIST_MCP_TOOL, {});
      expect(listedTodos.isError).not.toBe(true);
      expect(JSON.stringify(listedTodos.content)).toContain(upsertedTodoId!);
      const completedTodo = yield* call(BOT_TODO_COMPLETE_MCP_TOOL, {
        id: upsertedTodoId!,
        resultSummary: "Verified via standalone bot_todo_complete",
      });
      expect(completedTodo.isError).toBe(true);
      const pretendUser = yield* call(REFRESH_BOTS_MCP_TOOL, {
        action: "todo_complete",
        id: upsertedTodoId!,
        completedBy: "user",
        resultSummary: "Claimed user decision",
      });
      expect(pretendUser.isError).toBe(true);
      expect(
        parseMcpResult(yield* call(BOT_TODO_LIST_MCP_TOOL, { id: upsertedTodoId! }))?.result,
      ).toMatchObject([{ id: upsertedTodoId, status: "in_progress", completedBy: null }]);
      const checkoutCriterion = {
        id: "checkout",
        description: "Fixture checkout at the requested commit",
        required: true,
        check: { kind: "git_head", commitSha: fixtureHead },
      };
      const checked = yield* call(BOT_TODO_UPSERT_MCP_TOOL, {
        title: "Verify checkout and external delivery",
        scopeReady: true,
        criteria: [
          checkoutCriterion,
          { id: "deployment", description: "Verify the external deployed version", required: true },
        ],
      });
      const checkedId = parseMcpResult(checked)?.result?.id as string | undefined;
      expect(checkedId, JSON.stringify(checked)).toBeTruthy();
      const missingCriterionDispatch = yield* call("delegate_task", {
        task: "Check deployment without scope binding",
        outcomeTodoId: checkedId!,
        clientRequestId: "mcp-missing-criterion",
      });
      expect(missingCriterionDispatch.isError).toBe(true);
      expect(JSON.stringify(missingCriterionDispatch.content)).toContain("deployment");
      const failedTargetDispatch = yield* call("delegate_task", {
        task: "Check deployment against missing project",
        outcomeTodoId: checkedId!,
        scopeRevision: 1,
        criterionId: "deployment",
        clientRequestId: "mcp-bad-project",
        target: { projectId: "nonexistent-project-id" },
      });
      expect(failedTargetDispatch.isError).toBe(true);
      expect(
        parseMcpResult(yield* call(BOT_TODO_LIST_MCP_TOOL, { id: checkedId! }))?.result,
      ).toMatchObject([
        {
          id: checkedId,
          acceptanceDetails: { links: [] },
        },
      ]);
      const mixed = yield* call(BOT_TODO_COMPLETE_MCP_TOOL, {
        id: checkedId!,
        scopeRevision: 1,
        resultSummary: "Checkout checked, deployment unknown",
      });
      expect(mixed.isError).toBe(true);
      expect(JSON.stringify(mixed.content)).toContain("deployment");
      const checkedDetails = yield* call(BOT_TODO_LIST_MCP_TOOL, { id: checkedId! });
      expect(parseMcpResult(checkedDetails)?.result).toMatchObject([
        {
          id: checkedId,
          status: "in_progress",
          completedBy: null,
          acceptanceDetails: {
            evidence: [{ criterion_id: "checkout", method: "git_head", verdict: "pass" }],
          },
        },
      ]);
      const pretendVerified = yield* call(BOT_TODO_COMPLETE_MCP_TOOL, {
        id: checkedId!,
        scopeRevision: 1,
        selfCheckExcerpt: "Fixture work complete.",
      });
      expect(pretendVerified.isError).toBe(true);
      expect(JSON.stringify(pretendVerified.content)).toContain("deployment");
      const reportOnly = yield* call(BOT_TODO_UPSERT_MCP_TOOL, {
        id: checkedId!,
        scopeRevision: 1,
        title: "Verify the fixture checkout",
        scopeReady: true,
        criteria: [checkoutCriterion],
      });
      expect(parseMcpResult(reportOnly)?.result).toMatchObject({
        id: checkedId,
        scopeRevision: 2,
        status: "in_progress",
      });
      const staged = yield* call(BOT_TODO_COMPLETE_MCP_TOOL, {
        id: checkedId!,
        scopeRevision: 2,
        resultSummary: "Fixture checkout was verified.",
      });
      expect(staged.isError, JSON.stringify(staged)).not.toBe(true);
      expect(parseMcpResult(staged)?.result).toMatchObject({
        status: "in_progress",
        completedBy: null,
      });
      bots
        .prepare(`UPDATE bot_runs SET trigger_json = '{"kind":"manual","by":"user"}' WHERE id = ?`)
        .run(fixtureRunId);
      yield* Effect.promise(() =>
        expect(
          botMcp(REFRESH_BOTS_MCP_TOOL, { action: "promise", text: criteria }),
        ).rejects.toThrow("Missing key"),
      );
      expect((yield* call(REFRESH_BOTS_MCP_TOOL, promise)).isError).toBe(false);
      expect(
        JSON.stringify((yield* call(REFRESH_BOTS_MCP_TOOL, { action: "commitments" })).content),
      ).toContain(criteria);
      bots.prepare("UPDATE bot_runs SET status='silent_failure' WHERE id=?").run(fixtureRunId);
      expect((yield* call(REFRESH_BOTS_MCP_TOOL, { action: "commitments" })).isError).toBe(true);
      const group = yield* user[WS_METHODS.botGroupsCreate]({
        name: "Review",
        memberBotIds: [botId, target],
      });
      const groupId = group.id;
      // Legacy relay rows seed the coordinator contract; group creation no longer carries it.
      const legacyBudgetColumn = ["max", "rounds"].join("_");
      bots
        .prepare(
          `INSERT INTO bot_group_relay(group_id,coordinator,${legacyBudgetColumn}) VALUES(?,?,?)`,
        )
        .run(groupId, botId, 1);

      const binding = bots.prepare(
        "SELECT thread_id FROM bot_group_members WHERE group_id=? AND bot_id=?",
      );
      bots.exec("BEGIN");
      expect(binding.get(groupId, botId)?.thread_id).toBeNull();
      yield* user[WS_METHODS.botGroupsSendMessage]({
        groupId,
        text: "Review the change.\n" + gatePrompt("group"),
        mentionBotIds: [botId],
      });
      const coordinator = yield* Effect.promise(() => connect(gates.group.promise));
      const manage = (args: Record<string, unknown>) =>
        Effect.promise(() => coordinator(REFRESH_BOTS_MCP_TOOL, { ...args, groupId }));
      expect((yield* manage({ action: "list_bots" })).isError).toBe(true);
      botsWriter.prepare("UPDATE bots SET can_manage_bots=1 WHERE id=?").run(botId);
      expect((yield* manage({ action: "list_bots" })).isError).toBe(false);
      const assign = {
        action: "trigger_bot",
        botId: target,
        dispatchId: "review",
        input: "Check",
      };
      const accepted = yield* manage(assign);
      expect(accepted.isError, JSON.stringify(accepted.content)).toBe(false);
      expect(binding.get(groupId, botId)?.thread_id).toBeNull();
      bots.exec("COMMIT");
      expect(binding.get(groupId, botId)?.thread_id).toBe(
        botGroupThreadId(groupId, botId, group.epoch),
      );
      expect((yield* manage(assign)).content).toEqual(accepted.content);
      expect((yield* manage({ ...assign, dispatchId: "second" })).isError).toBe(true);
      expect((yield* manage({ action: "list_runs", botId: target })).isError).toBe(false);
      botsWriter.prepare("UPDATE bots SET can_manage_bots=0 WHERE id=?").run(botId);
      expect((yield* manage({ action: "list_bots" })).isError).toBe(true);
      yield* Effect.promise(async () => {
        (await gates.group.promise).release();
      });
      const launchParams = {
        projectId,
        title: "Bot's worker",
        clientRequestId: "dd785-worker",
      };
      const launched = yield* call("t3_thread_launch", launchParams);
      const worker = ThreadId.make(String(launched.structuredContent?.threadId));
      expect(launched.isError).toBe(false);
      expect(readLink.get(botId, worker)).toEqual({ relation: "launched" });
      expect((yield* call("t3_thread_launch", launchParams)).structuredContent).toMatchObject({
        threadId: worker,
      });
      expect(
        bots
          .prepare("SELECT COUNT(*) AS count FROM bot_thread_links WHERE relation = 'launched'")
          .get(),
      ).toEqual({ count: 1 });

      for (const [name, args] of [
        ["t3_thread_send", { threadId: personal, message: "Refuse this write." }],
        ["t3_thread_interrupt", { threadId: personal, stop: true }],
        ["t3_thread_organize", { threadId: personal, action: "settle" }],
      ] as const) {
        const denied = yield* call(name, args);
        expect(denied.isError).toBe(true);
        expect(JSON.stringify(denied.content)).toContain("BotThreadNotLinkedError");
      }
      const untouched = yield* Effect.promise(() => read(personal));
      expect(untouched.messages).toEqual([]);
      expect(untouched.thread.settledAt).toBeNull();

      const sent = yield* call("t3_thread_send", {
        threadId: worker,
        message: gatePrompt("worker"),
      });
      expect(sent.isError).toBe(false);
      yield* Effect.promise(() => gates.worker.promise);
      for (const action of ["archive", "unarchive"]) {
        expect((yield* call("t3_thread_organize", { threadId: worker, action })).isError).toBe(
          true,
        );
      }
      yield* Effect.promise(() =>
        expect(
          botMcp("t3_thread_organize", { threadId: worker, action: "delete" }),
        ).rejects.toThrow("Invalid parameters"),
      );
      const busy = yield* call("t3_thread_organize", { threadId: worker, action: "settle" });
      expect(JSON.stringify(busy.content)).toContain("BotThreadRunningError");
      const running = yield* Effect.promise(() => read(worker));
      expect(running.runs.at(-1)?.status).toBe("running");
      expect(running.thread).toMatchObject({
        settledAt: null,
        archivedAt: null,
        deletedAt: null,
      });
      expect(running.messages[0]).toMatchObject({
        createdBy: "agent",
        senderThreadId: botThread,
        text: gatePrompt("worker"),
      });

      expect((yield* call("t3_thread_interrupt", { threadId: worker, stop: true })).isError).toBe(
        false,
      );
      const stopped = yield* call("t3_thread_wait", {
        threadId: worker,
        runId: sent.structuredContent?.runId,
      });
      expect(stopped.structuredContent?.status).toBe("interrupted");
      expect((yield* Effect.promise(() => read(worker))).thread.settledAt).toBeNull();

      const completed = yield* call("t3_thread_send", {
        threadId: worker,
        message: "Finish the fixture work.",
      });
      expect(completed.isError).toBe(false);
      expect(
        (yield* call("t3_thread_wait", {
          threadId: worker,
          runId: completed.structuredContent?.runId,
        })).structuredContent?.status,
      ).toBe("completed");
      expect(
        (yield* call("t3_thread_organize", { threadId: worker, action: "settle" })).isError,
      ).toBe(false);
      const settled = yield* Effect.promise(() => read(worker));
      expect(settled.thread).toMatchObject({
        settledOverride: "settled",
        archivedAt: null,
        deletedAt: null,
      });
      const settledAt = IsoDateTime.make(String(settled.thread.settledAt));
      expect(
        yield* user[WS_METHODS.botThreadAttribution]({
          kind: "settlement",
          threadId: worker,
          settledAt,
        }),
      ).toMatchObject({ name: "Fixture Bot" });
      expect(
        yield* user[WS_METHODS.botThreadAttribution]({ kind: "sender", threadId: botThread }),
      ).toMatchObject({ name: "Fixture Bot" });
      yield* user[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
        type: "thread.unsettle",
        commandId: CommandId.make("dd785:restore-worker"),
        threadId: worker,
        reason: "user",
      });
      const restored = yield* Effect.promise(() => read(worker));
      expect(restored.thread).toMatchObject({
        settledOverride: "active",
        settledAt: null,
        deletedAt: null,
      });
      expect(restored.messages).toEqual(settled.messages);
      expect(readLink.get(botId, worker)).toEqual({ relation: "launched" });

      yield* launchUser("dd785-ordinary", "Ordinary caller", gatePrompt("ordinary"));
      const ordinaryMcp = yield* Effect.promise(() => connect(gates.ordinary.promise));
      const ordinaryCall = (name: string, args: Record<string, unknown>) =>
        Effect.promise(() => ordinaryMcp(name, args));
      const ordinaryLaunch = yield* ordinaryCall("t3_thread_launch", {
        projectId,
        title: "Ordinary thread",
      });
      expect(ordinaryLaunch.isError).toBe(false);
      expect(
        (yield* ordinaryCall(BOT_TODO_UPSERT_MCP_TOOL, { title: "Should fail for non-bot" }))
          .isError,
      ).toBe(true);
      expect(
        readLink.get(botId, ordinaryLaunch.structuredContent?.threadId as string),
      ).toBeUndefined();
      expect(
        (yield* ordinaryCall("t3_thread_organize", { threadId: personal, action: "archive" }))
          .isError,
      ).toBe(false);
      expect((yield* Effect.promise(() => read(personal))).thread.archivedAt).not.toBeNull();
      expect(
        (yield* ordinaryCall("t3_thread_organize", {
          threadId: personal,
          action: "unarchive",
        })).isError,
      ).toBe(false);
      const ordinarySend = yield* ordinaryCall("t3_thread_send", {
        threadId: personal,
        message: "Ordinary message.",
      });
      expect(ordinarySend.isError).toBe(false);
      yield* ordinaryCall("t3_thread_wait", {
        threadId: personal,
        runId: ordinarySend.structuredContent?.runId,
      });
      expect(
        (yield* ordinaryCall("t3_thread_organize", { threadId: personal, action: "settle" }))
          .isError,
      ).toBe(false);
      expect((yield* Effect.promise(() => read(personal))).thread.settledOverride).toBe("settled");

      expect(yield* user[WS_METHODS.botsHandTo]({ botId, threadId: personal })).toMatchObject({
        relation: "handed_to",
      });
      expect(readLink.get(botId, personal)).toEqual({ relation: "handed_to" });
      yield* Effect.promise(async () => {
        (await gates.bot.promise).release();
        (await gates.ordinary.promise).release();
      });
      const acceptedOutcome = yield* user[WS_METHODS.botTodosSubscribe]({ botId }).pipe(
        Stream.map((items) =>
          items.find((item) => item.id === checkedId && item.status === "completed"),
        ),
        Stream.filter((item) => item !== undefined),
        Stream.runHead,
        Effect.timeout("12 seconds"),
      );
      expect(acceptedOutcome).toMatchObject({
        _tag: "Some",
        value: {
          completedBy: "bot",
          acceptance: "verified",
          resultSummary: "Fixture checkout was verified.",
        },
      });
      const projected = yield* Effect.promise(() => read(botThread));
      const reply = projected.messages.find(
        (message) => message.role === "assistant" && message.text === "Fixture work complete.",
      );
      expect(reply?.id).toBeTruthy();
      const scope = bots
        .prepare(
          "SELECT delivered_message_id FROM bot_todo_scopes WHERE todo_id = ? AND revision = 2",
        )
        .get(checkedId!);
      expect(scope?.delivered_message_id).toBe(reply!.id);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        RpcClient.layerProtocolSocket().pipe(
          Layer.provide(socketLayer),
          Layer.provide(RpcSerialization.layerJson),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);
