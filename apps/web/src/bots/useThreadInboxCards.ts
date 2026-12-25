import { useAtomValue } from "@effect/atom-react";
import type { InboxItem } from "@t3tools/contracts/bots";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { inboxEnvironment } from "./state";

const noThreadInbox = Atom.make(null);

export function useThreadInboxCards(threadRef: ScopedThreadRef | null): ReadonlyArray<InboxItem> {
  const result = useAtomValue(
    threadRef === null
      ? noThreadInbox
      : inboxEnvironment.forThread({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        }),
  );
  if (result === null) return [];
  return AsyncResult.getOrElse(result, () => []);
}
