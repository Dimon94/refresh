import ael.change
import ael.ref

# DD-1015 change envelope; stable entities live in .ael/work-sessions.k.
change.Change("dd-1015-work-session") {
    title = "DD-1015 Work Session dispatch and Task Report return"
    statement = "A Bot dispatches a Work Session into a work project through a once ScheduledTask; the session runs in an ordinary work-repository thread isolated from Bot memory, and the host returns one synthesized Task Report to the initiating conversation."
    rationale = "Epic DD-1012 M3 and ADR 0011: delegated work is executed by shared project machinery, not inside the requester Bot, and returns to the conversation that asked for it."
    motivated_by = [ref.decision("work_session_uses_scheduled_task_once"), ref.decision("work_session_report_is_shared_task_report_variant"), ref.decision("work_session_tools_reuse_delegated_task_mount")]
}
