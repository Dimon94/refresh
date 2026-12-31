import {
  BOT_TODO_COMPLETE_MCP_TOOL,
  BOT_TODO_LIST_MCP_TOOL,
  BOT_TODO_UPSERT_MCP_TOOL,
  BotNotImplementedError,
  BotTodoCompleteMcpInput,
  BotTodoListMcpInput,
  BotTodoUpsertMcpInput,
  REFRESH_BOTS_MCP_TOOL,
  RefreshBotsRequest,
} from "@t3tools/contracts/bots";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const sharedDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];

const RefreshBotsTool = Tool.make(REFRESH_BOTS_MCP_TOOL, {
  description: "Bot memory, rules, todos, runs & groups.",
  parameters: RefreshBotsRequest,
  success: Schema.Struct({ result: Schema.Json }),
  failure: Schema.Union([BotNotImplementedError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: sharedDependencies,
});

const BotTodoUpsertTool = Tool.make(BOT_TODO_UPSERT_MCP_TOOL, {
  description:
    "Create or update a user-facing Bot outcome todo before substantive work (1 per request, stable dedupeKey; skip chitchat).",
  parameters: BotTodoUpsertMcpInput,
  success: Schema.Struct({ result: Schema.Json }),
  failure: Schema.Union([BotNotImplementedError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: sharedDependencies,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const BotTodoCompleteTool = Tool.make(BOT_TODO_COMPLETE_MCP_TOOL, {
  description:
    "Stage the current Bot outcome for delivery. The host closes it after validating the current checklist and saving the final reply. A summary alone is a progress note.",
  parameters: BotTodoCompleteMcpInput,
  success: Schema.Struct({ result: Schema.Json }),
  failure: Schema.Union([BotNotImplementedError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: sharedDependencies,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const BotTodoListTool = Tool.make(BOT_TODO_LIST_MCP_TOOL, {
  description: "List this Bot's active and recently completed outcome todos.",
  parameters: BotTodoListMcpInput,
  success: Schema.Struct({ result: Schema.Json }),
  failure: Schema.Union([BotNotImplementedError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: sharedDependencies,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const BotsToolkit = Toolkit.make(
  RefreshBotsTool,
  BotTodoUpsertTool,
  BotTodoCompleteTool,
  BotTodoListTool,
);
