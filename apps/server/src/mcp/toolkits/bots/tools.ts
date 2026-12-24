import {
  BotNotImplementedError,
  REFRESH_BOTS_MCP_TOOL,
  RefreshBotsRequest,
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

export const BotsToolkit = Toolkit.make(RefreshBotsTool);
