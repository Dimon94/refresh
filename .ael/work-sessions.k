import ael
import ael.impl
import ael.ref

# DD-1015 (Epic DD-1012 M3). Thin contract: a Bot dispatches a Work Session
# into a work project through ScheduledTask once; the work happens in an
# ordinary project thread with no Bot memory, and one Task Report returns to
# the initiating conversation. Product behavior is owned by the server
# work-session module and its tests; this overlay holds boundaries only.

ael.Decision("work_session_uses_scheduled_task_once") {
    title = "A Work Session is a once ScheduledTask aimed at the work project"
    statement = "Bot dispatch creates an ordinary ScheduledTask with schedule once, projectId set to the work project, createdFrom set to the initiating thread reference, an unbound new thread in that project, createdBy system and creationSource server. The task prompt is the requested task text; the task title is derived from it and the execution uses the work project's default model selection and ordinary unbound-thread workspace defaults. The host dispatches it immediately through the scheduled-task run path. No separate thread-launch protocol and no Bot run represent the Work Session."
    rationale = "Epic DD-1012 and ADR 0011 fix the reuse boundary: execution is shared ScheduledTask machinery in the work project, not a second executor and not work inside the Bot's own conversation."
    governs = [ref.component("server"), ref.component("contracts")]
    rejected_alternatives = {
        direct_thread_launch = "Launching a plain project thread beside ScheduledTask duplicates dispatch, workspace resolution and once-consumption. The accepted reuse surface is ScheduledTask once."
        bot_run_executor = "Running the work as a Bot Run would inherit Bot identity and would misrepresent an ordinary project thread as a Bot executor."
        bound_bot_thread = "Sending into a thread linked to the Bot conversation would carry Bot context and violate the isolation boundary."
    }
}

ael.Decision("work_session_no_bot_memory_or_host_limits") {
    title = "Work Session sees the work repository only; the host imposes no delegation limits"
    statement = "The Work Session thread is built by the ordinary project prompt path. It receives the task text and the work repository's normal context (project workspace instructions, files and tools), never Bot conversation prompt, Bot memory, commitments, requester conversation, Bot model selection or Bot credentials. It may run alongside any number of Work Sessions from any number of Bots in the same repository. Host code adds no delegation-depth, budget, concurrency or per-repository cap, and contains no CEO-specific names or business venture identifier. A target project without a usable default model fails dispatch visibly before a Work Session is accepted."
    rationale = "ADR 0011 separates mechanism in host code from business roles and keeps policy in configuration or the model. Work is scoped by the target repository and task, not by the requester's private memory."
    governs = [ref.component("server"), ref.component("contracts")]
    rejected_alternatives = {
        inherit_bot_prompt = "Passing the Bot conversation prompt would expose Bot memory and commitments to work threads that do not belong to that Bot."
        single_session_per_repository = "A repository-wide lock would be an unrequested host concurrency cap and would block multiple Bots or tasks on one work project."
        business_role_names = "Naming a CEO or venture identifier in host code bakes one organization's roles into the product mechanism."
    }
}

ael.Decision("work_session_report_is_shared_task_report_variant") {
    title = "Work Session reports share the Task Report union without faking a Bot executor"
    statement = "The shared Task Report type becomes a tagged union. The existing Bot Task Report keeps every existing field and its wire and wake semantics unchanged: executorThreadId, executorRunId and questions still identify and wake the original executor for M2 Inbox decisions, and an optional executorKind may be absent for existing persisted Bot reports. The new Work Session Task Report has executorKind work_session plus executorProjectId and executorScheduledTaskId instead of executorBotId and executorRunId, while sharing taskId, rootTaskId, parentTaskId, requesterBotId, executorThreadId, status, summary, artifacts, questions, metadata and synthesized. Work Sessions have no finish tool; the host always synthesizes their report as completed or failed with a non-empty summary and empty questions and artifacts. If an execution session encounters a decision that requires a human, it ends as failed with the stop reason, and the Requester decides whether to re-dispatch or report it to the human. needs_input and Inbox decision flows remain Bot-only."
    rationale = "M4 task-chain queries and Requester conversations need one truthful report vocabulary across executor kinds. A nullable Bot field or a synthetic Bot id would make invalid states representable and mislead later chain queries."
    governs = [ref.component("server"), ref.component("contracts")]
    rejected_alternatives = {
        fake_bot_executor = "Putting the requester or a placeholder in executorBotId and executorRunId would claim a Bot run performed project work and corrupt lineage."
        separate_incompatible_report = "A Work Session-only report type beside the M1 report would force M4 and every consumer to maintain two unrelated chain shapes."
        nullable_bot_fields = "Making Bot-specific fields optional on one flat struct weakens typing for every existing delegated-task consumer."
        work_session_finish_tool = "Adding a finish tool would expand scope beyond host-synthesized completion and duplicate the Bot task protocol inside project threads."
    }
}

ael.Decision("work_session_lineage_idempotence_and_scope") {
    title = "Lineage, idempotency and the explicit M1/M2/M4 boundaries"
    statement = "Each accepted Work Session records its own taskId, rootTaskId, parentTaskId, requesterBotId, initiating thread, persisted reply target, work project, scheduledTaskId, optional dispatchKey and opaque metadata in its own work_sessions storage, never in delegated_tasks rows. If the invoking Bot Run is executing a Delegated Task, the Work Session inherits that task's root and names it as parent; otherwise it is its own root with no parent. An explicit dispatchKey is deduplicated per requester Bot: a repeat returns the original session identity and creates no second ScheduledTask, thread or report. DD-1015 leaves M1 behavior and its closeout leftovers untouched: finish calling with an omitted status dropping artifacts/questions, stale receipt wording in the delegated-task send tool, CLI finish options, the 5-second timing wording in user documentation, undelivered-warning UI or clearing, empty error_reason summary edges, coalesced-wake lineage attribution and tripped-Bot follow-up/budget edge cases stay follow-ups outside this MMF. Work Session needs_input is deferred to a future MMF; an execution session that needs a human decision ends failed with the stop reason and the Requester decides whether to re-dispatch or escalate. DD-1015 also excludes Inbox decision cards and needs_input decisions owned by M2, and task-chain query or scheduled-reporting tools owned by M4; M4 consumes the recorded lineage and Task Report union."
    rationale = "A Work Session is a project execution, not a BotMail delegation, so its rows and retries must not disturb M1/M2 delegated tasks while still exposing truthful lineage. Naming excluded follow-ups keeps this MMF minimal and avoids silent scope capture from parallel work."
    governs = [ref.component("server"), ref.component("contracts")]
    rejected_alternatives = {
        reuse_delegated_tasks_rows = "Storing a Work Session as a delegated task row would require a fake executor Bot and would disturb M1/M2/M4 queries over delegated_tasks."
        fix_m1_leftovers_here = "Bundling unrelated M1 follow-ups would widen the shared-file surface and collide with parallel M2/M4 work."
        inbox_for_work_sessions = "Work Sessions have no Bot finish protocol, so creating needs_input decisions would invent a decision source M2 does not own."
    }
}

ael.Decision("work_session_tools_reuse_delegated_task_mount") {
    title = "Work Session tools reuse the delegated-task mount and its switch"
    statement = "Work Session start and status capabilities are registered under the existing delegated-task plugin mount and its existing project/thread enable switch and permissions; no second plugin mount or Work Session-specific enable toggle is introduced. Any mounted Bot uses the same delegation tool surface regardless of its business role."
    rationale = "ADR 0011 gives every Bot the same delegation tools; one mount means one permission and one switch. A separate mount would duplicate exposure and could diverge between Bots."
    governs = [ref.component("server"), ref.component("contracts")]
    rejected_alternatives = {
        separate_work_session_mount = "A second mount adds another enable switch and permission surface for the same delegation capability."
        per_role_delegation_tools = "Exposing Work Session tools only to named roles would bake business hierarchy into host wiring."
    }
}

ael.Decision("dd1015_shared_file_boundaries") {
    title = "Parallel M2/M4 shared-file boundaries"
    statement = "BotConversationPrompt.ts is untouched: Work Session threads never enter the Bot conversation prompt builder. BotMail.ts is not changed in behavior: DD-1015 only consumes the same caller-derivation rules (through a shared read-only helper extracted without changing delegated-task send, follow-up, status or delivery), and it touches no delegated_tasks row. packages/contracts/src/bots.ts changes only the Task Report declaration to the tagged union described above, preserving the existing Bot report fields, status values, Delegated Task schemas and tool constants byte-compatible; new Work Session tool contracts live in a new contracts module. M2 DD-1014 owns Inbox cards and needs_input handling and must ignore the work_session variant; M4 DD-1016 owns chain-query and scheduled-reporting tools and may read the union and Work Session lineage. BotGroups receives only an additive report-delivery path that leaves existing delegated-task receipt delivery unchanged."
    rationale = "Parallel M2 and M4 edit the same Bot subsystem; a narrow declared boundary prevents semantic and textual collisions while still allowing one shared report vocabulary."
    governs = [ref.component("server"), ref.component("contracts")]
}

ael.Invariant("work_session_uses_scheduled_once") {
    title = "Work Session dispatch reuses ScheduledTask once in the work project"
    category = "consistency"
    scope = [ref.component("server"), ref.component("contracts")]
    statement = "R1 dispatching from a mounted Bot conversation, run or group creates exactly one ScheduledTask with schedule type once, projectId equal to the requested work project, createdFrom naming the initiating thread, an initial unbound new-thread mode, task prompt equal to the requested task text and a non-empty title derived from it. R2 the task runs immediately once through the existing scheduled-task path and launches one ordinary thread in the work project; a typical second Bot may target the same project and get its own thread and ScheduledTask without a repository-wide cap. R3 a target project that does not exist or has no usable default model selection rejects dispatch visibly without accepting a Work Session or creating a ScheduledTask. R4 a caller that is not a mounted Bot conversation, run or group is rejected without side effects."
}

ael.Invariant("work_session_no_bot_context") {
    title = "Work Session context is the work repository, never Bot memory"
    category = "security"
    scope = [ref.component("server")]
    statement = "R5 the launched work thread is a normal project thread promoted by the work project's default model and ordinary workspace defaults, not by the requester Bot's model, runtime or credentials. R6 its prompt contains the task text and none of the requester Bot's memory, commitments, conversation history, requester identity or metadata; the ordinary work-project context and generic scheduled-task attribution may appear. R7 the Work Session does not pass through the Bot conversation prompt builder and creates no Bot Run or delegated_tasks row."
}

ael.Invariant("work_session_reports_to_requester") {
    title = "Exactly one host-synthesized Task Report returns to the initiating conversation"
    category = "liveness"
    scope = [ref.component("server"), ref.component("contracts")]
    statement = "R8 every accepted Work Session produces one Task Report with executorKind work_session, truthful project/scheduledTask/thread identity, status completed for a successful terminal run or failed for launch failure, execution error, timeout, cancellation or stop, and synthesized true with empty questions and artifacts. R9 the report summary is non-empty: on success it is the Run's last assistant text or a visible fallback when no text exists; on failure it is the Run error or terminal reason or a visible fallback. R10 the report is delivered to the reply target persisted at dispatch (Requester thread, run or group); a busy Requester thread receives it queued after its active turn, never steered into it, and the text never instructs a Work Session recipient to send a new delegated task. R11 retries, lease expiry, delivery crash or server restart after acceptance still results in at most one visible report message per Work Session taskId; permanent delivery failure is recorded once without silently dropping the report record. R12 metadata supplied by the caller is stored and returned byte-for-byte in the report; the host never parses it."
}

ael.Invariant("work_session_identity_and_lineage") {
    title = "Work Session identity, dedupe and task-chain lineage are durable"
    category = "consistency"
    scope = [ref.component("server"), ref.component("contracts")]
    statement = "R13 an explicit dispatchKey is unique per requester Bot: a repeated dispatch with the same key returns the original task and ScheduledTask identity with deduped true and creates no second ScheduledTask, work thread or report; another Bot may use the same key independently and an omitted key always creates a new Work Session. R14 every Work Session records its own taskId, rootTaskId, requesterBotId and persisted reply target; when invoked from a Bot Run that is executing a Delegated Task it inherits that task's rootTaskId and sets parentTaskId to that task, otherwise rootTaskId is its own taskId and parentTaskId is null. R15 the lineage and report records are readable for M4 chain queries, and dispatch dedupe survives a process restart after the first accepted dispatch."
}

ael.Invariant("bot_task_report_unchanged") {
    title = "Existing Bot Task Report fields and wake semantics remain unchanged"
    category = "consistency"
    scope = [ref.component("server"), ref.component("contracts")]
    statement = "R16 the Bot Task Report variant keeps every existing field, wire representation and meaning unchanged: taskId, rootTaskId, parentTaskId, requesterBotId, executorBotId, executorThreadId, executorRunId, status including needs_input, summary, artifacts, questions, metadata and synthesized. Existing persisted Bot reports without executorKind still decode as Bot reports, and executorThreadId, executorRunId and questions retain their existing delivery and wake behavior for the original executor and M2 Inbox decisions; formatting and delivery of Bot reports remain unchanged."
}

impl.Bind(ref.invariant("work_session_uses_scheduled_once")) {
    verified_by = [
        impl.file("apps/server/src/bots/workSessions/WorkSessionService.test.ts", "DD-1015 dispatches a once ScheduledTask in the work project and allows multiple Bots on the same repo"),
        impl.file("apps/server/src/bots/workSessions/WorkSessionService.test.ts", "DD-1015 rejects unknown projects, missing default models, and non-Bot callers without side effects"),
    ]
}

impl.Bind(ref.invariant("work_session_no_bot_context")) {
    verified_by = [
        impl.file("apps/server/src/bots/workSessions/WorkSessionService.test.ts", "DD-1015 isolates Work Session prompt and model from Bot memory, credentials, runs, and delegated_tasks"),
    ]
}

impl.Bind(ref.invariant("work_session_reports_to_requester")) {
    verified_by = [
        impl.file("apps/server/src/bots/workSessions/WorkSessionService.test.ts", "DD-1015 synthesizes completed and failed Work Session reports with non-empty summaries and queues busy thread delivery"),
        impl.file("apps/server/src/bots/workSessions/WorkSessionService.test.ts", "DD-1015 recovers delivery after transient failure, lease expiry, and permanent refusal without dropping the report"),
        impl.file("apps/server/src/bots/workSessions/WorkSessionService.test.ts", "DD-1015 recovers restart windows between upsert/runNow and after launch, and does not race in-flight start"),
        impl.file("apps/server/src/bots/workSessions/WorkSessionService.test.ts", "DD-1015 findLaunchedWorkSessionThread recovers launched threads from migrated orchestration projection tables"),
        impl.file("apps/server/src/bots/workSessions/WorkSessionService.test.ts", "DD-1015 waits for a pending restart continuation instead of reporting the cut run"),
        impl.file("apps/server/src/bots/workSessions/WorkSessionService.test.ts", "DD-1015 stops and fails a Work Session when a pending human question or approval blocks execution"),
    ]
}

impl.Bind(ref.invariant("work_session_identity_and_lineage")) {
    verified_by = [
        impl.file("apps/server/src/bots/workSessions/WorkSessionService.test.ts", "DD-1015 enforces per-Bot dispatchKey dedupe across restarts and records task-chain lineage"),
    ]
}

impl.Bind(ref.invariant("bot_task_report_unchanged")) {
    verified_by = [
        impl.file("apps/server/src/bots/workSessions/WorkSessionService.test.ts", "DD-1015 preserves Bot Task Report wire compatibility, fields, and needs_input formatting alongside work_session reports"),
    ]
}

# BDD scenarios (executable anchors are added when the Work Session tests exist):
# Given a mounted Bot conversation and a target work project with a default model,
# When the Bot starts a Work Session with task text,
# Then one once ScheduledTask is stored in the work project with createdFrom naming the initiating thread and one ordinary work-project thread runs it.
#
# Given a requester Bot with memory, commitments and a private model,
# When its Work Session thread is launched,
# Then the thread prompt contains only the task text plus ordinary work-repository context and uses the work project's default model, with no Bot memory or Bot Run.
#
# Given an accepted Work Session whose normal thread finishes with assistant text,
# When its terminal run is observed,
# Then exactly one synthesized completed Task Report with the lineage and non-empty summary reaches the persisted requester reply target, queued behind any busy turn.
#
# Given an accepted Work Session whose execution fails, times out or produces no assistant text,
# When its terminal outcome is observed,
# Then one synthesized failed (or completed fallback) Task Report with a non-empty summary is recorded and delivered, and crash/restart retries still show one message.
#
# Given a dispatch from a Bot Run that is executing a Delegated Task and a second dispatch from an ordinary Bot conversation,
# When both Work Sessions are accepted,
# Then the first inherits that Delegated Task's root and parent while the second is its own root with no parent, and opaque metadata returns unchanged.
#
# Given two Bots dispatching to the same repository and one requester repeating the same dispatchKey,
# When the duplicate call and both Bots' calls are processed,
# Then each Bot gets its own Work Session in the repository and the duplicate key returns the original identity with no second scheduled task or report.
