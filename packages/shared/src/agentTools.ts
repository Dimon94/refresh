import type { ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { DELEGATED_TASK_MOUNT_ID, isBotHomeProject } from "@t3tools/contracts/bots";
import type { ServerSettings } from "@t3tools/contracts/settings";

import { mergeProjectDisabledSkills } from "./projectSettings.ts";

type EffectiveTools = Pick<ServerSettings, "disabledSkills" | "mcpServers">;

export function isSkillDisabled(disabledSkills: ReadonlyArray<string>, name: string): boolean {
  const lowered = name.toLowerCase();
  return disabledSkills.some((entry) => entry.toLowerCase() === lowered);
}

/** Whether T3 itself gives agents a server named `name`, on the environment or in any project. */
export function isT3McpServer(
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides">,
  name: string,
): boolean {
  return (
    Object.hasOwn(settings.mcpServers, name) ||
    Object.values(settings.projectSettingsOverrides).some(
      (project) => project?.mcpServers?.[name]?.transport !== undefined,
    )
  );
}

/**
 * Whether T3's agent sessions skip the agent's own server `name`. A server T3 gives agents has its
 * own switch in `mcpServers`, so the list never reaches it.
 */
export function isAgentMcpServerOff(
  settings: Pick<
    ServerSettings,
    "disabledAgentMcpServers" | "mcpServers" | "projectSettingsOverrides"
  >,
  name: string,
): boolean {
  return settings.disabledAgentMcpServers.includes(name) && !isT3McpServer(settings, name);
}

/** Whether a command server starts with every session. A project's own server has its own choice. */
export function mcpServerStartsEagerly(
  settings: Pick<ServerSettings, "eagerMcpServers" | "projectSettingsOverrides">,
  projectId: ProjectId | null | undefined,
  name: string,
): boolean {
  const own =
    projectId == null
      ? undefined
      : settings.projectSettingsOverrides[projectId]?.mcpServers?.[name];
  return (own?.transport && own.eager) ?? settings.eagerMcpServers.includes(name);
}

function switchesEqual(
  left: Readonly<Record<string, boolean>> | undefined,
  right: Readonly<Record<string, boolean>> | undefined,
): boolean {
  const entries = Object.entries(left ?? {});
  const other = right ?? {};
  return (
    entries.length === Object.keys(other).length &&
    entries.every(([name, on]) => Object.hasOwn(other, name) && other[name] === on)
  );
}

/** Equal overrides whatever their key order; absent and empty read alike. */
export function threadToolOverridesEqual(
  left: ThreadToolOverrides | undefined,
  right: ThreadToolOverrides | undefined,
): boolean {
  return (
    switchesEqual(left?.mcpServers, right?.mcpServers) &&
    switchesEqual(left?.skills, right?.skills) &&
    switchesEqual(left?.plugins, right?.plugins)
  );
}

/**
 * The plugins mounted for a thread: active plugins minus the ones a project or thread switch
 * unmounts; the thread's own switch wins over the project's either way. The reserved
 * host-native `bot-mail` mount is the opposite: off until a project or thread switches it on,
 * and never taken from the active plugin list.
 */
export function resolveMountedPlugins(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectId: ProjectId | null,
  overrides: ThreadToolOverrides | undefined,
  activePluginIds: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const project = projectId === null ? undefined : settings.projectSettingsOverrides[projectId];
  const mounted = activePluginIds.filter(
    (id) =>
      id !== DELEGATED_TASK_MOUNT_ID &&
      (overrides?.plugins?.[id] ?? project?.plugins?.[id] ?? true) === true,
  );
  const defaultDelegatedTasks = projectId !== null && isBotHomeProject(projectId);
  const delegatedTasks =
    overrides?.plugins?.[DELEGATED_TASK_MOUNT_ID] ??
    project?.plugins?.[DELEGATED_TASK_MOUNT_ID] ??
    defaultDelegatedTasks;
  return delegatedTasks === true ? [...mounted, DELEGATED_TASK_MOUNT_ID] : mounted;
}

/**
 * Settings' tools with a thread's overrides applied: the thread wins. A server
 * the settings don't define is skipped; skill names match ignoring case.
 */
export function applyThreadToolOverrides<Tools extends EffectiveTools>(
  effective: Tools,
  overrides: ThreadToolOverrides | undefined,
): Tools {
  const servers = overrides?.mcpServers ?? {};
  const skills = overrides?.skills ?? {};
  if (Object.keys(servers).length === 0 && Object.keys(skills).length === 0) return effective;
  const mcpServers = Object.fromEntries(
    Object.entries(effective.mcpServers).map(([name, server]) => [
      name,
      Object.hasOwn(servers, name) ? { ...server, enabled: servers[name]! } : server,
    ]),
  ) as Tools["mcpServers"];
  const disabledSkills = mergeProjectDisabledSkills(
    effective.disabledSkills,
    Object.fromEntries(Object.entries(skills).map(([name, on]) => [name, !on])),
  );
  return { ...effective, mcpServers, disabledSkills };
}
