import { describe, expect, it } from "vite-plus/test";

import { McpServerName } from "@t3tools/contracts/agentTools";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { MCP_TOOL_EXPOSURE_HEADER } from "@t3tools/provider-core/server/mcpSession";

import { acpMcpContext, acpUnnamedTextEndsInsideCode } from "./adapter.ts";

describe("acpMcpContext", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/t3",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });

  it("defaults bot threads to deferred-proxy when deferMcpTools is unset and leaves non-bot threads unchanged", () => {
    const baseSession = {
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
      providerSessionId: "session",
      providerInstanceId: ProviderInstanceId.make("claude-acp"),
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session",
      browserToolsAvailable: false,
    };
    const self = { command: "/usr/bin/t3", entrypoint: undefined };

    const botContext = acpMcpContext(
      { ...baseSession, botThread: true },
      self,
      true,
      undefined,
      undefined,
    );
    expect(botContext.bridgeToolExposure).toBe("deferred-proxy");
    expect(botContext.servers[0]).toMatchObject({
      name: "t3-code",
      env: expect.arrayContaining([{ name: "T3_ACP_MCP_TOOL_EXPOSURE", value: "deferred-proxy" }]),
    });
    expect(botContext.httpServers[0]).toMatchObject({
      type: "http",
      name: "t3-code",
      headers: expect.arrayContaining([
        { name: MCP_TOOL_EXPOSURE_HEADER, value: "deferred-proxy" },
      ]),
    });

    const userContext = acpMcpContext(
      { ...baseSession, botThread: false },
      self,
      true,
      undefined,
      undefined,
    );
    expect(userContext.bridgeToolExposure).toBeUndefined();
    expect(userContext.servers[0]).toMatchObject({
      name: "t3-code",
      env: expect.not.arrayContaining([
        expect.objectContaining({ name: "T3_ACP_MCP_TOOL_EXPOSURE" }),
      ]),
    });
    expect(userContext.httpServers[0]).toMatchObject({
      type: "http",
      name: "t3-code",
      headers: [{ name: "Authorization", value: "Bearer session" }],
    });
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});
