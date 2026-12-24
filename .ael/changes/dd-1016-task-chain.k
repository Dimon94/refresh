import ael.change
import ael.ref

# DD-1016 change envelope; stable entities live in .ael/task-chain.k.
change.Change("dd-1016-task-chain") {
    title = "DD-1016 task-chain query, cost and scheduled reporting Skill"
    statement = "Expose a read-only task-chain query to every Bot, record and display truthful task-chain cost in the existing Task Report message, install the bundled reporting Skill generically, and close the Task Report content-completeness gaps."
    rationale = "Epic DD-1012 M4 and ADR 0011: users get complete delegated results, human escalations and scheduled reports with visible cost, while workflow stays in a Skill plus ordinary ScheduledTask configuration and the host remains the ledger."
    motivated_by = [
        ref.decision("task_chain_query_is_host_capability"),
        ref.decision("task_chain_reporting_is_skill_and_schedule"),
    ]
}
