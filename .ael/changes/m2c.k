import ael.change
import ael.ref

change.Change("m2c") {
    title = "M2c host-owned groupless bot-mail follow-up"
    statement = "executeCoordinatorAction accepts a follow_up without groupId from a bot-mail-mounted CEO Run; the host sends slot 0 and up to three nudges through BotMail, persists the work identity, writes one Inbox escalation, and readCeoFollowUp reads it back."
    rationale = "DD-948 removes groups from venture-os, but dispatch, cadence and escalation are deterministic and stay host-owned (DD-929). One MMF: accepting the request without sending, or sending without readback, leaves the CEO plugin unable to drive a Finding to a terminal state."
    description = "Coordinator chose option A for DD-937: the host sends and escalates. Rejected: the CEO model calling plugin_bot_mail_send, plugin-stored slots, model-chosen slots, plugin-emitted Inbox escalation, and migrating in-flight group work."
    base = "1f4f3aa645"
    motivated_by = [ref.decision("bot_mail_follow_up_host_owned")]
}
