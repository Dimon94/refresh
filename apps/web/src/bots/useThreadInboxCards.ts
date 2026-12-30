import type { InboxItem } from "@t3tools/contracts/bots";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useEnvironmentQueryData } from "../state/query";
import { inboxEnvironment } from "./state";

const NO_INBOX_ITEMS: ReadonlyArray<InboxItem> = [];

export function useThreadInboxCards(ref: ScopedThreadRef | null): ReadonlyArray<InboxItem> {
  return (
    useEnvironmentQueryData(
      ref === null
        ? null
        : inboxEnvironment.forThread({
            environmentId: ref.environmentId,
            input: { threadId: ref.threadId },
          }),
    ) ?? NO_INBOX_ITEMS
  );
}
