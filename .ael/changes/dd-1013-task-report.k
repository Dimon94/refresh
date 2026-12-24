import ael.change
import ael.ref

# DD-1013 change envelope; stable entities live in .ael/delegated-tasks.k.
change.Change("dd-1013-task-report") {
    title = "DD-1013 Task Report return for Delegated Tasks"
    statement = "Rename BotMail to Delegated Task, return one Task Report per task to its Requester, record lineage, and remove the round budget in favor of the hourly breaker."
    rationale = "Epic DD-1012 M1: delegated work must always come back to whoever asked, through the existing BotMail delivery path."
    motivated_by = [ref.decision("delegated_task_is_botmail_renamed"), ref.decision("delegated_task_no_round_budget")]
}
