import { assert, it } from "@effect/vitest";
import {
  DELEGATED_TASK_MOUNT_ID,
  TASK_CHAIN_QUERY_TOOL,
  type BotId,
  type BotRunId,
  botConversationThreadId,
} from "@t3tools/contracts/bots";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { DELEGATED_TASK_TOOLS } from "../bots/mail/BotMail.ts";
import { isClaimToolApproved, registerBotRunThread } from "../bots/run/botRunEnv.ts";
import * as McpToolExposure from "./McpToolExposure.ts";

const tool = (
  name: string,
  description: string,
  extra?: Partial<McpToolExposure.SearchableTool>,
): McpToolExposure.SearchableTool => ({
  name,
  description,
  inputSchema: { type: "object", properties: {} },
  ...extra,
});

const exposure = (tools: ReadonlyArray<McpToolExposure.SearchableTool>) => {
  const service = McpToolExposure.make(Effect.succeed(tools), () => Effect.void);
  return {
    ...service,
    search: (providerSessionId: string, query: string, options?: McpToolExposure.SearchOptions) =>
      service.search(providerSessionId, query, options).pipe(Effect.map((result) => result.tools)),
  };
};

it.effect("finds tools through contiguous Chinese keywords", () =>
  Effect.gen(function* () {
    const service = exposure([
      tool("plugin_venture_os_propose_domain_launch", "提交站点候选域名短名单与域名注册查询"),
      tool("t3_thread_list", "List threads newest first."),
    ]);

    const hits = yield* service.search("session-1", "域名注册");
    assert.deepStrictEqual(
      hits.map(({ name }) => name),
      ["plugin_venture_os_propose_domain_launch"],
    );

    const misses = yield* service.search("session-1", "不存在的需求词");
    assert.deepStrictEqual(misses, []);
  }),
);

it.effect("single Chinese characters and pure noise never score", () =>
  Effect.gen(function* () {
    const service = exposure([
      tool("plugin_venture_os_record_ledger_entry", "向公司账本记录一笔收支"),
    ]);
    const hits = yield* service.search("session-1", "账");
    assert.deepStrictEqual(hits, []);
  }),
);

it.effect("matches plugin ids by exact name and by keyword", () =>
  Effect.gen(function* () {
    const service = exposure([
      tool("plugin_venture_os_kw_screen", "执行每日找词初筛", {
        pluginId: "venture-os",
        pluginTitle: "Venture OS",
      }),
      tool("t3_project_list", "List projects."),
    ]);

    const byId = yield* service.search("session-1", "venture-os");
    assert.isTrue(byId.some(({ name }) => name === "plugin_venture_os_kw_screen"));

    const byKeyword = yield* service.search("session-1", "kw_screen");
    assert.deepStrictEqual(
      byKeyword.map(({ name }) => name),
      ["plugin_venture_os_kw_screen"],
    );
  }),
);

it.effect("scope browsing lists one plugin's mounted tools only", () =>
  Effect.gen(function* () {
    const service = exposure([
      tool("plugin_venture_os_a", "first", { pluginId: "venture-os" }),
      tool("plugin_venture_os_b", "second", { pluginId: "venture-os" }),
      tool("plugin_other_c", "third", { pluginId: "other" }),
      tool("t3_project_list", "List projects."),
    ]);

    const hits = yield* service.search("session-1", "ignored", { scope: "plugin:venture-os" });
    assert.deepStrictEqual(
      hits.map(({ name }) => name),
      ["plugin_venture_os_a", "plugin_venture_os_b"],
    );
  }),
);

it.effect("the per-request mount gate drops unmounted plugin tools from every hit set", () =>
  Effect.gen(function* () {
    const service = exposure([
      tool("plugin_venture_os_kw_screen", "执行每日找词初筛", { pluginId: "venture-os" }),
      tool("t3_project_list", "List projects."),
    ]);

    const visible = yield* service.search("session-1", "kw_screen", {
      mountedPluginIds: new Set(["venture-os"]),
    });
    assert.deepStrictEqual(visible.length, 1);

    const hidden = yield* service.search("session-1", "kw_screen", {
      mountedPluginIds: new Set(),
    });
    assert.deepStrictEqual(hidden, []);
  }),
);

it.effect("mounting a prefix sibling never leaks the unmounted plugin's tools", () =>
  Effect.gen(function* () {
    // `venture` normalized is a strict prefix of `venture_os`: name-prefix gates
    // leak the unmounted plugin, exact plugin-id gates do not.
    const service = exposure([
      tool("plugin_venture_scan", "scan", { pluginId: "venture" }),
      tool("plugin_venture_os_kw_screen", "执行每日找词初筛", { pluginId: "venture-os" }),
    ]);

    const hits = yield* service.search("session-1", "kw_screen scan", {
      mountedPluginIds: new Set(["venture"]),
    });
    assert.deepStrictEqual(
      hits.map((hit) => hit.name),
      ["plugin_venture_scan"],
    );

    const scoped = yield* service.search("session-1", "", {
      scope: "plugin:venture-os",
      mountedPluginIds: new Set(["venture"]),
    });
    assert.deepStrictEqual(scoped, []);
  }),
);

it.effect("catalog entries and the disclosure tools themselves never search", () =>
  Effect.gen(function* () {
    const service = exposure([
      tool("plugin_catalog__venture_os", "Mounted plugin catalog entry.", {
        pluginId: "venture-os",
      }),
      tool("tool_search", "Find tools."),
      tool("tool_call", "Call a tool."),
      tool("t3_project_list", "List projects."),
    ]);
    const hits = yield* service.search("session-1", "catalog tool", {});
    assert.deepStrictEqual(hits, []);
  }),
);

it.effect("deferred-proxy inlines schemas inside the byte budget without truncation", () =>
  Effect.gen(function* () {
    const bigSchema = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 60 }, (_, index) => [
          `field_${index}_with_a_long_descriptive_name`,
          { type: "string", description: "A long description padding the schema. ".repeat(4) },
        ]),
      ),
    };
    const service = exposure([
      tool("match_big", "big schema match", { inputSchema: bigSchema }),
      tool("match_small", "small schema match"),
    ]);

    const hits = yield* service.search("session-1", "match", { mode: "deferred-proxy" });
    const encoded = Buffer.byteLength(JSON.stringify({ tools: hits }), "utf8");
    assert.isAtMost(encoded, 8_000);
    for (const hit of hits) {
      const schema = hit.inputSchema as { properties?: Record<string, unknown> } | undefined;
      if (hit.name === "match_big" && schema !== undefined) {
        assert.isTrue(
          Object.keys(schema.properties ?? {}).length === 60,
          "a schema that fits the budget survives intact",
        );
      }
    }
    assert.isTrue(hits.length >= 1);
  }),
);

it.effect("delegated task tools search only while the delegated task plugin is mounted", () =>
  Effect.gen(function* () {
    const service = exposure([...DELEGATED_TASK_TOOLS, tool("t3_project_list", "List projects.")]);

    for (const mountedPluginIds of [new Set<string>(), new Set(["venture-os"])]) {
      const byKeyword = yield* service.search("session-1", "delegated task", { mountedPluginIds });
      assert.deepStrictEqual(byKeyword, []);
      const scoped = yield* service.search("session-1", "", {
        scope: "plugin:bot-mail",
        mountedPluginIds,
      });
      assert.deepStrictEqual(scoped, []);
    }

    const mountedPluginIds = new Set([DELEGATED_TASK_MOUNT_ID]);
    const byKeyword = yield* service.search("session-1", "delegated task", { mountedPluginIds });
    assert.isTrue(
      byKeyword.some(({ name }) => name === "plugin_delegated_task_send") &&
        byKeyword.some(({ name }) => name === "plugin_delegated_task_status"),
    );
    const scoped = yield* service.search("session-1", "", {
      scope: "plugin:bot-mail",
      mountedPluginIds,
    });
    assert.deepStrictEqual(
      scoped.map(({ name }) => name),
      ["plugin_delegated_task_send", "plugin_delegated_task_status"],
    );
  }),
);

it.effect("external tools passed via externalTools are found by keyword and by server name", () =>
  Effect.gen(function* () {
    const externalTools = [
      tool("mcp__logs__tail", "Tail the most recent deploy log lines.", { server: "logs" }),
      tool("query_range", "Query a metric range.", { server: "metrics" }),
    ];
    const service = exposure([tool("t3_project_list", "List projects.")]);

    const byKeyword = yield* service.search("session-1", "tail", { externalTools });
    assert.deepStrictEqual(
      byKeyword.map(({ name }) => name),
      ["mcp__logs__tail"],
    );

    // `query_range` never mentions "metrics" in its name or description: only the
    // server field can score this hit.
    const byServer = yield* service.search("session-1", "metrics", { externalTools });
    assert.deepStrictEqual(
      byServer.map(({ name }) => name),
      ["query_range"],
    );
  }),
);

it.effect('scope "mcp" lists one entry per server and loads nothing', () =>
  Effect.gen(function* () {
    const externalTools = [
      tool("mcp__logs__tail", "Tail logs.", { server: "logs" }),
      tool("mcp__logs__search", "Search logs.", { server: "logs" }),
      tool("mcp__metrics__query", "Query metrics.", { server: "metrics" }),
    ];
    const service = exposure([]);

    const hits = yield* service.search("session-1", "ignored", {
      scope: "mcp",
      externalTools,
    });
    assert.deepStrictEqual(hits, [
      { name: "mcp:logs", description: '2 tools. Browse with tool_search scope "mcp:logs".' },
      {
        name: "mcp:metrics",
        description: '1 tools. Browse with tool_search scope "mcp:metrics".',
      },
    ]);

    assert.isFalse(service.isListed("session-1", "mcp__logs__tail", "deferred"));
    assert.isFalse(service.isListed("session-1", "mcp__logs__search", "deferred"));
    assert.isFalse(service.isListed("session-1", "mcp__metrics__query", "deferred"));
  }),
);

it.effect('scope "mcp:logs" lists only that server\'s tools and deferred mode loads them', () =>
  Effect.gen(function* () {
    const externalTools = [
      tool("mcp__logs__tail", "Tail logs.", { server: "logs" }),
      tool("mcp__logs__search", "Search logs.", { server: "logs" }),
      tool("mcp__metrics__query", "Query metrics.", { server: "metrics" }),
    ];
    const service = exposure([]);

    const hits = yield* service.search("session-1", "ignored", {
      scope: "mcp:logs",
      externalTools,
    });
    assert.deepStrictEqual(
      hits.map(({ name }) => name),
      ["mcp__logs__tail", "mcp__logs__search"],
    );

    assert.isTrue(service.isListed("session-1", "mcp__logs__tail", "deferred"));
    assert.isTrue(service.isListed("session-1", "mcp__logs__search", "deferred"));
    assert.isFalse(service.isListed("session-1", "mcp__metrics__query", "deferred"));
  }),
);

it.effect("mcp_catalog never appears in results and is listed in every mode", () =>
  Effect.gen(function* () {
    const service = exposure([
      tool("mcp_catalog", "External MCP catalog entry."),
      tool("t3_project_list", "List projects."),
    ]);
    const externalTools = [
      tool("mcp_catalog", "External catalog duplicate.", { server: "logs" }),
      tool("mcp__logs__tail", "Tail logs.", { server: "logs" }),
    ];

    const hits = yield* service.search("session-1", "catalog entry duplicate", { externalTools });
    assert.deepStrictEqual(hits, []);

    const scoped = yield* service.search("session-1", "ignored", {
      scope: "mcp:logs",
      externalTools,
    });
    assert.deepStrictEqual(
      scoped.map(({ name }) => name),
      ["mcp__logs__tail"],
    );

    assert.isTrue(service.isListed("session-1", "mcp_catalog", "deferred"));
    assert.isTrue(service.isListed("session-1", "mcp_catalog", "deferred-proxy"));
  }),
);

it.effect("externalCatalogEntry names at most 8 servers and stays inside the byte budget", () =>
  Effect.sync(() => {
    const twelve = Array.from({ length: 12 }, (_, index) => `server-${index}`);
    const entry = McpToolExposure.externalCatalogEntry(twelve);
    assert.strictEqual(entry.name, "mcp_catalog");
    assert.isTrue(entry.description.includes(twelve.slice(0, 8).join(", ")));
    assert.isFalse(entry.description.includes("server-8"));
    assert.isTrue(entry.description.includes("+4 more. Browse with"));
    assert.isAtMost(
      Buffer.byteLength(entry.description, "utf8"),
      McpToolExposure.MAX_CATALOG_DESCRIPTION_BYTES,
    );

    const longNamed = Array.from(
      { length: 200 },
      (_, index) => `服务器-${index}-${"长".repeat(60)}`,
    );
    const big = McpToolExposure.externalCatalogEntry(longNamed);
    assert.isAtMost(
      Buffer.byteLength(big.description, "utf8"),
      McpToolExposure.MAX_CATALOG_DESCRIPTION_BYTES,
    );
  }),
);

it.effect("isListed exposes catalog entries in every mode but tools only as loaded", () =>
  Effect.gen(function* () {
    const service = exposure([]);
    assert.isTrue(service.isListed("session-1", "plugin_catalog__venture_os", "deferred-proxy"));
    assert.isTrue(service.isListed("session-1", "plugin_catalog__venture_os", "deferred"));
    assert.isFalse(service.isListed("session-1", "tool_call", "deferred"));
    assert.isTrue(service.isListed("session-1", "tool_call", "deferred-proxy"));

    const loading = exposure([tool("plugin_x_y", "x y plugin tool")]);
    yield* loading.search("session-1", "plugin_x_y");
    assert.isTrue(loading.isListed("session-1", "plugin_x_y", "deferred"));
    assert.isFalse(loading.isListed("session-1", "plugin_x_y", "deferred-proxy"));
  }),
);

it("isListed exposes cross-project coordination tools directly for bots only", () => {
  const service = exposure([]);
  for (const name of [
    "t3_project_list",
    "t3_thread_list",
    "t3_thread_launch",
    "t3_thread_read",
    "t3_thread_send",
  ]) {
    assert.isFalse(service.isListed("session-1", name, "deferred", false));
    assert.isFalse(service.isListed("session-1", name, "deferred-proxy", false));
    assert.isTrue(service.isListed("session-1", name, "deferred", true));
    assert.isTrue(service.isListed("session-1", name, "deferred-proxy", true));
  }
});

it.effect("DD-1016 task_chain_query is exposed without mounting Delegated Tasks", () =>
  Effect.gen(function* () {
    const queryTool = tool(
      TASK_CHAIN_QUERY_TOOL,
      "Read-only lookup of a Delegated Task chain by rootTaskId.",
    );
    const service = exposure([...DELEGATED_TASK_TOOLS, queryTool]);

    assert.isTrue(service.isListed("session-1", TASK_CHAIN_QUERY_TOOL, "deferred", true));
    assert.isTrue(service.isListed("session-1", TASK_CHAIN_QUERY_TOOL, "deferred-proxy", true));
    assert.isFalse(service.isListed("session-1", TASK_CHAIN_QUERY_TOOL, "deferred", false));

    const unmounted = new Set<string>();
    const found = yield* service.search("session-1", "task_chain_query", {
      mountedPluginIds: unmounted,
    });
    assert.deepEqual(
      found.map(({ name }) => name),
      [TASK_CHAIN_QUERY_TOOL],
    );
    const sendSearch = yield* service.search("session-1", "plugin_delegated_task_send", {
      mountedPluginIds: unmounted,
    });
    assert.deepEqual(sendSearch, []);

    const unclaimedThread = "bot-run-unclaimed-thread" as ThreadId;
    const claimedThread = "bot-run-claimed-thread" as ThreadId;
    const conversationThread = botConversationThreadId("reporter" as BotId, 1);
    const unregisterUnclaimed = registerBotRunThread(
      unclaimedThread,
      "run-unclaimed" as BotRunId,
      false,
      [],
    );
    const unregisterClaimed = registerBotRunThread(
      claimedThread,
      "run-claimed" as BotRunId,
      true,
      [],
    );
    try {
      assert.isTrue(
        isClaimToolApproved(unclaimedThread, TASK_CHAIN_QUERY_TOOL, { rootTaskId: "root-1" }),
      );
      assert.isTrue(
        isClaimToolApproved(claimedThread, TASK_CHAIN_QUERY_TOOL, { rootTaskId: "root-1" }),
      );
      assert.isTrue(
        isClaimToolApproved(conversationThread, TASK_CHAIN_QUERY_TOOL, { rootTaskId: "root-1" }),
      );
      assert.isFalse(
        isClaimToolApproved("ordinary-thread" as ThreadId, TASK_CHAIN_QUERY_TOOL, {
          rootTaskId: "root-1",
        }),
      );
    } finally {
      unregisterUnclaimed();
      unregisterClaimed();
    }
  }),
);
