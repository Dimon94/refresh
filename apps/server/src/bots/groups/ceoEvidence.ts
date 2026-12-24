import { BotId, type CeoFollowUpEvidence } from "@t3tools/contracts/bots";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { BotDatabase } from "../BotDatabase.ts";
import {
  followThroughDelay,
  followThroughInboxKey,
  followThroughKey,
  followThroughLimit,
} from "../commitments/followThrough.ts";
import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";

// DD-932: read-only evidence for DD-923-compatible follow-up ownership and CEO activity.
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

interface BotMailSenderRow {
  readonly bot_id: string;
  readonly max_rounds: number;
  readonly used_rounds: number;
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

export const makeCeoEvidence = (
  sql: BotDatabase["Service"],
  projections: ProjectionStoreV2["Service"],
  isMailMounted: (botId: BotId) => Effect.Effect<boolean>,
) => {
  // The bot-mail tables belong to the mail lifecycle slice; databases migrated before it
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

  const senderBlocked = (row: BotMailSenderRow | undefined) =>
    row === undefined || !!row.paused || !!row.tripped || row.used_rounds >= row.max_rounds;

  // BotMail receipts carry the same cadence as legacy group dispatches: the mail row is
  // joined to its delivery run under both run and bot identity, so a receipt whose run is
  // missing or owned by another bot exposes a null start time and fails slot verification.
  const mailEvidence = Effect.fnUntraced(function* (botId: BotId, keys: ReadonlyArray<string>) {
    if (!(yield* hasTable("bot_mail"))) return { applicable: false as const };
    const [bot] = yield* sql<{ status: string }>`
      SELECT status FROM bots WHERE id = ${botId}
    `.pipe(Effect.orDie);
    if (!bot || bot.status !== "enabled") return { applicable: false as const };
    // Bot-mail evidence requires the mail mount itself: an unmounted bot reads nothing
    // through this channel regardless of what sender or receipt rows exist.
    const mounted = yield* isMailMounted(botId);
    if (!mounted) return { applicable: false as const };
    const sender = (yield* hasTable("bot_mail_senders"))
      ? (yield* sql<BotMailSenderRow>`
        SELECT bot_id, max_rounds, used_rounds, paused, tripped
        FROM bot_mail_senders WHERE bot_id = ${botId}
      `.pipe(Effect.orDie))[0]
      : undefined;
    const blocked = senderBlocked(sender);
    const receipts = yield* sql<MailReceiptRow>`
      SELECT bm.to_bot_id, bm.dispatch_key, bm.state, bm.receipt_status, r.started_at,
        r.status AS run_status, bm.failure_reason,
        CASE WHEN bm.run_id IS NULL OR r.id IS NULL THEN 1 ELSE 0 END AS run_missing
      FROM bot_mail bm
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
    if (!(yield* hasTable("bot_mail_follow_up_work"))) return undefined;
    const [work] = yield* sql<{
      target: string;
      inbox_id: string | null;
      target_status: string | null;
    }>`
      SELECT w.target, w.inbox_id, t.status AS target_status FROM bot_mail_follow_up_work w
      LEFT JOIN bots t ON t.id = w.target
      WHERE w.sender_bot_id = ${botId} AND w.subject_id = ${subjectId} AND w.opened_at = ${openedAt}
    `.pipe(Effect.orDie);
    return work;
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
  ): CeoFollowUpEvidence | undefined => {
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
      // Completion evidence: a delivered mail whose run succeeded, matched to one of this
      // work's accepted slots. Run end alone never counts.
      const fulfilled = receipts.some(
        (receipt) =>
          receipt.to_bot_id === target &&
          receipt.receipt_status === "succeeded" &&
          (receipt.state === "delivered" ||
            receipt.state === "pending" ||
            receipt.state === "closed"),
      );
      if (fulfilled) return { status: "fulfilled" } satisfies CeoFollowUpEvidence;
      // A terminally failed receipt is visible evidence, not pending cadence work: the
      // dispatch was accepted and the delivery can never complete, so the follow-up reads
      // as failed with its recorded reason instead of aging out as silently blocked.
      const failed = receipts.find(
        (receipt) => receipt.to_bot_id === target && receipt.state === "failed",
      );
      if (failed !== undefined) {
        return {
          status: "failed",
          reason: failed.failure_reason ?? "Delivery failed.",
        } satisfies CeoFollowUpEvidence;
      }
    }
    return {
      status: "open",
      nextEligibleAt: iso(due),
      blocked,
    } satisfies CeoFollowUpEvidence;
  };

  // Coordinator legitimacy follows the live authorization criteria minus the thread scope:
  // a scheduled-run probe has no thread yet. Archived groups stay in scope because accepted
  // work and its receipts survive resets, archival, and rotation; their readback is evidence.
  const coordinatedGroups = Effect.fn("BotEvidence.coordinatedGroups")(function* (botId: BotId) {
    // Same predicate as the relay authorization paths: the coordinator must be an enabled
    // member holding the bot-management grant. Evidence for groups the bot no longer
    // coordinates reads back through the archived/rotated footprint instead.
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
    // Canonical slots are the initial dispatch plus the nudges. Receipts for slots beyond
    // the cadence cannot exist, so scanning exactly these keys covers all valid evidence.
    const keys = Array.from({ length: followThroughLimit + 1 }, (_, slot) =>
      followThroughKey(subjectId, openedAt, slot),
    );

    // A caller coordinating no group must pass the bot-mail caller check before any legacy
    // relay footprint is read: a caller the mail channel does not recognize is unauthorized
    // and fails closed here, whatever the archived record says.
    const mail = groups.length === 0 ? yield* mailEvidence(botId, keys) : undefined;
    if (mail !== undefined && !mail.applicable) return undefined;

    // Legacy records outside the coordinated set (archived groups, rotated or missing
    // coordinators) still own the subject and read back through the same cadence evidence.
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
      // A groupless bot has no legacy dispatch channel at all: bot-mail receipts are the
      // only cadence evidence, and an enabled bot with none has simply not adopted the work.
      // The mail evidence was computed and its caller check passed before the footprint
      // scan, so it is non-null and applicable on this path.
      const applicableMail = mail!;
      const work = yield* mailWork(botId, subjectId, openedAt);
      if (work?.inbox_id)
        return { status: "escalated", inboxItemId: work.inbox_id } satisfies CeoFollowUpEvidence;
      if (work !== undefined && work.target_status !== "enabled")
        return { status: "cancelled" } satisfies CeoFollowUpEvidence;
      const openedMs = Date.parse(openedAt);
      if (!Number.isFinite(openedMs)) return undefined;
      if (applicableMail.receipts === undefined || applicableMail.receipts.length === 0) {
        return {
          status: "not_adopted",
          nextEligibleAt: iso(openedMs),
          blocked: applicableMail.blocked,
        } satisfies CeoFollowUpEvidence;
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
      // A group without a relay row still carries evidence; the LEFT JOIN reads its
      // cadence columns as the unset zero values a never-configured relay would have.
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

      // Mirrors adoptFollowThrough exactly: the run is joined under both id and bot
      // ownership, so a receipt whose run is missing or owned by another bot keeps its
      // row but exposes a null start time, and slot verification rejects it as a gap.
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
          const inboxKey = followThroughInboxKey(groupId, subjectId, openedAt);
          inboxKeyToGroup.set(inboxKey, groupId);
          inboxKeys.push(inboxKey);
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
    // More than one independent adoption of the same work identity is conflicting evidence.
    if (traced.length > 1) return undefined;

    if (traced.length === 0) {
      // Adopted work always leaves a durable row or an accepted receipt; a legacy escalation
      // without either contradicts the cadence and stays ambiguous.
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
      // Groups without a legacy trace fall through to bot-mail receipts under the same
      // cadence rules; with no mail rows the work is unadopted either way.
      const mail = yield* mailEvidence(botId, keys);
      if (mail.applicable) {
        const work = yield* mailWork(botId, subjectId, openedAt);
        if (work?.inbox_id)
          return { status: "escalated", inboxItemId: work.inbox_id } satisfies CeoFollowUpEvidence;
        if (work !== undefined && work.target_status !== "enabled")
          return { status: "cancelled" } satisfies CeoFollowUpEvidence;
        if (mail.receipts !== undefined && mail.receipts.length > 0) {
          return evaluateMailCadence(mail.receipts, keys, openedMs, now, mail.blocked);
        }
      }
      return {
        status: "not_adopted",
        // No accepted receipt anchors the cadence, so adoption is eligible from the moment
        // the work was opened; deadlines derive from accepted receipts, not from identity.
        nextEligibleAt: iso(openedMs),
        blocked,
      } satisfies CeoFollowUpEvidence;
    }

    const trace = traced[0]!;
    const { relay, work } = trace;

    // A durable Inbox escalation receipt closes follow-up regardless of cadence arithmetic.
    // Its dedupe key is canonical and its emission was verified when written, so the stored
    // id is terminal evidence on its own.
    const inboxId = work?.inbox_id ?? trace.legacyEscalationId;
    if (inboxId !== null && inboxId !== undefined)
      return { status: "escalated", inboxItemId: inboxId } satisfies CeoFollowUpEvidence;

    if (work !== undefined) {
      // Cancellation evidence is about continuation authority, never business completion (F2):
      // the group can no longer host the cadence, or the adopting coordinator has lost the
      // legitimacy the adoption was verified under. Rotation and relay resets are absent here
      // on purpose: accepted work survives both, so neither proves discontinuation.
      const [legitimateAdopter] = yield* sql`
          SELECT 1 FROM bots b
          JOIN bot_group_members m ON m.bot_id = b.id AND m.group_id = ${trace.groupId}
          WHERE b.id = ${work.adopted_by} AND b.status = 'enabled'
        `.pipe(Effect.orDie);
      if (relay.status !== "active" || legitimateAdopter === undefined)
        return { status: "cancelled" } satisfies CeoFollowUpEvidence;
    }

    if (trace.identityGap) return undefined;

    // Slot-by-slot continuity: every slot from 0 must be present in order, target one member,
    // and land inside its elapsed-minutes window. Any gap, invalid time, or forged identity is
    // ambiguous evidence, which the consumer reads as Unknown.
    const openedMs = Date.parse(openedAt);
    if (!Number.isFinite(openedMs) || openedMs > now) return undefined;
    // Mirrors adoptFollowThrough: the cadence binds between receipts, so the initial dispatch
    // is valid any time after the work opened and each next slot owes 45 minutes to the last.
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
      // Completion evidence: the subordinate's durable result message for a run that succeeded,
      // matched to one of this work's accepted dispatches (F1). Run end alone never counts.
      const fulfilled = yield* sql`
          SELECT 1 FROM bot_group_dispatch d
          JOIN bot_runs r ON r.id = d.run_id
          JOIN bot_group_messages m ON m.id = 'result:' || r.id AND m.group_id = d.group_id
          WHERE d.group_id = ${trace.groupId} AND d.target = ${target}
            AND d.dispatch_id IN ${sql.in(keys)}
            AND r.status = 'succeeded'
          LIMIT 1
        `.pipe(Effect.orDie);
      if (fulfilled.length > 0) return { status: "fulfilled" } satisfies CeoFollowUpEvidence;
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
    } satisfies CeoFollowUpEvidence;
  });

  const activity = Effect.fn("BotEvidence.activity")(function* (botId: BotId) {
    const [bot] = yield* sql<{
      status: string;
      template: string | null;
    }>`
        SELECT b.status, json_extract(b.source_json, '$.templateId') AS template
        FROM bots b WHERE b.id = ${botId}
      `.pipe(Effect.orDie);
    if (!bot || bot.status !== "enabled") return undefined;
    const groups = yield* coordinatedGroups(botId);
    if (groups.length === 0 && !(yield* isMailMounted(botId))) return undefined;
    // A second live bot from the same template makes "the CEO" ambiguous; the host fails closed
    // instead of letting the consumer pick one (F5).
    if (bot.template !== null) {
      const [twin] = yield* sql`
          SELECT 1 FROM bots WHERE id != ${botId} AND status != 'deleted'
            AND json_extract(source_json, '$.templateId') = ${bot.template}
          LIMIT 1
        `.pipe(Effect.orDie);
      if (twin) return undefined;
    }

    const [groupSpeech] = yield* sql<{ latest: string | null }>`
        SELECT MAX(created_at) AS latest FROM bot_group_messages
        WHERE sender_kind = 'bot' AND sender_bot_id = ${botId}
      `.pipe(Effect.orDie);
    const [published] = yield* sql<{ latest: string | null }>`
        SELECT MAX(created_at) AS latest FROM topic_messages
        WHERE json_extract(source_json, '$.kind') = 'bot_run'
          AND json_extract(source_json, '$.botId') = ${botId}
      `.pipe(Effect.orDie);
    const mailRows = (yield* hasTable("bot_mail"))
      ? yield* sql<{ latest: string | null }>`
        SELECT MAX(created_at) AS latest FROM bot_mail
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
    readCeoFollowUp: (botId: string, subjectId: string, openedAt: string) =>
      closed(followUp(BotId.make(botId), subjectId, openedAt)),
    readCeoActivity: (botId: string) => closed(activity(BotId.make(botId))),
  };
};
