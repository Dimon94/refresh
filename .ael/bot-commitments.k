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
