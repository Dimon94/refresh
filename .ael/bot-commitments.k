import ael
import ael.impl
import ael.ref

ael.Decision("bot_commitment_ownership") {
    title = "BotCommitments owns the lifecycle and follow-through policy"
    statement = "The BotCommitments Module owns open, fulfilled, cancelled, and escalated, together with immutable criteria, the due time, wake identity, follow-through receipts, and the terminal receipt. The Run service owns normal wake reservation and provider launch; the TopicBus owns Activity and Inbox delivery."
    rationale = "A small Interface keeps event delivery, deadline handling, retry accounting and settlement local. Use the existing Run and TopicBus Seams with production and deterministic test Adapters. Removing the ledger would distribute the same ownership across prompts, triggers and plugins."
    governs = [ref.component("server"), ref.component("contracts")]
    rejected_alternatives = {
        run_owned = "An individual Run can finish before its promise does. Putting promise state in Run rows duplicates criteria across later Runs and loses durable wake ownership."
        plugin_owned = "A plugin-only ledger cannot cover arbitrary Refresh Bots, and a second policy for the same work can create duplicate follow-ups."
        prompt_only = "Orca's promise rule guides behavior, but text cannot validate a Wake Source or enforce durability."
        per_commitment_timer = "A separate in-memory timer or Redis claim can lose due work or race a terminal transition. Reuse host activation, Clock and the Bot database."
    }
}

ael.Invariant("bot_commitment_admission") {
    title = "Every Bot Commitment has a real Wake Source"
    category = "consistency"
    scope = [ref.component("server"), ref.component("contracts")]
    statement = "T1 accepts a Bot-scoped obligation through an authorized running Run with a completion criterion, a host-computed finite due time and an armed Wake Source: a durable deadline, or a registered TopicBus subscription owned by this Bot with a deadline fallback. R1 rejects absent, forged, invalid or out-of-scope sources atomically. Free text cannot register a Wake Source. R2 code derives IDs, due times and deduplication; the model judges criteria and outcome from evidence. Retries return the existing receipt. Wake context reads the Bot's outstanding commitments and authorized unresolved items before execution, excluding terminal and foreign commitments."
}

ael.Invariant("bot_commitment_follow_through") {
    title = "One terminal outcome and at most one escalation"
    category = "consistency"
    scope = [ref.component("server"), ref.component("contracts")]
    statement = "T2 fulfills on completion evidence, T3 cancels on a recorded reason, T4 escalates once into the existing Inbox. R3 enforces one terminal transition from open. The escalation and Inbox receipt commit atomically. R4 event replay, concurrent time and event workers, crashes and retries cannot duplicate a wake slot, consume work twice, reset the nudge budget or resurrect a settled commitment. Pausing preserves open commitments and stops Run starts. Resuming rechecks due work. Deleting the Bot cancels open commitments with a recorded reason. R5 reversible actions use existing Activity; existing approval rules still authorize irreversible work."
}

ael.Invariant("bot_commitment_legacy_cadence") {
    title = "DD-923 compatibility and exclusive follow-through ownership"
    category = "consistency"
    scope = [ref.component("server"), ref.component("contracts")]
    statement = "R6 compatibility preserves first dispatch, at least 45 elapsed minutes from each accepted receipt to its next slot, at most three nudges, one Inbox escalation after the last interval, and both existing skips. Busy, replayed and unreserved wakes spend no nudge slot. A reply or update does not refill the budget. A wake that has no evidence or is repeatedly stalled stops automatic continuation and keeps its deadline. Inbox decisions leave the escalated commitment terminal. Preserve scoped authorization, claim Run start and finish, and structured tool results. The guarded adoption Interface takes over a work identity exclusively, preserving the original dispatch and Inbox deduplication keys and counting existing durable receipts. Relay resets and coordinator changes revoke stale authorization and preserve work ownership and escalation receipts. DD-929 moves the CEO plugin to the shared policy."
}

impl.Bind(ref.invariant("bot_commitment_admission")) {
    verified_by = [
        impl.file("apps/server/src/bots/contract/entrypoints.test.ts", "S1 invalid or foreign source and unauthorized Run create zero commitments; retry reads the original receipt"),
        impl.file("apps/server/src/bots/run/BotRunService.test.ts", "S2 scoped wake recall before launch, including settled and foreign controls"),
    ]
}

impl.Bind(ref.invariant("bot_commitment_follow_through")) {
    verified_by = [
        impl.file("apps/server/src/bots/run/BotRunService.test.ts", "S3 simulated-clock fulfillment, cancellation and bounded escalation; S4 concurrent terminal writers, replay and restart; S5 event and due wake paths under contention"),
        impl.file("apps/server/src/bots/desk/inbox.test.ts", "S4 stable Inbox receipt survives replay; S6 existing Activity and Inbox decisions maintain approval guards"),
    ]
}

impl.Bind(ref.invariant("bot_commitment_legacy_cadence")) {
    verified_by = [
        impl.file("apps/server/src/bots/groups/BotGroups.test.ts", "S7 existing coordinator authorization, claim receipts and Inbox deduplication"),
        impl.file("apps/server/src/bots/run/BotRunService.test.ts", "S7 exclusive host adoption across relay resets and coordinator changes, first dispatch, three nudges and one escalation; skipped_precheck and skipped_gate budgets"),
    ]
}

ael.Decision("bot_mail_follow_up_host_owned") {
    title = "Groupless follow-up is sent, paced and escalated by the host over BotMail"
    statement = "A follow_up without groupId is routed to the bot-mail follow-through path: the sender is the enabled CEO Bot whose running Run owns the calling thread and whose bot-mail mount is active. The host persists one work row per (sender, subjectId, openedAt), sends each slot through BotMail with dispatch key [subjectId, openedAt, slot], and writes the escalation into refresh.inbox with dedupe key ['ceo-stall', senderBotId, subjectId, openedAt]. A follow_up with groupId keeps the legacy relay path unchanged."
    rationale = "Dispatch, slot pacing and escalation are deterministic host policy (DD-929). Reusing BotMail send keeps budget, breaker, single-flight and receipt delivery in one owner, and reusing the slot key shape lets the existing bot-mail evidence reader verify cadence without a second format."
    governs = [ref.component("server"), ref.component("contracts")]
    rejected_alternatives = {
        model_sends_mail = "Leaving the send to the CEO model via plugin_bot_mail_send makes dispatch non-deterministic and leaves escalation without an owner."
        plugin_owned_slots = "A plugin-side slot ledger duplicates the host cadence and can diverge after restart or replay."
        migrate_group_work = "Moving in-flight group work onto bot-mail would re-send slot 0 and rewrite terminal receipts; legacy work finishes on its original path."
        subordinate_matrix = "An explicit A-to-B authorization matrix is retired by DD-937 decision 1; roles are prompt-driven and the host enforces mount, identity, enablement and budgets."
    }
}

ael.Invariant("bot_mail_follow_up_cadence") {
    title = "Groupless follow-up sends each slot once and escalates once"
    category = "consistency"
    scope = [ref.component("server"), ref.component("contracts")]
    statement = "R1 the sender is derived from the calling thread's running Run, never from request fields; an unmounted bot-mail, a disabled, deleted or self target, or a thread with no running CEO Run is denied with zero mail, zero work row and zero Inbox item. R2 one work row per (sender, subjectId, openedAt) binds one target; a later request naming another target is denied. R3 each slot 0..3 is sent at most once: a slot is claimed durably before BotMail send, replay, restart and concurrent submissions return the existing receipt, and a busy target, paused or tripped sender, or exhausted round budget spends no slot. R4 slot n+1 is eligible no earlier than 45 minutes after slot n's accepted Run start. R5 45 minutes after the last accepted slot the host emits exactly one refresh.inbox item and records its id on the work row; further requests return wait. R6 readCeoFollowUp reads not_adopted, open with nextEligibleAt and blocked, fulfilled, cancelled when the bound target is disabled or deleted, escalated with inboxItemId, and failed with its visible reason when delivery terminally failed, and performs no writes. R7 requests carrying groupId, legacy relay receipts and legacy Inbox keys behave exactly as before. R8 before adopting a groupless slot 0 the host looks up legacy relay dispatch for the same subjectId and openedAt, archived groups included; an open or terminal legacy record denies the groupless request with zero side effects and readCeoFollowUp returns that legacy state; the caller having been a group coordinator is never by itself a reason to deny."
}

impl.Bind(ref.invariant("bot_mail_follow_up_cadence")) {
    verified_by = [
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "M2c S1-S5 groupless follow_up admission, target binding, crash repair without a second send, busy and paused skips that keep the claimed slot, 45-minute pacing and single Inbox escalation; R8 legacy relay precedence including archived groups"),
        impl.file("apps/server/src/bots/run/BotRunService.test.ts", "M2c S6 readCeoFollowUp groupless not_adopted, open, fulfilled, cancelled and escalated readback without writes"),
        impl.file("apps/server/src/bots/groups/BotGroups.test.ts", "R7 follow_up with groupId keeps relay receipts, cadence and Inbox keys unchanged"),
    ]
}

ael.Decision("bot_mail_delivery_terminality") {
    title = "BotMail owns durable attempt leases and a bounded retry policy"
    statement = "Receipt delivery claims carry a finite lease with durable attempt identity, recover through startup scanning and lease-expiry reclamation, and retry at most three times with exponential backoff under the original mail identity. Group and thread delivery end in delivered or failed; permanent target errors such as a deleted group, an unwritable thread, or a deleted target Bot fail immediately with a visible reason and never retry. When a downstream Run completes before its reply mail is persisted, the persistence path processes the terminal Run immediately after commit, delivering without a second receipt, Run, commitment, or model call."
    rationale = "A receipt row whose delivery never finishes must not stay pending forever, and a lease expiring during a slow adapter call must never lose the outcome: only a stale worker's finalization is discarded, after which the fresh claim's outcome or the periodic scan finalizes the row. Wall-clock scanning keeps recovery live under substituted test clocks."
    governs = [ref.component("server"), ref.component("contracts")]
    rejected_alternatives = {
        retry_forever = "An unwritable target would burn adapter and group work on every scan, and pending forever hides the failure from the sender and the CEO.",
        fire_and_forget = "Marking delivered before the adapter confirms records success for receipts nobody ever saw.",
        in_memory_retry = "A timer-only retry loses the outstanding attempt on restart and cannot coordinate two workers on one database.",
    }
}

ael.Invariant("bot_mail_delivery_terminal_state") {
    title = "Every accepted receipt reaches a visible terminal delivery state"
    category = "consistency"
    scope = [ref.component("server"), ref.component("contracts")]
    statement = "R9 delivery claims have a finite lease and durable attempt identity; at most one worker owns a live claim, startup scanning clears dead owners, and expiry reclamation re-claims due work under the same mail identity. R10 retries are bounded at three attempts with exponential backoff; a permanent target error fails immediately with a visible reason, and a busy target is a wait rather than a miss — the receipt stays pending and due, consumes no terminal-failure budget, and is retried on the sender's next run end or scan. R11 delivered is written only after the adapter confirms; failed and delivered are both terminal, excluded from pending work, and exposed with their reason to the sender view and CEO evidence. R12 the Run-before-mail race is closed after the mail insert commits by processing the possibly already-terminal Run exactly once, and replaying that processing is idempotent."
}

impl.Bind(ref.invariant("bot_mail_delivery_terminal_state")) {
    verified_by = [
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-951 lease recovery after expiry and startup, three-attempt backoff then terminal failed, immediate permanent failure, delivered only after adapter confirmation, stale claim finalization discarded, Run-before-mail immediate delivery without duplicates, thread dispatch errors fail permanently only on deleted or archived refusals while infrastructure causes stay transient"),
    ]
}

ael.Invariant("legacy_coordinator_revocation") {
    title = "Legacy relay coordinators can be revoked and lose relay authority"
    category = "consistency"
    scope = [ref.component("server"), ref.component("contracts")]
    statement = "R13 the Web control surface exposes one explicit host-authoritative revocation for a group's legacy relay; revocation is atomic and idempotent, increments the generation, cancels queued relay turns, and closes open dispatches without rewriting or deleting accepted work and receipts. R14 a revoked coordinator cannot dispatch, authorize, or claim a return through the old relay path, and every relay authority check—authorization, dispatch, return claim, and run-ended handling—uses the same active-coordinator predicate: enabled member with the bot-management grant on an unrevoked, unpaused, untripped relay."
}

impl.Bind(ref.invariant("legacy_coordinator_revocation")) {
    verified_by = [
        impl.file("apps/server/src/bots/groups/BotGroups.test.ts", "DD-951 explicit revocation retires relay authority idempotently, a queued return is cancelled when the coordinator loses the management grant, and relay denial and CEO evidence share the grant"),
    ]
}
