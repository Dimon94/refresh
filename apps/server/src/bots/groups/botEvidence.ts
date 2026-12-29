import { BotId, type BotFollowUpEvidence } from "@t3tools/contracts/bots";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { BotDatabase } from "../BotDatabase.ts";
import {
  followThroughDelay,
  followThroughInboxKeys,
  followThroughKey,
  followThroughLimit,
  followThroughMailInboxKeys,
} from "../commitments/followThrough.ts";
import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";

// Read-only evidence for follow-up ownership and Bot activity.
// Every function fails closed to `undefined` on ambiguous, unauthorized, or partial evidence
// and performs no writes, dispatches, or model calls.

interface RelayRow {
  readonly coordinator: BotId | null;
  readonly status: string;
  readonly paused: number;
  readonly tripped: number;
  readonly used: number;
  readonly max_rounds: number;
}

interface DelegatedTaskSenderRow {
  readonly bot_id: string;
  readonly paused: number;
  readonly tripped: number;
}

interface MailReceiptRow {
  readonly to_bot_id: string;
  readonly dispatch_key: string;
  readonly state: string;
  readonly receipt_status: string | null;
  readonly started_at: string | null;
  readonly run_status: string | null;
  readonly run_missing: number;
  readonly failure_reason: string | null;
}

const iso = (time: number) => DateTime.formatIso(DateTime.makeUnsafe(time));

const latestMs = (dates: ReadonlyArray<number | null>): number | null => {
  let max: number | null = null;
  for (const date of dates)
    if (date !== null && Number.isFinite(date) && (max === null || date > max)) max = date;
  return max;
};

// Corrupt rows and storage errors are missing evidence: no failure or defect escapes
// the consumer's promise, everything unprovable collapses to the same undefined.
const closed = <A>(effect: Effect.Effect<A>) =>
  Effect.flatMap(Effect.exit(effect), (exit) =>
    exit._tag === "Success" ? Effect.succeed(exit.value) : Effect.undefined,
  );

export const makeBotEvidence = (
  sql: BotDatabase["Service"],
  projections: ProjectionStoreV2["Service"],
  isMailMounted: (botId: BotId) => Effect.Effect<boolean>,
) => {
  // The delegated-task tables belong to the mail lifecycle slice; databases migrated before it
  // simply have no mail evidence, which is not the same as unverifiable evidence.
  const hasTable = Effect.fnUntraced(
    function* (table: string) {
      const [row] = yield* sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${table}
    `.pipe(Effect.orDie);
      return row !== undefined;
    },
    Effect.orElseSucceed(() => false),
  );

  const senderBlocked = (row: DelegatedTaskSenderRow | undefined) =>
    row === undefined || !!row.paused || !!row.tripped;

  // Delegated task receipts carry the same cadence as legacy group dispatches: the row is
  // joined to its delivery run under both run and bot identity, so a receipt whose run is
  // missing or owned by another bot exposes a null start time and fails slot verification.
  const mailEvidence = Effect.fnUntraced(function* (botId: BotId, keys: ReadonlyArray<string>) {
    if (!(yield* hasTable("delegated_tasks"))) return { applicable: false as const };
    const [bot] = yield* sql<{ status: string }>`
      SELECT status FROM bots WHERE id = ${botId}
    `.pipe(Effect.orDie);
    if (!bot || bot.status !== "enabled") return { applicable: false as const };
    const mounted = yield* isMailMounted(botId);
    if (!mounted) return { applicable: false as const };
    const sender = (yield* hasTable("delegated_task_senders"))
      ? (yield* sql<DelegatedTaskSenderRow>`
        SELECT bot_id, paused, tripped
        FROM delegated_task_senders WHERE bot_id = ${botId}
      `.pipe(Effect.orDie))[0]
      : undefined;
    const blocked = senderBlocked(sender);
    const receipts = yield* sql<MailReceiptRow>`
      SELECT bm.to_bot_id, bm.dispatch_key, bm.state, bm.receipt_status, r.started_at,
        r.status AS run_status, bm.failure_reason,
        CASE WHEN bm.run_id IS NULL OR r.id IS NULL THEN 1 ELSE 0 END AS run_missing
      FROM delegated_tasks bm
      LEFT JOIN bot_runs r ON r.id = bm.run_id AND r.bot_id = bm.to_bot_id
      WHERE bm.from_bot_id = ${botId} AND bm.dispatch_key IN ${sql.in(keys)}
    `.pipe(Effect.orDie);
    if (receipts.length === 0) return { applicable: true as const, blocked, receipts };
    return { applicable: true as const, blocked, receipts };
  });

  // Groupless follow-up work carries its terminal state on the durable row itself: a
  // recorded inbox escalation or a target that lost continuation authority closes the
  // follow-up before any cadence arithmetic runs. The join stays LEFT so a deleted target
  // reads as a null status, which is cancellation evidence like any other non-enabled state.
  const mailWork = Effect.fnUntraced(function* (botId: BotId, subjectId: string, openedAt: string) {
    if (!(yield* hasTable("delegated_task_follow_up_work"))) return undefined;
    const [work] = yield* sql<{
      target: string;
      inbox_id: string | null;
      target_status: string | null;
    }>`
      SELECT w.target, w.inbox_id, t.status AS target_status FROM delegated_task_follow_up_work w
      LEFT JOIN bots t ON t.id = w.target
      WHERE w.sender_bot_id = ${botId} AND w.subject_id = ${subjectId} AND w.opened_at = ${openedAt}
    `.pipe(Effect.orDie);
    if (work === undefined || work.inbox_id !== null) return work;
    const inboxKeys = followThroughMailInboxKeys(botId, subjectId, openedAt);
    const [escalated] = yield* sql<{ id: string }>`
      SELECT id FROM topic_messages
      WHERE topic = 'refresh.inbox' AND dedupe_key IN ${sql.in(inboxKeys)}
        AND json_extract(source_json, '$.kind') = 'bot_run'
        AND json_extract(source_json, '$.botId') = ${botId}
      ORDER BY seq LIMIT 1
    `.pipe(Effect.orDie);
    return escalated === undefined ? work : { ...work, inbox_id: escalated.id };
  });

  // Slot-by-slot continuity mirrors the legacy group cadence: every slot from 0 must be
  // present in order, target one subordinate, and land inside its elapsed window. Any gap,
  // invalid time, or forged identity is ambiguous evidence, read as undefined.
  const evaluateMailCadence = (
    receipts: ReadonlyArray<MailReceiptRow>,
    keys: ReadonlyArray<string>,
    openedMs: number,
    now: number,
    blocked: boolean,
  ): BotFollowUpEvidence | undefined => {
    if (receipts.some((receipt) => receipt.run_missing || receipt.started_at === null))
      return undefined;
    if (openedMs > now) return undefined;
    let due = openedMs;
    const verified: Array<{ target: string; at: number }> = [];
    for (const key of keys) {
      const prior = receipts.find((receipt) => receipt.dispatch_key === key);
      if (!prior) break;
      const at = prior.started_at === null ? NaN : Date.parse(prior.started_at);
      if (!Number.isFinite(at) || at < due || at > now) return undefined;
      if (verified.length > 0 && prior.to_bot_id !== verified[0]!.target) return undefined;
      verified.push({ target: prior.to_bot_id, at });
      due = at + followThroughDelay;
    }
    if (verified.length < receipts.length) return undefined;

    const target = verified[0]?.target;
    if (target !== undefined) {
      const fulfilled = receipts.some(
        (receipt) =>
          receipt.to_bot_id === target &&
          receipt.receipt_status === "succeeded" &&
          (receipt.state === "delivered" ||
            receipt.state === "pending" ||
            receipt.state === "closed"),
      );
      if (fulfilled) return { status: "fulfilled" } satisfies BotFollowUpEvidence;
      const failed = receipts.find(
        (receipt) => receipt.to_bot_id === target && receipt.state === "failed",
      );
      if (failed !== undefined) {
        return {
          status: "failed",
          reason: failed.failure_reason ?? "Delivery failed.",
        } satisfies BotFollowUpEvidence;
      }
    }
    return {
      status: "open",
      nextEligibleAt: iso(due),
      blocked,
    } satisfies BotFollowUpEvidence;
  };

  const coordinatedGroups = Effect.fn("BotEvidence.coordinatedGroups")(function* (botId: BotId) {
    const rows = yield* sql<{ group_id: string }>`
      SELECT r.group_id FROM bot_group_relay r
      JOIN bots b ON b.id = r.coordinator
      JOIN bot_group_members m ON m.group_id = r.group_id AND m.bot_id = b.id
      WHERE r.coordinator = ${botId} AND b.status = 'enabled' AND b.can_manage_bots = 1
    `.pipe(Effect.orDie);
    return rows.map((row) => row.group_id);
  });

  const followUp = Effect.fn("BotEvidence.followUp")(function* (
    botId: BotId,
    subjectId: string,
    openedAt: string,
  ) {
    const groups = yield* coordinatedGroups(botId);
    const now = yield* Clock.currentTimeMillis;
    const keys = Array.from({ length: followThroughLimit + 1 }, (_, slot) =>
      followThroughKey(subjectId, openedAt, slot),
    );

    const mail = groups.length === 0 ? yield* mailEvidence(botId, keys) : undefined;
    if (mail !== undefined && !mail.applicable) return undefined;

    const legacyFootprint = Effect.fnUntraced(function* (
      subjectId: string,
      keys: ReadonlyArray<string>,
    ) {
      const rows = yield* sql<{ group_id: string }>`
        SELECT group_id FROM bot_commitment_coordinator_work
        WHERE subject_id = ${subjectId} AND opened_at = ${openedAt}
        UNION
        SELECT group_id FROM bot_group_dispatch WHERE dispatch_id IN ${sql.in(keys)}
      `;
      return rows.map((row) => row.group_id);
    }, Effect.orDie);
    const footprint = groups.length === 0 ? yield* legacyFootprint(subjectId, keys) : undefined;

    if (groups.length === 0 && (footprint === undefined || footprint.length === 0)) {
      const applicableMail = mail!;
      const work = yield* mailWork(botId, subjectId, openedAt);
      if (work?.inbox_id)
        return { status: "escalated", inboxItemId: work.inbox_id } satisfies BotFollowUpEvidence;
      if (work !== undefined && work.target_status !== "enabled")
        return { status: "cancelled" } satisfies BotFollowUpEvidence;
      const openedMs = Date.parse(openedAt);
      if (!Number.isFinite(openedMs)) return undefined;
      if (applicableMail.receipts === undefined || applicableMail.receipts.length === 0) {
        return {
          status: "not_adopted",
          nextEligibleAt: iso(openedMs),
          blocked: applicableMail.blocked,
        } satisfies BotFollowUpEvidence;
      }
      return evaluateMailCadence(
        applicableMail.receipts,
        keys,
        openedMs,
        now,
        applicableMail.blocked,
      );
    }

    interface Trace {
      readonly groupId: string;
      readonly relay: RelayRow;
      readonly work:
        | {
            readonly target: string;
            readonly adopted_by: string;
            readonly inbox_id: string | null;
          }
        | undefined;
      readonly receipts: ReadonlyArray<{
        readonly target: string;
        readonly coordinator: string;
        readonly started_at: string | null;
        readonly dispatch_id: string;
      }>;
      readonly identityGap: boolean;
      readonly legacyEscalationId: string | undefined;
    }

    const traceGroups = Effect.fnUntraced(function* (groupIds: ReadonlyArray<string>) {
      if (groupIds.length === 0) return [] as Array<Trace>;
      const relayRows = yield* sql<RelayRow & { readonly group_id: string }>`
        SELECT g.id AS group_id, r.coordinator, COALESCE(r.paused,0) AS paused,
          COALESCE(r.tripped,0) AS tripped, COALESCE(r.used,0) AS used,
          COALESCE(r.max_rounds,0) AS max_rounds, g.status
        FROM bot_groups g LEFT JOIN bot_group_relay r ON r.group_id = g.id
        WHERE g.id IN ${sql.in(groupIds)}
      `;
      const relayByGroup = new Map<string, RelayRow>(
        relayRows.map(({ group_id, ...relay }) => [group_id, relay]),
      );
      const presentGroupIds = groupIds.filter((groupId) => relayByGroup.has(groupId));
      if (presentGroupIds.length === 0) return [] as Array<Trace>;

      const workRows = yield* sql<{
        readonly group_id: string;
        readonly target: string;
        readonly adopted_by: string;
        readonly inbox_id: string | null;
      }>`
        SELECT group_id, target, adopted_by, inbox_id FROM bot_commitment_coordinator_work
        WHERE group_id IN ${sql.in(presentGroupIds)} AND subject_id = ${subjectId} AND opened_at = ${openedAt}
      `;
      const workByGroup = new Map(
        workRows.map(({ group_id, target, adopted_by, inbox_id }) => [
          group_id,
          { target, adopted_by, inbox_id },
        ]),
      );

      const receiptRows = yield* sql<{
        readonly group_id: string;
        readonly target: string;
        readonly coordinator: string;
        readonly dispatch_id: string;
        readonly run_id: string | null;
        readonly run_row_id: string | null;
        readonly started_at: string | null;
      }>`
        SELECT d.group_id, d.target, d.coordinator, d.dispatch_id, d.run_id, r.id AS run_row_id, r.started_at
        FROM bot_group_dispatch d
        LEFT JOIN bot_runs r ON r.id = d.run_id AND r.bot_id = d.target
        WHERE d.group_id IN ${sql.in(presentGroupIds)} AND d.dispatch_id IN ${sql.in(keys)}
      `;
      const receiptsByGroup = new Map<string, Array<(typeof receiptRows)[number]>>();
      for (const row of receiptRows) {
        const list = receiptsByGroup.get(row.group_id);
        if (list) list.push(row);
        else receiptsByGroup.set(row.group_id, [row]);
      }

      const coordinatorKeysByGroup = new Map<string, ReadonlySet<string>>();
      const inboxKeyToGroup = new Map<string, string>();
      const inboxKeys: Array<string> = [];
      for (const groupId of presentGroupIds) {
        const relay = relayByGroup.get(groupId)!;
        const work = workByGroup.get(groupId);
        const groupReceipts = receiptsByGroup.get(groupId) ?? [];
        const coordinatorKeys = new Set<string>([
          ...(relay.coordinator === null ? [] : [relay.coordinator]),
          ...(work === undefined ? [] : [work.adopted_by]),
          ...groupReceipts.map((receipt) => receipt.coordinator),
        ]);
        if (coordinatorKeys.size > 0) {
          coordinatorKeysByGroup.set(groupId, coordinatorKeys);
          for (const inboxKey of followThroughInboxKeys(groupId, subjectId, openedAt)) {
            inboxKeyToGroup.set(inboxKey, groupId);
            inboxKeys.push(inboxKey);
          }
        }
      }

      const escalationRows =
        inboxKeys.length === 0
          ? []
          : yield* sql<{
              readonly id: string;
              readonly dedupe_key: string;
              readonly bot_id: string | null;
              readonly seq: number;
            }>`
              SELECT id, dedupe_key, json_extract(source_json, '$.botId') AS bot_id, seq
              FROM topic_messages
              WHERE topic = 'refresh.inbox' AND dedupe_key IN ${sql.in(inboxKeys)}
                AND json_extract(source_json, '$.kind') = 'bot_run'
            `;
      const legacyEscalationByGroup = new Map<
        string,
        { readonly id: string; readonly seq: number }
      >();
      for (const row of escalationRows) {
        if (row.bot_id === null) continue;
        const groupId = inboxKeyToGroup.get(row.dedupe_key);
        if (groupId === undefined) continue;
        if (!coordinatorKeysByGroup.get(groupId)?.has(row.bot_id)) continue;
        const current = legacyEscalationByGroup.get(groupId);
        if (current === undefined || row.seq < current.seq) {
          legacyEscalationByGroup.set(groupId, { id: row.id, seq: row.seq });
        }
      }

      return presentGroupIds.map((groupId): Trace => {
        const groupReceipts = receiptsByGroup.get(groupId) ?? [];
        return {
          groupId,
          relay: relayByGroup.get(groupId)!,
          work: workByGroup.get(groupId),
          receipts: groupReceipts.map(({ target, coordinator, started_at, dispatch_id }) => ({
            target,
            coordinator,
            started_at,
            dispatch_id,
          })),
          identityGap: groupReceipts.some(
            (row) => row.run_id === null || row.run_row_id === null || row.started_at === null,
          ),
          legacyEscalationId: legacyEscalationByGroup.get(groupId)?.id,
        };
      });
    }, Effect.orDie);

    const scanned = groups.length > 0 ? yield* traceGroups(groups) : [];
    let traces = scanned;
    if (traces.every((trace) => trace.work === undefined && trace.receipts.length === 0)) {
      const remainingFootprint = (footprint ?? (yield* legacyFootprint(subjectId, keys))).filter(
        (groupId) => !groups.includes(groupId),
      );
      if (remainingFootprint.length > 0)
        traces = [...traces, ...(yield* traceGroups(remainingFootprint))];
    }

    const traced = traces.filter((trace) => trace.work !== undefined || trace.receipts.length > 0);
    if (traced.length > 1) return undefined;

    if (traced.length === 0) {
      if (traces.some((trace) => trace.legacyEscalationId !== undefined)) return undefined;
      const openedMs = Date.parse(openedAt);
      if (!Number.isFinite(openedMs)) return undefined;
      const blocked = traces.every(
        (trace) =>
          trace.relay.status !== "active" ||
          !!trace.relay.paused ||
          !!trace.relay.tripped ||
          trace.relay.used >= trace.relay.max_rounds,
      );
      const mail = yield* mailEvidence(botId, keys);
      if (mail.applicable) {
        const work = yield* mailWork(botId, subjectId, openedAt);
        if (work?.inbox_id)
          return { status: "escalated", inboxItemId: work.inbox_id } satisfies BotFollowUpEvidence;
        if (work !== undefined && work.target_status !== "enabled")
          return { status: "cancelled" } satisfies BotFollowUpEvidence;
        if (mail.receipts !== undefined && mail.receipts.length > 0) {
          return evaluateMailCadence(mail.receipts, keys, openedMs, now, mail.blocked);
        }
      }
      return {
        status: "not_adopted",
        nextEligibleAt: iso(openedMs),
        blocked,
      } satisfies BotFollowUpEvidence;
    }

    const trace = traced[0]!;
    const { relay, work } = trace;

    const inboxId = work?.inbox_id ?? trace.legacyEscalationId;
    if (inboxId !== null && inboxId !== undefined)
      return { status: "escalated", inboxItemId: inboxId } satisfies BotFollowUpEvidence;

    if (work !== undefined) {
      const [legitimateAdopter] = yield* sql`
          SELECT 1 FROM bots b
          JOIN bot_group_members m ON m.bot_id = b.id AND m.group_id = ${trace.groupId}
          WHERE b.id = ${work.adopted_by} AND b.status = 'enabled'
        `.pipe(Effect.orDie);
      if (relay.status !== "active" || legitimateAdopter === undefined)
        return { status: "cancelled" } satisfies BotFollowUpEvidence;
    }

    if (trace.identityGap) return undefined;

    const openedMs = Date.parse(openedAt);
    if (!Number.isFinite(openedMs) || openedMs > now) return undefined;
    let due = openedMs;
    const verified: Array<{ target: string; at: number }> = [];
    for (const key of keys) {
      const prior = trace.receipts.find((receipt) => receipt.dispatch_id === key);
      if (!prior) break;
      const at = prior.started_at == null ? NaN : Date.parse(prior.started_at);
      if (!Number.isFinite(at) || at < due || at > now) return undefined;
      if (verified.length > 0 && prior.target !== verified[0]!.target) return undefined;
      verified.push({ target: prior.target, at });
      due = at + followThroughDelay;
    }
    if (verified.length < trace.receipts.length) return undefined;

    if (work !== undefined && verified.length > 0 && work.target !== verified[0]!.target)
      return undefined;

    const target = work?.target ?? verified[0]?.target;
    if (target !== undefined) {
      const fulfilled = yield* sql`
          SELECT 1 FROM bot_group_dispatch d
          JOIN bot_runs r ON r.id = d.run_id
          JOIN bot_group_messages m ON m.id = 'result:' || r.id AND m.group_id = d.group_id
          WHERE d.group_id = ${trace.groupId} AND d.target = ${target}
            AND d.dispatch_id IN ${sql.in(keys)}
            AND r.status = 'succeeded'
          LIMIT 1
        `.pipe(Effect.orDie);
      if (fulfilled.length > 0) return { status: "fulfilled" } satisfies BotFollowUpEvidence;
    }

    const blocked =
      relay.status !== "active" ||
      !!relay.paused ||
      !!relay.tripped ||
      relay.used >= relay.max_rounds;
    return {
      status: "open",
      nextEligibleAt: iso(due),
      blocked,
    } satisfies BotFollowUpEvidence;
  });

  const activity = Effect.fn("BotEvidence.activity")(function* (botId: BotId) {
    const [bot] = yield* sql<{ status: string }>`
        SELECT b.status FROM bots b WHERE b.id = ${botId}
      `.pipe(Effect.orDie);
    if (!bot || bot.status !== "enabled") return undefined;
    const groups = yield* coordinatedGroups(botId);
    if (groups.length === 0 && !(yield* isMailMounted(botId))) return undefined;

    const [groupSpeech] = yield* sql<{ latest: string | null }>`
        SELECT MAX(created_at) AS latest FROM bot_group_messages
        WHERE sender_kind = 'bot' AND sender_bot_id = ${botId}
      `.pipe(Effect.orDie);
    const [published] = yield* sql<{ latest: string | null }>`
        SELECT MAX(created_at) AS latest FROM topic_messages
        WHERE json_extract(source_json, '$.kind') = 'bot_run'
          AND json_extract(source_json, '$.botId') = ${botId}
      `.pipe(Effect.orDie);
    const mailRows = (yield* hasTable("delegated_tasks"))
      ? yield* sql<{ latest: string | null }>`
        SELECT MAX(created_at) AS latest FROM delegated_tasks
        WHERE from_bot_id = ${botId}
      `.pipe(Effect.orDie)
      : [];
    const mail = mailRows[0];

    const threadIds = yield* sql<{ thread_id: string }>`
        SELECT DISTINCT thread_id FROM (
          SELECT thread_id FROM bot_thread_links WHERE bot_id = ${botId} AND relation = 'conversation'
          UNION
          SELECT thread_id FROM bot_runs WHERE bot_id = ${botId} AND thread_id IS NOT NULL
        )
      `.pipe(Effect.orDie);
    const speechAt = yield* projections
      .latestAssistantMessageAtForThreads(
        threadIds.map(({ thread_id }) => ThreadId.make(thread_id)),
      )
      .pipe(Effect.orDie);
    const speechMs = speechAt === null ? null : Date.parse(speechAt);

    const latest = latestMs([
      groupSpeech?.latest ? Date.parse(groupSpeech.latest) : null,
      published?.latest ? Date.parse(published.latest) : null,
      mail?.latest ? Date.parse(mail.latest) : null,
      speechMs,
    ]);
    if (latest !== null) return { lastActiveAt: iso(latest) };
    // Never-active (null) is asserted only when no surface has any row. Rows that exist
    // but carry unparsable or missing times are evidence the host cannot interpret.
    const sawRows =
      groupSpeech?.latest != null ||
      published?.latest != null ||
      mail?.latest != null ||
      speechAt !== null;
    return sawRows ? undefined : { lastActiveAt: null };
  });

  return {
    readBotFollowUp: (botId: string, subjectId: string, openedAt: string) =>
      closed(followUp(BotId.make(botId), subjectId, openedAt)),
    readBotActivity: (botId: string) => closed(activity(BotId.make(botId))),
  };
};
