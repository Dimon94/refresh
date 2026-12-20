import ael
import ael.impl
import ael.ref


ael.Decision("bot_followup_evidence_readonly") {
    title = "Follow-up evidence is a read-only projection of existing durable records"
    statement = "The host answers DD-923-compatible follow-up state and CEO activity entirely from bot_group_dispatch, bot_mail, bot_mail_senders, bot_runs, bot_group_messages, bot_commitment_coordinator_work, topic_messages, bot_thread_links, and the orchestration message projection. No commitment rows, terminal fields, or second promises are created for compatibility work, and every read performs zero writes, zero new dispatches, and zero model calls."
    rationale = "The follow-through cadence already persists ownership, accepted receipts, and the escalation receipt through its single policy owner. Duplicating terminal state in a read path would create two sources of truth that can disagree after rotation, reset, or replay. Missing evidence must surface as Unknown so consumers fail closed instead of inventing completion."
    governs = [ref.component("server"), ref.component("contracts")]
    rejected_alternatives = {
        write_back_terminal_state = "Persisting fulfilled/cancelled for legacy work would put a second write path beside the single follow-up policy owner and violate the read-only scope."
        infer_from_run_end = "A Run ending, even successfully, does not establish that the business criterion was met; only the subordinate's durable reply receipt for the same dispatch counts."
        relax_probe_authorization = "Scheduled probes have no thread, so reads authorize by enabled coordinator membership in a legacy relay group or by a bot-mail mount; a caller with neither reads nothing."
    }
}

ael.Invariant("bot_followup_evidence_integrity") {
    title = "Follow-up readback distinguishes proven states from unknown evidence"
    category = "consistency"
    scope = [ref.component("server"), ref.component("contracts")]
    statement = "R1 fulfilled is returned only when a durable subordinate completion or reply receipt exists for the same dispatch identity; Run termination alone never implies it. R2 cancelled is evidence that continuation authority was revoked—the group can no longer host the cadence or the adopting coordinator lost legitimacy—not business completion, and rotation or relay resets alone never produce it because accepted work survives both. R3 escalated is backed by the durable Inbox item id, and a terminally failed BotMail receipt is reported as failed with its visible reason rather than left pending. R4 every accepted receipt is validated slot by slot for continuity, one target, finite timestamps, and the 45-minute cadence between receipts; gaps, forged timestamps, or mismatched targets are Unknown. R5 receipt history distinguishes truncation beyond twenty rows, missing stable identity, removed targets, and deleted targets instead of one opaque boolean."
}

ael.Invariant("bot_activity_evidence_authority") {
    title = "CEO activity is authoritative content speech or explicit absence"
    category = "consistency"
    scope = [ref.component("server"), ref.component("contracts")]
    statement = "R6 last activity is the maximum content timestamp across the bot's group speech, bot-authored Activity publications, and assistant speech in its conversation and run threads; Run start and end never count as activity. R7 a bot with no recorded speech is explicitly never-active, while missing or unprovable surfaces are Unknown rather than silence. R8 more than one live bot sourced from the same coordinator template makes the CEO ambiguous, so the host returns Unknown instead of letting the consumer pick. R9 callers that neither coordinate a legacy relay group nor have bot-mail mounted receive no data; legacy relay evidence additionally requires the coordinator to hold the bot-management grant, the same predicate relay authorization and return claims use, while revoked groups remain readable for their accepted work."
}

impl.Bind(ref.invariant("bot_followup_evidence_integrity")) {
    verified_by = [
        impl.file("apps/server/src/bots/run/BotRunService.test.ts", "DD-932 reads follow-up ownership, terminal states and cadence deadlines without writing"),
        impl.file("apps/server/src/bots/run/BotRunService.test.ts", "DD-932 fails closed on forged, gapped and cancelled follow-up evidence"),
        impl.file("apps/server/src/bots/run/BotRunService.test.ts", "DD-932 reports a durable Inbox escalation as the terminal state"),
        impl.file("apps/server/src/bots/run/BotRunService.test.ts", "DD-932 reads cancellation when continuation authority is revoked, never as a rotation side effect"),
        impl.file("apps/server/src/bots/groups/BotGroups.test.ts", "S7 dispatch history distinguishes truncation, missing identity, removed and deleted targets in incompleteness causes"),
    ]
}

impl.Bind(ref.invariant("bot_activity_evidence_authority")) {
    verified_by = [
        impl.file("apps/server/src/bots/run/BotRunService.test.ts", "DD-932 aggregates CEO content activity across speech surfaces and fails closed on ambiguity"),
    ]
}
