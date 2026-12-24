import ael
import ael.impl
import ael.ref

# DD-1013 (Epic DD-1012 M1). Thin contract: every Delegated Task returns one
# Task Report to its Requester. Product behavior is owned by the server
# delegated-task module and its tests; this overlay holds boundaries only.

ael.Decision("delegated_task_is_botmail_renamed") {
    title = "Delegated Task replaces BotMail by rename, not by a second protocol"
    statement = "The existing BotMail module (send, dispatchKey dedupe, receipt, bounded delivery retry, queue_after_active thread delivery, crash-orphan repair, follow-up pacing) becomes the Delegated Task module. Code, contracts, MCP tool names and user copy say Delegated Task; persisted tables are migrated in place so every in-flight mail row continues as a Delegated Task with the same id, state and attempts."
    rationale = "Epic DD-1012 fixed that the host reuses the BotMail delivery path and extends it. A parallel protocol would duplicate idempotency and retry policy and split in-flight work across two owners."
    governs = [ref.component("server"), ref.component("contracts"), ref.component("web")]
    rejected_alternatives = {
        new_task_protocol = "A fresh table and tool set beside BotMail duplicates dedupe, lease and retry rules and strands in-flight mail at cut-over."
        alias_only_rename = "Keeping BotMail names in contracts with a Delegated Task label in UI leaves two vocabularies for the same record, contrary to the Epic glossary."
    }
}

ael.Decision("delegated_task_no_round_budget") {
    title = "No per-sender round budget; the hourly wake breaker is the only automatic stop"
    statement = "max_rounds, used_rounds and the setMaxRounds action are removed from storage, contracts, MCP and UI. Delegated Task wakes count toward the recipient's DD-991 hourly wake breaker, whose threshold stays user-configurable per Bot. Manual pause, resume and reset of a sender remain."
    rationale = "The host imposes no delegation depth, budget or concurrency limit (ADR 0011); runaway loops are stopped by the per-Bot hourly breaker that already exists and that users can tune."
    governs = [ref.component("server"), ref.component("contracts"), ref.component("web")]
    rejected_alternatives = {
        keep_rounds_as_default_off = "A dormant budget keeps a second stop condition that users must understand and that the Epic removed."
    }
}

ael.Invariant("task_report_returns_to_requester") {
    title = "Every Delegated Task ends with exactly one Task Report at its Requester"
    category = "consistency"
    scope = [ref.component("server"), ref.component("contracts")]
    statement = "R1 when the executing Run ends, the host records exactly one Task Report with status completed, failed or needs_input, a non-empty summary, optional artifact links and optional pending questions. R2 if the executor never calls finish, the host synthesizes the report from the Run's last assistant message, or from the Run's error or timeout reason when no assistant message exists; the report is marked host-synthesized. R3 the report is delivered to the Requester's reply target (thread, run or group); a busy Requester thread receives it as queue_after_active, never steered into an active turn. R4 redelivery after crash, lease expiry or retry is idempotent per task id: the Requester sees at most one report message. R5 a report for a task closed by a sender reset is never delivered. R12 a needs_input report carries the executor thread id, run id and pending questions, so a later decision can wake the original executor without changing the report shape."
}

impl.Bind(ref.invariant("task_report_returns_to_requester")) {
    verified_by = [
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-1013 delivers a finished task's report to the busy requester thread after its active turn"),
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-1013 synthesizes a report from the last assistant message when the executor skips finish"),
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-1013 a needs_input report carries the executor thread, run and questions"),
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-1013 redelivery after a crash posts the report once"),
    ]
}

ael.Invariant("delegated_task_lineage") {
    title = "Lineage is recorded per layer and opaque metadata passes through"
    category = "consistency"
    scope = [ref.component("server"), ref.component("contracts")]
    statement = "R6 every Delegated Task records its root task id and its parent task id; a task sent from a Run that is itself executing a Delegated Task inherits that task's root and names it as parent, otherwise the task is its own root. R7 each task records its own Requester (sending Bot and reply target), so a nested report returns one layer up, never to the root. R8 caller-supplied metadata is stored and returned in the Task Report byte-for-byte; the host never parses it and contains no ventureId or other business identity. R9 the executor receives the task text, not the Requester's conversation. R13 the plugin bridge keeps mail.mounted and the follow-up action with unchanged meaning; already-mounted Bots list the delegated_task tools after the rename."
}

impl.Bind(ref.invariant("delegated_task_lineage")) {
    verified_by = [
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-1013 a nested task inherits root, names its parent and reports one layer up"),
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-1013 metadata round-trips unchanged into the task report"),
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-1013 mounted bots list delegated_task tools and the plugin bridge keeps mail.mounted"),
    ]
}

ael.Invariant("delegated_task_migration_lossless") {
    title = "Rename and budget removal lose no in-flight work"
    category = "consistency"
    scope = [ref.component("server")]
    statement = "R10 after the migration every pre-existing mail row is readable as a Delegated Task with unchanged id, state, attempts, receipt and dispatchKey; running and pending rows still reach delivery; dispatchKey dedupe still returns the original task. Senders that were stopped only by an exhausted round budget become active; paused and timeout-tripped senders stay stopped."
}

impl.Bind(ref.invariant("delegated_task_migration_lossless")) {
    verified_by = [
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-1013 migrates in-flight BotMail rows to delegated tasks without loss"),
    ]
}

ael.Invariant("delegated_task_breaker_stop") {
    title = "The hourly breaker stops delegation loops without a round budget"
    category = "liveness"
    scope = [ref.component("server")]
    statement = "R11 two Bots delegating to each other indefinitely are stopped when either Bot's runs in the last hour reach its configured maxRunsPerHour; the blocked send returns a visible breaker error and the breaker stays tripped until the user resets it."
}

impl.Bind(ref.invariant("delegated_task_breaker_stop")) {
    verified_by = [
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-1013 a delegation ping-pong trips the configured hourly breaker"),
    ]
}

ael.Decision("dd1013_deferred_scope") {
    title = "DD-1013 deferred items"
    statement = "Reports for self-initiated (non-delegated) runs, the legacy ceo-stall storage key, Inbox decision cards for needs_input, and mobile Bot management stay outside this MMF. needs_input ends the task; the Requester answers by sending a new Delegated Task under the same root."
    rationale = "They are separate Epic DD-1012 questions or later MMFs and do not change the report-return guarantee."
    governs = [ref.component("server"), ref.component("web"), ref.component("mobile"), ref.component("mobile_nitro")]
}
