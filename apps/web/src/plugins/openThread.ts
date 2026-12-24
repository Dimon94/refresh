import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { getMessages, msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { resolveThreadOpenRoute } from "../lib/sideChatPane";
import { readThreadShell } from "../state/entities";
import { buildThreadRouteParams } from "../threadRoutes";

export type PluginThreadRouteParams = ReturnType<typeof buildThreadRouteParams>;

export interface OpenPluginThreadContext {
  readonly environmentId: EnvironmentId | null;
  readonly navigate?: (params: PluginThreadRouteParams) => Promise<unknown> | unknown;
  readonly readShell?: (
    ref: ScopedThreadRef,
  ) => Pick<EnvironmentThreadShell, "deletedAt" | "lineage"> | null;
  readonly onToast?: (toastId: ReturnType<typeof toastManager.add>) => void;
}

async function showMissingThreadToast(
  onToast?: (toastId: ReturnType<typeof toastManager.add>) => void,
): Promise<void> {
  const m = await getMessages();
  const toastId = toastManager.add({
    type: "info",
    title: m(msg("Thread does not exist or has been deleted")),
  });
  onToast?.(toastId);
}

export async function openPluginThread(
  threadId: string,
  context?: OpenPluginThreadContext,
): Promise<boolean> {
  const trimmedThreadId = threadId.trim();
  const environmentId = context?.environmentId ?? null;
  const navigate = context?.navigate;
  if (trimmedThreadId.length === 0 || environmentId === null || navigate === undefined) {
    await showMissingThreadToast(context?.onToast);
    return false;
  }

  const threadRef = scopeThreadRef(environmentId, trimmedThreadId as ThreadId);
  const readShell = context?.readShell ?? readThreadShell;
  const shell = readShell(threadRef);
  if (shell === null || shell.deletedAt !== null) {
    await showMissingThreadToast(context?.onToast);
    return false;
  }

  const routeRef = resolveThreadOpenRoute(threadRef, shell, false);
  await navigate(buildThreadRouteParams(routeRef));
  return true;
}
