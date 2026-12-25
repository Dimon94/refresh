import ael
import ael.impl
import ael.ref

# DD-1016 (Epic DD-1012 M4). Thin contract: task-chain pull query, truthful
# chain cost in conversation, and a reporting Skill paired with ordinary
# ScheduledTask configuration. The host owns the ledger and delivery
# mechanism; reporting behavior and judgment stay in the Skill and the model.

ael.Decision("task_chain_query_is_host_capability") {
    title = "Task-chain lookup is an always-available read-only host MCP tool"
    statement = "task_chain_query is a core server MCP tool taking a root task id and returning host-stored Delegated Task lineage, per-layer Requester/executor records, stored Task Reports and truthful cost. It is available to every Bot Run and Bot conversation, claimed or unclaimed, without the bot-mail plugin mount, a per-Bot allowlist, project configuration or user approval. It never subscribes, lists all tasks, streams events, wakes a Bot or mutates task/delivery state. The host exposes opaque task ids, identities, states, report content and cost only; it contains no CEO-specific concept or ventureId. Because this is a read-only record query, it is available without the Delegated Tasks mount: a reporting Bot need not mount delegation tools to read chains. Dispatching tasks and work sessions remains behind that mount per DD-1015."
    rationale = "ADR 0011 makes the host the ledger and requires root task id and every layer's Requester to be queryable for reporting Skills, Meta-Retro and any Bot. Existing delegated-task tools are gated by the bot-mail mount, so they cannot serve a reporting Bot or any other unmounted Bot; a pull-only record query is the smallest mechanism that does without creating a global listener or a reporting special case. Sending work remains a separate mounted capability."
    governs = [ref.component("server"), ref.component("contracts")]
    rejected_alternatives = {
        mount_gated_plugin_tool = "A tool behind the Delegated Tasks mount is unavailable to unmounted Bots and violates the all-Bot requirement."
        global_bot_activity_stream = "A subscription or live timeline lets any Bot listen to all Bots and contradicts the Epic's conversation visibility rule."
        host_reporting_endpoint = "A dedicated reporting route, timer or event would make reporting a host feature instead of a Skill and schedule configuration."
    }
}

ael.Decision("task_chain_reporting_is_skill_and_schedule") {
    title = "Reporting is a Skill plus an ordinary ScheduledTask run, not host code"
    statement = "The host ships the generic task-chain-reporting Skill and materializes bundled and template Skills into every Bot's private home in provider-discoverable locations. A user configures any Bot with an ordinary Bot ScheduledTask whose prompt names the root task id and the Skill; the existing scheduler wakes a normal Bot Run and the existing run-summary path posts the result to the conversation. The Skill decides, per its instructions and the model's judgment, how to call task_chain_query and summarize results, open questions and cost. Installation is file materialization into provider-visible Skill locations only: this MMF does not change the Bot's resident prompt or how Skill descriptions/bodies are disclosed and loaded; progressive disclosure belongs to DD-1017. No reporting-specific scheduler, event branch, listener, Bot type or provider path exists; removing the schedule or Skill stops future reports."
    rationale = "ADR 0011 assigns mechanism to the host, workflow to configuration and Skills, and judgment to the model. Generic Skill materialization also closes the existing gap where template skills were hashed and imported but never installed into a Bot home."
    governs = [ref.component("server")]
    rejected_alternatives = {
        built_in_reporter_bot = "A privileged reporter Bot or host branch would violate the rule that any Bot may be configured for the same reporting behavior."
        host_report_events = "Emitting host-special reporting messages beside Task Report delivery duplicates delivery and risks broadcasting intermediate task activity."
    }
}

ael.Invariant("task_chain_query") {
    title = "Any Bot can pull a complete task chain by root id with no side effects"
    category = "consistency"
    scope = [ref.component("server"), ref.component("contracts")]
    statement = "Q1 task_chain_query is listed and callable by every Bot Run and Bot conversation, claimed or unclaimed, without mounting Delegated Tasks, adding it to the Run tool allowlist, project trust, or asking the user for approval; it is auto-approved read-only because it is a record query and a reporting Bot may not mount delegation tools. Sending tasks or Work Sessions keeps its existing delegated-task mount gate. Q2 input is a root task id; a known root returns every Delegated Task row sharing that root in deterministic root-first creation order with task id, parent task id, root task id, each layer's Requester (requester Bot and stored reply target), state, and the stored Task Report when one exists, including host-synthesized reports and their questions, artifacts, metadata and status. The executor shape follows the Task Report variant without fabricating a Bot or Run: a bot variant returns its executor Bot (and Run identity when recorded); a work_session variant returns its project, ScheduledTask and execution-session thread. An unknown root returns an explicit not-found result. Q3 the result is complete with no row cap, truncation or hidden history window, and exposes no task prompt text, thread transcript or role/business data. Q4 lookup is strictly read-only: it creates no task, message, wake, subscription or lease change and never changes task state, report, receipt, attempts, delivery or read state. Q5 a report is returned exactly as recorded; retry/redelivery or reconciliation neither duplicates a task row in the result nor creates a second report. Q6 query is lookup by root only; there is no list-all-Bots, watch, subscribe or live-stream operation."
}

impl.Bind(ref.invariant("task_chain_query")) {
    verified_by = [
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-1016 every Bot can query a complete task chain by root id"),
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-1016 task-chain query is read-only and unknown roots are explicit"),
        impl.file("apps/server/src/mcp/McpToolExposure.test.ts", "DD-1016 task_chain_query is exposed without mounting Delegated Tasks"),
    ]
}

ael.Invariant("task_chain_cost_truthful") {
    title = "Task-chain cost is recorded truthfully, aggregated without double counting, and shown in the existing report message"
    category = "consistency"
    scope = [ref.component("server"), ref.component("contracts")]
    statement = "C1 cost is snapshotted per task independently of executor kind. For a bot Task Report variant the host takes the executing Run's token totals and cost on task completion; for a work_session Task Report variant the Work Session integration supplies the session's snapshot: whichever of DD-1015 and DD-1016 merges second wires it, and until wired its work_session tasks are explicitly unavailable cost. An amount carries its source (provider-reported or model-priced) and currency, while absent usage, pricing failure or an unpriceable provider is recorded explicitly as unpriced or unavailable. C2 a task's snapshot is idempotent per task and exposed before the Task Report is delivered or queryable; crash recovery or reconciliation recomputes at most one snapshot per task and never suppresses, delays indefinitely or duplicates delivery. C3 chain cost sums each task's own execution source only (its executor Run or Work Session, never the Requester again), counts every task under the root at most once, and marks the aggregate incomplete when any task is missing a snapshot or any cost is unpriced/unavailable; an unknown, unpriced or unavailable value is never rendered as zero dollars and missing token counts are never zero. C4 the existing delivered Task Report message gains a host-rendered task-chain cost section showing known USD and tokens with source and completeness marks, without adding a second message or changing one-report-per-task idempotency. C5 task-chain query returns the per-task snapshots and chain aggregate using the same pricing semantics, returns the work_session executor variant without a fabricated Bot or Run, and a configured reporting Skill includes that cost in its scheduled report."
}

impl.Bind(ref.invariant("task_chain_cost_truthful")) {
    verified_by = [
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-1016 task-chain cost is aggregated per task without double counting"),
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-1016 unpriced and unavailable cost is never displayed as zero"),
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-1016 Task Report includes the host-rendered task-chain cost once"),
    ]
}

ael.Invariant("task_chain_reporting_skill") {
    title = "A bundled reporting Skill and template Skills are installed generically and run on ordinary schedules"
    category = "consistency"
    scope = [ref.component("server")]
    statement = "S1 every Bot home receives the bundled task-chain-reporting Skill and the Skills defined by its template in provider-discoverable Skill locations (including generic and Claude-specific roots) on creation or next Run; materialization is idempotent, refreshes owned Skill files when the bundled or template version changes, and never deletes user-added Skills. This is file installation only: changing the Bot's resident prompt, Skill disclosure or progressive loading belongs to DD-1017 and is untouched here. S2 a Bot with an ordinary ScheduledTask whose prompt requests a report for a root task uses that Skill to pull the complete chain and produce one scheduled summary of task results, questions requiring human judgment, and truthful chain cost; intermediate task reports and activities are not echoed, and irreversible decisions remain for the human. S3 reporting uses the existing ScheduledTask store/scheduler and normal Bot Run summary delivery; the host has no reporting-specific schedule, event, timer, endpoint, Bot kind or branch, and any Bot with an enableable schedule can be configured this way."
}

impl.Bind(ref.invariant("task_chain_reporting_skill")) {
    verified_by = [
        impl.file("apps/server/src/bots/skills/materializeBotSkills.test.ts", "DD-1016 bundled and template Skills materialize into every Bot home"),
        impl.file("apps/server/src/bots/skills/materializeBotSkills.test.ts", "DD-1016 reporting Skill updates owned files without deleting user Skills"),
        impl.file("apps/server/src/bots/run/BotRunService.test.ts", "DD-1016 reporting Skill uses the task-chain query and ordinary scheduled run path"),
    ]
}

ael.Invariant("task_chain_report_completeness") {
    title = "Task Reports preserve supplied content and never synthesize an empty summary"
    category = "consistency"
    scope = [ref.component("server")]
    statement = "F1 when an executor finishes with artifacts or pending questions but omits the status field, the host retains those artifacts and questions in the Task Report instead of dropping them. F2 when the executor never calls finish, host synthesis always produces a non-empty summary, falling back to a non-empty generic failure/timeout description when the Run error reason is empty or whitespace; no delivered Task Report has an empty receipt summary. F3 these completeness guarantees feed the same one Task Report recorded for the task and returned by task-chain query."
}

impl.Bind(ref.invariant("task_chain_report_completeness")) {
    verified_by = [
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-1016 finish without status preserves report artifacts and questions"),
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-1016 host-synthesized report never has an empty summary"),
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-1016 task-chain query returns stored and synthesized reports unchanged"),
    ]
}

ael.Decision("dd1016_shared_surfaces_and_deferred_scope") {
    title = "DD-1016 shared surfaces and deferred items"
    statement = "M4 leaves Delegated Task send/dedupe/retry/lineage/per-layer delivery semantics unchanged and makes only additive report-completeness, work_session-compatible Task Report union and cost-display changes; it does not rewrite BotConversationPrompt, existing bots wire contracts, or the resident prompt/Skill disclosure. Inbox decision cards and needs_input resolution remain DD-1014, Work Session execution remains DD-1015 (M3 owns the TaskReport executorKind union and work_session variant), progressive-disclosure prompt/home cleanup belongs to DD-1017, and CEO-specific names plus ventureId migration remain DD-1018. M4 adds no frontend or mobile view, no live activity feed, no global listener, no host reporting route, no depth/budget/concurrency cap, and no human-decision automation. M1 leftovers outside the two report-completeness fixes above (undelivered-warning clearability, Open in Runs link, full-budget send acceptance, tripped-sender follow-up wait, merged-wake attribution, inReplyTo AEL/test-binding wording, timing doc edge, CLI finish fields, send-tool receipt copy, reviewer routing) are not changed."
    rationale = "Keeps M4 narrow and merge-safe beside parallel M2 and M3 while explicitly accounting for every M1 handoff note and every deferred Epic surface."
    governs = [ref.component("server"), ref.component("contracts")]
}
