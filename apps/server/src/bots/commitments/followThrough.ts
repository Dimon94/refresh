import { BotValidationError, type BotId, type CoordinatorFollowUp } from "@t3tools/contracts/bots";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type { BotDatabase } from "../BotDatabase.ts";

export const followThroughDelay = 45 * 60_000;
export const followThroughLimit = 3;

// These keys must also find receipts written by the DD-923 plugin planner.
export const followThroughKey = (subjectId: string, openedAt: string, slot: number) =>
  JSON.stringify([subjectId, openedAt, slot]);

export const FOLLOW_THROUGH_INBOX_PREFIX = "follow-up-stall";
export const LEGACY_FOLLOW_THROUGH_INBOX_PREFIX = "ceo-stall";

export const followThroughInboxKey = (groupId: string, subjectId: string, openedAt: string) =>
  JSON.stringify([FOLLOW_THROUGH_INBOX_PREFIX, groupId, subjectId, openedAt]);

export const legacyFollowThroughInboxKey = (groupId: string, subjectId: string, openedAt: string) =>
  JSON.stringify([LEGACY_FOLLOW_THROUGH_INBOX_PREFIX, groupId, subjectId, openedAt]);

export const followThroughInboxKeys = (
  groupId: string,
  subjectId: string,
  openedAt: string,
): readonly [string, string] => [
  followThroughInboxKey(groupId, subjectId, openedAt),
  legacyFollowThroughInboxKey(groupId, subjectId, openedAt),
];

export const followThroughMailInboxKey = (
  senderBotId: string,
  subjectId: string,
  openedAt: string,
) => JSON.stringify([FOLLOW_THROUGH_INBOX_PREFIX, senderBotId, subjectId, openedAt]);

export const followThroughMailInboxKeys = (
  senderBotId: string,
  subjectId: string,
  openedAt: string,
): readonly [string, string] => [
  followThroughMailInboxKey(senderBotId, subjectId, openedAt),
  JSON.stringify([LEGACY_FOLLOW_THROUGH_INBOX_PREFIX, senderBotId, subjectId, openedAt]),
];

function readFollowThroughKey(key: string, groupId: string, kind: "dispatch" | "inbox") {
  try {
    const parsed: unknown = JSON.parse(key);
    if (!Array.isArray(parsed)) return undefined;
    const subjectId: unknown = parsed[kind === "dispatch" ? 0 : 2];
    const openedAt: unknown = parsed[kind === "dispatch" ? 1 : 3];
    if (typeof subjectId !== "string" || typeof openedAt !== "string") return undefined;
    if (kind === "inbox") {
      if (!followThroughInboxKeys(groupId, subjectId, openedAt).includes(key)) return undefined;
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
  hostTarget?: BotId,
) {
  const identity = readFollowThroughKey(key, groupId, kind);
  if (!identity) return hostTarget === undefined;
  const [work] = yield* sql<{ target: BotId }>`
    SELECT target FROM bot_commitment_coordinator_work WHERE group_id=${groupId}
      AND subject_id=${identity.subjectId} AND opened_at=${identity.openedAt}
  `.pipe(Effect.orDie);
  return hostTarget === undefined ? work === undefined : work?.target === hostTarget;
});

export const recordFollowThroughEscalation = (
  sql: BotDatabase["Service"],
  work: Pick<CoordinatorFollowUp, "groupId" | "subjectId" | "openedAt">,
  inboxId: string,
) =>
  sql`
    UPDATE bot_commitment_coordinator_work SET inbox_id=${inboxId}
    WHERE group_id=${work.groupId} AND subject_id=${work.subjectId} AND opened_at=${work.openedAt}
      AND inbox_id IS NULL
  `.pipe(Effect.asVoid);

export const adoptFollowThrough = Effect.fn("BotCommitments.adoptFollowThrough")(function* (
  sql: BotDatabase["Service"],
  request: CoordinatorFollowUp,
  coordinator: BotId,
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
  const dedupeKeys = followThroughInboxKeys(groupId, subjectId, openedAt);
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
    if (!prior || prior.target !== botId || !Number.isFinite(at) || at < due || at > now)
      return yield* new BotValidationError({
        message: "The existing follow-through receipts could not be verified.",
      });
    due = at + followThroughDelay;
  }
  yield* sql`
    INSERT INTO bot_commitment_coordinator_work(group_id,subject_id,opened_at,target,adopted_by)
    VALUES(${groupId},${subjectId},${openedAt},${botId},${coordinator})
    ON CONFLICT DO NOTHING
  `;
  // Relay generations invalidate queued turns. Accepted work and its receipts survive the reset.
  const [work] = yield* sql<{ target: BotId; adopted_by: BotId; inbox_id: string | null }>`
    SELECT target,adopted_by,inbox_id FROM bot_commitment_coordinator_work
    WHERE group_id=${groupId} AND subject_id=${subjectId} AND opened_at=${openedAt}
  `;
  if (work?.target !== botId)
    return yield* new BotValidationError({ message: "Coordinator access denied." });
  if (work.inbox_id || now < due) return { kind: "wait" } as const;
  const [escalated] = yield* sql<{ id: string }>`
    SELECT id FROM topic_messages WHERE topic='refresh.inbox' AND dedupe_key IN ${sql.in(dedupeKeys)}
      AND json_extract(source_json,'$.kind')='bot_run'
      AND json_extract(source_json,'$.botId') IN ${sql.in([
        coordinator,
        work.adopted_by,
        ...receipts.map((receipt) => receipt.coordinator),
      ])}
    ORDER BY seq LIMIT 1
  `;
  if (escalated) {
    yield* recordFollowThroughEscalation(sql, request, escalated.id);
    return { kind: "wait" } as const;
  }
  const next = slots[receipts.length];
  return next === undefined
    ? ({ kind: "escalate", dedupeKey } as const)
    : ({ kind: "dispatch", id: next, n: receipts.length } as const);
});
