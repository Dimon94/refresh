import type { BotId } from "@t3tools/contracts/bots";
import type * as Effect from "effect/Effect";

import type { BotDatabase } from "../BotDatabase.ts";
import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { makeBotEvidence } from "./botEvidence.ts";

export { makeBotEvidence };

/** @deprecated Use makeBotEvidence from ./botEvidence.ts. */
export const makeCeoEvidence = (
  sql: BotDatabase["Service"],
  projections: ProjectionStoreV2["Service"],
  isMailMounted: (botId: BotId) => Effect.Effect<boolean>,
) => {
  const evidence = makeBotEvidence(sql, projections, isMailMounted);
  return {
    ...evidence,
    readCeoFollowUp: evidence.readBotFollowUp,
    readCeoActivity: evidence.readBotActivity,
  };
};
