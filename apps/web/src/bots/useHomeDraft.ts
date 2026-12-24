import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useRef, useState } from "react";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { useHandleNewThread } from "../hooks/useHandleNewThread";

export function useHomeDraft(environmentId: EnvironmentId) {
  const { defaultProjectRef, handleNewThread } = useHandleNewThread();
  const projectRef = defaultProjectRef?.environmentId === environmentId ? defaultProjectRef : null;
  const projectKey = projectRef ? scopedProjectKey(projectRef) : null;
  const openDraftId = useComposerDraftStore((store) =>
    projectRef ? (store.getDraftThreadByProjectRef(projectRef)?.draftId ?? null) : null,
  );
  // A sent draft leaves the project's open drafts while it promotes; Home follows it to its thread.
  const [draftId, setDraftId] = useState<DraftId | null>(openDraftId);
  if (openDraftId !== null && openDraftId !== draftId) setDraftId(openDraftId);
  const draftSession = useComposerDraftStore((store) =>
    draftId === null ? null : store.getDraftSession(draftId),
  );
  const promotedTo = useComposerDraftStore((store) =>
    draftId === null ? null : store.getPromotedDraftRedirect(draftId),
  );

  const requestedFor = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the draft store holding the default project's new-thread draft that Home's composer edits
  useEffect(() => {
    if (projectRef === null || openDraftId !== null || draftSession !== null) return;
    if (requestedFor.current === projectKey) return;
    requestedFor.current = projectKey;
    void handleNewThread(projectRef, { navigate: false });
  }, [projectRef, projectKey, openDraftId, draftSession, handleNewThread]);

  return { draftId, draftSession, promotedTo, hasProject: projectRef !== null };
}
