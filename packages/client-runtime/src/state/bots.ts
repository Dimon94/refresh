import { isBotConversationThread, WS_METHODS, type Bot, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export type BotConversationShellSummary = Pick<
  EnvironmentThreadShell,
  | "id"
  | "deletedAt"
  | "archivedAt"
  | "settledOverride"
  | "itemCount"
  | "visibleItemCount"
  | "latestUserMessageAt"
  | "latestRun"
>;

export function isEmptyBotConversationThread(
  shell: Pick<
    BotConversationShellSummary,
    "id" | "itemCount" | "visibleItemCount" | "latestUserMessageAt" | "latestRun"
  >,
): boolean {
  return (
    isBotConversationThread(shell.id) &&
    shell.itemCount === 0 &&
    shell.visibleItemCount === 0 &&
    shell.latestUserMessageAt === null &&
    shell.latestRun === null
  );
}

export function resolveBotActiveThreadId(
  bot: Pick<Bot, "conversationThreadId">,
  shells: ReadonlyArray<BotConversationShellSummary>,
): ThreadId | null {
  const currentId = bot.conversationThreadId;
  if (currentId === null) return null;
  const shell = shells.find((candidate) => candidate.id === currentId);
  if (!shell) return null;
  if (
    shell.deletedAt !== null ||
    shell.archivedAt !== null ||
    shell.settledOverride === "settled" ||
    isEmptyBotConversationThread(shell)
  ) {
    return null;
  }
  return shell.id;
}

export function createBotEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:bots",
    tag: WS_METHODS.botsSubscribe,
  });
  const templates = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:templates",
    tag: WS_METHODS.botTemplatesList,
  });
  const template = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:template",
    tag: WS_METHODS.botTemplatesGet,
  });
  const create = createEnvironmentRpcCommand(runtime, {
    label: "bots:create",
    tag: WS_METHODS.botsCreate,
  });
  const update = createEnvironmentRpcCommand(runtime, {
    label: "bots:update",
    tag: WS_METHODS.botsUpdate,
  });
  const setEnabled = createEnvironmentRpcCommand(runtime, {
    label: "bots:set-enabled",
    tag: WS_METHODS.botsSetEnabled,
  });
  const setScheduleEnabled = createEnvironmentRpcCommand(runtime, {
    label: "bots:schedule:set-enabled",
    tag: WS_METHODS.botSchedulesSetEnabled,
  });
  const remove = createEnvironmentRpcCommand(runtime, {
    label: "bots:remove",
    tag: WS_METHODS.botsRemove,
  });
  const openConversation = createEnvironmentRpcCommand(runtime, {
    label: "bots:open-conversation",
    tag: WS_METHODS.botsOpenConversation,
  });
  const resetConversation = createEnvironmentRpcCommand(runtime, {
    label: "bots:reset-conversation",
    tag: WS_METHODS.botsResetConversation,
  });
  const clearConversation = createEnvironmentRpcCommand(runtime, {
    label: "bots:clear-conversation",
    tag: WS_METHODS.botsClearConversation,
  });
  const listThreads = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:threads",
    tag: WS_METHODS.botsListThreads,
  });
  const importTemplate = createEnvironmentRpcCommand(runtime, {
    label: "bots:import-template",
    tag: WS_METHODS.botTemplatesImport,
    onSuccess: ({ environmentId }, registry) =>
      Effect.sync(() => registry.refresh(templates({ environmentId, input: {} }))),
  });
  const runs = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:bots:runs",
    tag: WS_METHODS.botRunsSubscribe,
  });
  const runningRuns = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:bots:running-runs",
    tag: WS_METHODS.botRunsSubscribeRunning,
  });
  const runNow = createEnvironmentRpcCommand(runtime, {
    label: "bots:run-now",
    tag: WS_METHODS.botRunsTrigger,
  });
  const activityRevision = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:bots:activity-revision",
    tag: WS_METHODS.botActivitySubscribe,
  });
  const activityList = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:activity",
    tag: WS_METHODS.botActivityList,
    refreshTrigger: ({ environmentId }) => activityRevision({ environmentId, input: {} }),
  });
  const activityGet = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:activity-detail",
    tag: WS_METHODS.botActivityGet,
    refreshTrigger: ({ environmentId }) => activityRevision({ environmentId, input: {} }),
  });
  const activityUndo = createEnvironmentRpcCommand(runtime, {
    label: "bots:activity-undo",
    tag: WS_METHODS.botActivityUndo,
  });
  return {
    handTo: createEnvironmentRpcCommand(runtime, {
      label: "bots:hand-to",
      tag: WS_METHODS.botsHandTo,
    }),
    threadAttribution: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:bots:thread-attribution",
      tag: WS_METHODS.botThreadAttribution,
    }),
    list,
    templates,
    template,
    create,
    update,
    setEnabled,
    setScheduleEnabled,
    remove,
    importTemplate,
    openConversation,
    resetConversation,
    clearConversation,
    listThreads,
    runs,
    runningRuns,
    runNow,
    activityList,
    activityGet,
    activityUndo,
    inbox: createInboxEnvironmentAtoms(runtime),
  };
}

function createInboxEnvironmentAtoms<R, E>(runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>) {
  const pendingCount = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:inbox:pending-count",
    tag: WS_METHODS.botInboxPendingCount,
  });
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:inbox:list",
    tag: WS_METHODS.botInboxList,
    refreshTrigger: ({ environmentId }) => pendingCount({ environmentId, input: {} }),
  });
  const source = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:inbox:source",
    tag: WS_METHODS.botInboxSourceOf,
  });
  const decide = createEnvironmentRpcCommand(runtime, {
    label: "inbox:decide",
    tag: WS_METHODS.botInboxDecide,
  });
  return { list, source, decide, pendingCount };
}
