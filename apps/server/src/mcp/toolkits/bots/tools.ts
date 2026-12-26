import {
  BotNotImplementedError,
  REFRESH_BOTS_MCP_TOOL,
  RefreshBotsRequest,
  TASK_CHAIN_QUERY_TOOL,
  TaskChainQueryInput,
  TaskChainQueryResult,
} from "@t3tools/contracts/bots";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const RefreshBotsTool = Tool.make(REFRESH_BOTS_MCP_TOOL, {
  description: "Bot runs, groups and commitments.",
  parameters: RefreshBotsRequest,
  success: Schema.Struct({ result: Schema.Json }),
  failure: Schema.Union([BotNotImplementedError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
});

const TaskChainQueryTool = Tool.make(TASK_CHAIN_QUERY_TOOL, {
  description:
    "Read-only lookup of a Delegated Task chain by rootTaskId. Returns every task row sharing that root in root-first creation order, each layer's Requester and executor, stored Task Reports, per-task cost snapshots, and truthful chain cost aggregate. Returns found: false for unknown roots.",
  parameters: TaskChainQueryInput,
  success: TaskChainQueryResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

export const BotsToolkit = Toolkit.make(RefreshBotsTool, TaskChainQueryTool);
