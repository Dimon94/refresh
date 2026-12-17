import {
  BotNotImplementedError,
  OrchestratorMcpFailure,
  REFRESH_BOTS_MCP_TOOL,
  RefreshBotsRequest,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const RefreshBotsTool = Tool.make(REFRESH_BOTS_MCP_TOOL, {
  description:
    "Refresh Bots, schedules, runs and topics. Coordinators use groupId, reuse dispatchId on retries and confirm stuck via list_runs before repair.",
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
