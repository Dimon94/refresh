import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";

export interface ToolApprovalPolicyShape {
  readonly envForThread: (threadId: ThreadId) => Record<string, string>;
  readonly isToolApproved: (threadId: ThreadId, tool: string, args: unknown) => boolean;
  readonly isClaimThread: (threadId: ThreadId) => boolean;
}

/** Thread-level tool approval the host injects; adapters see no Bot concepts. */
export const ToolApprovalPolicy = Context.Reference<ToolApprovalPolicyShape>(
  "t3/orchestration-v2/ToolApprovalPolicy",
  {
    defaultValue: () => ({
      envForThread: () => ({}),
      isToolApproved: () => false,
      isClaimThread: () => false,
    }),
  },
);
