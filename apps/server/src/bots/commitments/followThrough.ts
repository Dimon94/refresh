import { BotValidationError, type BotId, type CoordinatorFollowUp } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type { BotDatabase } from "../BotDatabase.ts";

export const followThroughDelay = 45 * 60_000;
export const followThroughLimit = 3;

// These keys must also find receipts written by the DD-923 plugin planner.
export const followThroughKey = (subjectId: string, openedAt: string, slot: number) =>
  JSON.stringify([subjectId, openedAt, slot]);

export const followThroughInboxKey = (groupId: string, subjectId: string, openedAt: string) =>
  JSON.stringify(["ceo-stall", groupId, subjectId, openedAt]);

function readFollowThroughKey(key: string, groupId: string, kind: "dispatch" | "inbox") {
  try {
    const parsed: unknown = JSON.parse(key);
    if (!Array.isArray(parsed)) return undefined;
    const subjectId: unknown = parsed[kind === "dispatch" ? 0 : 2];
    const openedAt: unknown = parsed[kind === "dispatch" ? 1 : 3];
    if (typeof subjectId !== "string" || typeof openedAt !== "string") return undefined;
    if (kind === "inbox") {
      if (key !== followThroughInboxKey(groupId, subjectId, openedAt)) return undefined;
    } else {
      const slot: unknown = parsed[2];
      if (
        typeof slot !== "number" ||
        slot < 0 ||
        slot > followThroughLimit ||
        !Number.isInteger(slot) ||
        key !== followThroughKey(subjectId, openedAt, slot)
      )
        return undefined;
    }
    return { subjectId, openedAt };
  } catch {
    return undefined;
  }
}

export const ownsFollowThrough = Effect.fn("BotCommitments.ownsFollowThrough")(function* (
  sql: BotDatabase["Service"],
  groupId: string,
  key: string,
  kind: "dispatch" | "inbox",
  hostScope?: { readonly coordinator: BotId; readonly generation: number },
) {
  const identity = readFollowThroughKey(key, groupId, kind);
  if (!identity) return hostScope === undefined;
  const [work] = yield* sql<{ coordinator: BotId; generation: number }>`
    SELECT coordinator,generation FROM bot_commitment_coordinator_work WHERE group_id=${groupId}
      AND subject_id=${identity.subjectId} AND opened_at=${identity.openedAt}
  `.pipe(Effect.orDie);
  return hostScope
    ? work?.coordinator === hostScope.coordinator && work.generation === hostScope.generation
    : work === undefined;
});

export const adoptFollowThrough = Effect.fn("BotCommitments.adoptFollowThrough")(function* (
  sql: BotDatabase["Service"],
  request: CoordinatorFollowUp,
  scope: { readonly coordinator: BotId; readonly generation: number },
) {
  const { groupId, botId, subjectId, openedAt } = request;
  const now = yield* Clock.currentTimeMillis;
  let due = Date.parse(openedAt);
  if (!Number.isFinite(due) || due > now)
    return yield* new BotValidationError({ message: "Invalid work start time." });
  const slots = Array.from({ length: followThroughLimit + 1 }, (_, slot) =>
    followThroughKey(subjectId, openedAt, slot),
  );
  const dedupeKey = followThroughInboxKey(groupId, subjectId, openedAt);
  const receipts = yield* sql<{
    dispatch_id: string;
    target: BotId;
    coordinator: BotId;
    started_at: string | null;
  }>`
    SELECT d.dispatch_id,d.target,d.coordinator,r.started_at FROM bot_group_dispatch d
    LEFT JOIN bot_runs r ON r.id=d.run_id AND r.bot_id=d.target
    WHERE d.group_id=${groupId} AND d.dispatch_id IN ${sql.in(slots)}
  `;
  const byKey = new Map(receipts.map((receipt) => [receipt.dispatch_id, receipt]));
  for (const key of slots.slice(0, receipts.length)) {
    const prior = byKey.get(key);
    const at = prior?.started_at == null ? NaN : Date.parse(prior.started_at);
    if (
      !prior ||
      prior.target !== botId ||
      prior.coordinator !== scope.coordinator ||
      !Number.isFinite(at) ||
      at < due ||
      at > now
    )
      return yield* new BotValidationError({
        message: "The existing follow-through receipts could not be verified.",
      });
    due = at + followThroughDelay;
  }
  yield* sql`
    INSERT INTO bot_commitment_coordinator_work(group_id,subject_id,opened_at,target,coordinator,generation)
    VALUES(${groupId},${subjectId},${openedAt},${botId},${scope.coordinator},${scope.generation})
    ON CONFLICT DO NOTHING
  `;
  const [owned] = yield* sql`
    SELECT 1 FROM bot_commitment_coordinator_work WHERE group_id=${groupId}
      AND subject_id=${subjectId} AND opened_at=${openedAt}
      AND target=${botId} AND coordinator=${scope.coordinator} AND generation=${scope.generation}
  `;
  if (!owned) return yield* new BotValidationError({ message: "Coordinator access denied." });
  const [escalated] = yield* sql`
    SELECT 1 FROM topic_messages WHERE topic='refresh.inbox' AND dedupe_key=${dedupeKey}
      AND json_extract(source_json,'$.kind')='bot_run'
      AND json_extract(source_json,'$.botId')=${scope.coordinator}
  `;
  if (escalated || now < due) return { kind: "wait" } as const;
  const next = slots[receipts.length];
  return next === undefined
    ? ({ kind: "escalate", dedupeKey } as const)
    : ({ kind: "dispatch", id: next, n: receipts.length } as const);
});
