import { isBotHomeProject, type BotId } from "@t3tools/contracts/bots";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as SqlClient from "effect/sql/SqlClient";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";

const HEARTBEAT_MAX_CHARS = 4_000;

export const BOT_SYSTEM_RULES = `## Bot System Rules (Refresh)

- Your home directory holds your identity, working plan (\`HEARTBEAT.md\`), and daily notes (\`notes/YYYY-MM-DD.md\`). It does not contain business project source code.
- Be resourceful before asking: inspect live state, check configured projects and teammates, and return with answers or concrete progress. Never push reversible operational chores back to the user when you can delegate or execute them.
- Subagent vs Project Execution Thread:
  - Use \`delegate_task\` (subagent) for lightweight research, analysis, or isolated helper tasks scoped to your own reasoning.
  - Use \`t3_thread_launch\` (top-level execution thread) for coding, bug fixes, site/infra/Yab operations, or multi-step work belonging to a configured Refresh project. Pick the matching \`projectId\` from Configured Refresh Projects below (or \`t3_project_list\`), pass \`notifyOnCompletion: true\`, and track progress with \`t3_thread_read\`, \`t3_thread_send\`, and \`t3_thread_organize\` (\`action: "settle"\`). For Bots, this overrides the generic rule restricting \`t3_thread_launch\` to user-requested threads.
- Working plan and memory: \`MEMORY.md\` is managed by Refresh BotMemory (\`bot_recall\`, \`propose_observation\`, \`propose_inference\`); never edit \`MEMORY.md\` directly. You own \`HEARTBEAT.md\` and \`notes/YYYY-MM-DD.md\` in your home directory and may read and update them freely.`;

export const BOT_HEARTBEAT_TEMPLATE = `# Heartbeat Plan

Track active goals, recurring checks, and open follow-ups here.
`;

export const buildBotRuntimeContext = Effect.fn("BotRuntimeContext.build")(function* (input: {
  readonly botId: BotId;
  readonly homeDir: string;
  readonly sql: SqlClient.SqlClient;
  readonly projectStore?: Option.Option<ProjectStore.ProjectStoreV2["Service"]>;
  readonly fs?: Option.Option<FileSystem.FileSystem>;
  readonly path?: Path.Path;
}) {
  const sections: string[] = [BOT_SYSTEM_RULES];

  const projectStore =
    input.projectStore ?? (yield* Effect.serviceOption(ProjectStore.ProjectStoreV2));
  if (Option.isSome(projectStore)) {
    const rows = yield* projectStore.value.list().pipe(Effect.orElseSucceed(() => [] as const));
    const configured = rows
      .filter(
        (row) =>
          row.deletedAt === null &&
          row.archivedAt === null &&
          !isBotHomeProject(row.projectId) &&
          row.title !== "No project",
      )
      .toSorted((a, b) => a.title.localeCompare(b.title));
    if (configured.length > 0) {
      sections.push(
        [
          "## Configured Refresh Projects",
          ...configured.map(
            (row) => `- ${row.title} (projectId: ${row.projectId}, path: ${row.workspaceRoot})`,
          ),
        ].join("\n"),
      );
    }
  }

  const peers = yield* input.sql<{ id: string; name: string; status: string }>`
    SELECT id, name, status FROM bots
    WHERE status <> 'deleted' AND id <> ${input.botId}
    ORDER BY name ASC
  `.pipe(Effect.orElseSucceed(() => [] as const));
  if (peers.length > 0) {
    sections.push(
      [
        "## Team Roster (Other Bots)",
        ...peers.map((peer) => `- ${peer.name} (botId: ${peer.id}, status: ${peer.status})`),
      ].join("\n"),
    );
  }

  const fs = input.fs ?? (yield* Effect.serviceOption(FileSystem.FileSystem));
  const path = input.path ?? Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
  if (Option.isSome(fs) && path !== undefined) {
    const heartbeatPath = path.join(input.homeDir, "HEARTBEAT.md");
    const heartbeat = yield* fs.value
      .readFileString(heartbeatPath)
      .pipe(Effect.orElseSucceed(() => ""));
    const trimmed = heartbeat.trim();
    if (trimmed.length > 0 && trimmed !== BOT_HEARTBEAT_TEMPLATE.trim()) {
      sections.push(`## Working Plan (HEARTBEAT.md)\n${trimmed.slice(0, HEARTBEAT_MAX_CHARS)}`);
    }
  }

  return sections.join("\n\n");
});
