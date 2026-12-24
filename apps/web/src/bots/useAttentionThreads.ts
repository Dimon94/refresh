import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { createInboxReturnTracker } from "@t3tools/client-runtime/state/thread-inbox";
import { partitionThreadList } from "@t3tools/client-runtime/state/thread-list";
import { threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { useSyncExternalStore } from "react";

import {
  filterSidebarThreads,
  resolveThreadLastVisitedAt,
  useSnoozeWakeClock,
} from "../components/Sidebar.logic";
import { resolveSidebarThreadStatus } from "../components/sidebar/SidebarThreadRow";
import { useDelegatedUnderParent, useQuietThreadShells } from "../state/entities";
import { useUiStateStore } from "../uiStateStore";
import { deskInterrupts, primaryBotsAtom } from "./state";

type SidebarStatus = ReturnType<typeof resolveSidebarThreadStatus>;
type TopStatus = NonNullable<SidebarStatus["topStatus"]>;

export interface AttentionThread {
  readonly thread: EnvironmentThreadShell;
  readonly status: SidebarStatus["status"];
  readonly topStatus: TopStatus;
  readonly wokeAt: string | null;
}

const NEEDS_USER: Record<TopStatus["icon"], boolean> = {
  approval: true,
  input: true,
  action: true,
  request: true,
  failed: true,
  done: true,
  woke: true,
  working: false,
  waiting: false,
  connection: false,
};

const shellKey = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

/** Holds a thread back as briefly as the sidebar does when a run may be about to continue. */
const inboxReturns = createInboxReturnTracker();

const noInterrupts = Atom.make<Atom.Type<ReturnType<typeof deskInterrupts>>>([]);

/** `inboxReturnsVersion` is unread: React Compiler caches this call by its inputs. */
function partitionInbox(input: {
  readonly threads: EnvironmentThreadShell[];
  readonly now: string;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly inboxReturnsVersion: number;
}) {
  const inbox = inboxReturns.observe(input.threads);
  return partitionThreadList({
    threads: input.threads,
    now: input.now,
    delegatedUnderParent: input.delegatedUnderParent,
    workingShelfEnabled: true,
    isWorking: inbox.isWorking,
    inboxReturnAt: inbox.returnedAt,
  });
}

/** Sidebar threads whose badge asks for the user, minus those Home already shows as request cards. */
export function useAttentionThreads(environmentId: EnvironmentId | null): AttentionThread[] {
  const gt = useGT();
  const shells = useQuietThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const excludedEnvironmentIds = useUiStateStore((state) => state.sidebarExcludedEnvironmentIds);
  const lastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const bots = useAtomValue(primaryBotsAtom);
  const interrupts = useAtomValue(environmentId ? deskInterrupts(environmentId) : noInterrupts);
  const inboxReturnsVersion = useSyncExternalStore(
    inboxReturns.subscribe,
    inboxReturns.getSnapshot,
  );
  const now = new Date(useSnoozeWakeClock(shells)).toISOString();
  if (environmentId === null) return [];

  const threads = filterSidebarThreads(shells, {
    excludedEnvironmentIds: new Set(excludedEnvironmentIds),
    botEnvironmentId: environmentId,
    botProjectIds: new Set(
      bots?._tag === "Success" ? bots.value.map((bot) => bot.homeProjectId) : [],
    ),
  });
  const { pinnedThreads, activeThreads } = partitionInbox({
    threads,
    now,
    delegatedUnderParent,
    inboxReturnsVersion,
  });
  const carded = new Set(
    interrupts.flatMap(({ thread, requests }) =>
      requests && requests.approvals.length + requests.userInputs.length > 0
        ? [shellKey(thread)]
        : [],
    ),
  );
  return [...pinnedThreads, ...activeThreads].flatMap((thread) => {
    const key = shellKey(thread);
    if (carded.has(key)) return [];
    const wokeAt = threadWokeAt(thread, { now });
    const { status, topStatus } = resolveSidebarThreadStatus(
      thread,
      resolveThreadLastVisitedAt(thread.lastVisitedAt, lastVisitedAtById[key]),
      wokeAt,
      gt,
    );
    return topStatus && NEEDS_USER[topStatus.icon] ? [{ thread, status, topStatus, wokeAt }] : [];
  });
}
