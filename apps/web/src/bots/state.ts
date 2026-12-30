import * as Option from "effect/Option";
import { useContext } from "react";
import { useMessages } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { environmentThreadDetails, environmentThreadShells } from "../state/threads";
import { botsMessages } from "./messages";
import { toastManager } from "../components/ui/toast";
import {
  type DeskLedger,
  type OptimisticItemKey,
  isDeskItemHidden,
  reduceOptimisticLedger,
} from "./OptimisticDeskLedger";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  parseBotConversationThreadId,
  type BotGroupId,
  type BotRunId,
  type BotRunPage,
  type ScheduleId,
  type BotId,
} from "@t3tools/contracts/bots";
import {
  type EnvironmentId,
  type ThreadId,
  type RuntimeRequestId,
} from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { createBotEnvironmentAtoms } from "@t3tools/client-runtime/state/bots";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { useAtomCommand } from "../state/use-atom-command";

export const botEnvironment = createBotEnvironmentAtoms(connectionAtomRuntime);

export const primaryBotsAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  return environmentId ? get(botEnvironment.list({ environmentId, input: {} })) : null;
});

export const primaryRunningBotRunsAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  return environmentId
    ? get(botEnvironment.runningRuns({ environmentId, input: { includePending: true } }))
    : null;
});

export const primaryBotGroupsAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  return environmentId ? get(botEnvironment.groups.list({ environmentId, input: {} })) : null;
});

export type BotGroupDialogState =
  | { readonly mode: "create"; readonly environmentId?: EnvironmentId }
  | {
      readonly mode: "manage";
      readonly groupId: BotGroupId;
      readonly environmentId?: EnvironmentId;
    }
  | { readonly mode: "archived"; readonly environmentId?: EnvironmentId };

export const botGroupDialog = Atom.make<BotGroupDialogState | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("bots:group-dialog"),
);

export function openBotGroupDialog(state: BotGroupDialogState) {
  appAtomRegistry.set(botGroupDialog, state);
}

export const closeBotGroupDialog = () => appAtomRegistry.set(botGroupDialog, null);

export interface BotBoardDialogState {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
}

export const botBoardDialog = Atom.make<BotBoardDialogState | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("bots:board-dialog"),
);

export function openBotBoardDialog(state: BotBoardDialogState) {
  appAtomRegistry.set(botBoardDialog, state);
}

export const closeBotBoardDialog = () => appAtomRegistry.set(botBoardDialog, null);

export const inboxEnvironment = botEnvironment.inbox;

const primaryInboxPendingCountAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  return environmentId ? get(inboxEnvironment.pendingCount({ environmentId, input: {} })) : null;
});

type DialogView = "manage" | "activity" | "conversation" | "new";
export type BotDialogTab = "advanced" | "runs" | "schedule" | "home" | "settings" | "appearance";
export const botDialog = Atom.make<{
  view: DialogView;
  botId: BotId | undefined;
  templateId: string | undefined;
  environmentId?: EnvironmentId;
  tab?: BotDialogTab;
  runId?: BotRunId | undefined;
  scheduleId?: ScheduleId | undefined;
  runFilter?: BotRunPage["filter"];
} | null>(null).pipe(Atom.keepAlive, Atom.withLabel("bots:dialog"));

export function openBotDialog(
  view: DialogView,
  options?: {
    botId?: BotId;
    templateId?: string;
    environmentId?: EnvironmentId;
    tab?: BotDialogTab;
    runId?: BotRunId | undefined;
    scheduleId?: ScheduleId | undefined;
    runFilter?: BotRunPage["filter"];
  },
) {
  appAtomRegistry.set(botDialog, {
    view,
    ...options,
    botId: options?.botId,
    templateId: options?.templateId,
  });
}

export const closeBotDialog = () => appAtomRegistry.set(botDialog, null);

const noBots = Atom.make(null);

export function useBotConversation(environmentId: EnvironmentId, threadId: ThreadId) {
  const address = parseBotConversationThreadId(threadId);
  const isConversation = address !== null;
  const bots = useAtomValue(
    isConversation ? botEnvironment.list({ environmentId, input: {} }) : noBots,
  );
  const loaded = bots !== null && AsyncResult.isSuccess(bots);
  const bot = loaded ? bots.value.find((candidate) => candidate.id === address?.botId) : undefined;
  return { isConversation, bot, deleted: loaded && bot === undefined };
}

export function useOpenBotConversation(environmentId: EnvironmentId | null) {
  const navigate = useNavigate();
  const m = useMessages();
  const clearCommand = useAtomCommand(botEnvironment.clearConversation);
  const canClear = useAtomValue(
    environmentId ? botEnvironment.clearConversation.permissionAtom(environmentId) : noBots,
  );
  const navigateToWorkbench = async (
    targetEnvironmentId: EnvironmentId,
    botId: BotId,
    threadId?: ThreadId,
  ) =>
    navigate({
      to: "/bots/$environmentId/$botId",
      params: { environmentId: targetEnvironmentId, botId },
      search: threadId ? { threadId } : {},
    });
  const clear = async (botId: BotId, expectedThreadId: ThreadId | null, onCleared?: () => void) => {
    if (!environmentId) return;
    const result = await clearCommand({
      environmentId,
      input: { botId, expectedThreadId },
    });
    if (!AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "error",
        title: m(botsMessages.clearConversationFailed),
        description: thrownErrorMessage(squashAtomCommandFailure(result), m),
      });
      return;
    }
    appAtomRegistry.refresh(botEnvironment.listThreads({ environmentId, input: { botId } }));
    onCleared?.();
    await navigateToWorkbench(environmentId, botId);
  };
  return {
    canClear: canClear === true,
    clear,
    canReset: canClear === true,
    reset: clear,
    canOpen: environmentId !== null,
    open: async (botId: BotId, onOpen?: () => void) => {
      if (!environmentId) return;
      onOpen?.();
      await navigateToWorkbench(environmentId, botId);
    },
    openThread: async (botId: BotId, threadId: ThreadId, onOpen?: () => void) => {
      if (!environmentId) return;
      onOpen?.();
      await navigateToWorkbench(environmentId, botId, threadId);
    },
  };
}

export const activeDeskThreads = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    get(environmentThreadShells.threadShellsAtom).filter(
      (thread) =>
        thread.environmentId === environmentId &&
        thread.archivedAt == null &&
        thread.deletedAt == null,
    ),
  ),
);

export const deskInterrupts = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    get(activeDeskThreads(environmentId))
      .filter((thread) => thread.hasPendingApprovals || thread.hasPendingUserInput)
      .map((thread) => ({
        thread,
        requests: get(
          environmentThreadDetails.pendingRequestsAtom(scopeThreadRef(environmentId, thread.id)),
        ),
      })),
  ),
);

export const deskLedgerAtom = Atom.make<DeskLedger>(new Map()).pipe(Atom.keepAlive);
export const archiveKey = (environmentId: EnvironmentId, threadId: ThreadId): OptimisticItemKey =>
  `archive:${environmentId}:${threadId}`;
export const requestKey = (
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
): OptimisticItemKey => `request:${environmentId}:${threadId}:${requestId}`;

type InboxBadgeProjection = {
  environmentId: EnvironmentId | null;
  authoritative: number;
  visible: number;
  hidden: ReadonlySet<OptimisticItemKey>;
};

const inboxBadgeProjection = Atom.make((get): InboxBadgeProjection => {
  const environmentId = get(primaryEnvironmentIdAtom);
  const count = get(primaryInboxPendingCountAtom);
  const authoritative = count ? AsyncResult.getOrElse(count, () => 0) : 0;
  const ledger = get(deskLedgerAtom);
  const hidden = new Set(
    [...ledger].flatMap(([key, entry]) =>
      key.startsWith(`inbox:${environmentId}:`) && isDeskItemHidden(entry) ? [key] : [],
    ),
  );
  const previous = get.self<InboxBadgeProjection>();
  let visible = authoritative - hidden.size;
  // The count can acknowledge a decision before its refreshed page. Debit each local item once.
  if (hidden.size && Option.isSome(previous) && previous.value.environmentId === environmentId) {
    const before = previous.value;
    const submitted = [...hidden].filter((key) => !before.hidden.has(key)).length;
    const rolledBack = [...before.hidden].filter(
      (key) => ledger.get(key)?.phase === "failed",
    ).length;
    visible = Math.min(
      authoritative,
      before.visible - submitted + rolledBack + Math.max(0, authoritative - before.authoritative),
    );
  }
  return { environmentId, authoritative, visible: Math.max(0, visible), hidden };
});

export const primaryPendingBadgeCountAtom = Atom.make((get) => {
  const { environmentId, visible } = get(inboxBadgeProjection);
  if (!environmentId) return 0;
  const ledger = get(deskLedgerAtom);
  let total = visible;
  for (const { thread, requests } of get(deskInterrupts(environmentId))) {
    if (!requests || isDeskItemHidden(ledger.get(archiveKey(environmentId, thread.id)))) continue;
    for (const request of [...requests.approvals, ...requests.userInputs]) {
      if (!isDeskItemHidden(ledger.get(requestKey(environmentId, thread.id, request.requestId))))
        total++;
    }
  }
  return total;
});

export function useDeskCommand() {
  const registry = useContext(RegistryContext);
  const m = useMessages();
  return async (
    key: OptimisticItemKey,
    pending: Atom.Atom<boolean | null>,
    execute: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) => {
    const ledger = registry.get(deskLedgerAtom);
    const next = reduceOptimisticLedger(ledger, { type: "submit", key });
    if (next === ledger) return;
    registry.set(deskLedgerAtom, next);
    const result = await execute();
    const error = result._tag === "Failure" ? squashAtomCommandFailure(result) : null;
    registry.update(deskLedgerAtom, (current) =>
      reduceOptimisticLedger(
        current,
        result._tag === "Success"
          ? { type: "rpc_ok", key }
          : {
              type: "rpc_err",
              key,
              error,
              message: thrownErrorMessage(error, m) ?? m(botsMessages.actionFailed),
            },
      ),
    );
    const settled = registry.get(deskLedgerAtom).get(key);
    if (settled?.phase !== "converged") return;
    // A navigation keeps the submitting projection alive. A retry replaces its observation.
    const observation = Atom.make((get) =>
      get(deskLedgerAtom).get(key) !== settled
        ? "replaced"
        : get(pending) === false
          ? "removed"
          : "waiting",
    );
    const reconcile = () => {
      const status = registry.get(observation);
      if (status === "waiting") return;
      unsubscribe();
      if (status === "removed")
        registry.update(deskLedgerAtom, (current) => {
          const remaining = new Set(current.keys());
          remaining.delete(key);
          return reduceOptimisticLedger(current, {
            type: "projection_sync",
            authoritativePendingKeys: remaining,
          });
        });
    };
    const unsubscribe = registry.subscribe(observation, reconcile);
    reconcile();
  };
}
