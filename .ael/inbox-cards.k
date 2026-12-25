import ael
import ael.impl
import ael.ref

# DD-1014 (Epic DD-1012 M2). Thin contract: in-conversation Inbox Conversation Card,
# human-only first-decision-wins, decision wake to original executor/proposer,
# Inbox detail list, and sidebar badge jump.

ael.Invariant("inbox_card_single_anchor") {
    title = "Each Inbox Item appears once as a card in its human-facing conversation"
    category = "consistency"
    scope = [ref.component("server"), ref.component("web")]
    statement = "R1 only an irreversible issue that reaches a human creates an Inbox Item and Conversation Card, exactly once per report: a needs_input Task Report whose Requester is a human is anchored to the task-chain top conversation in which that human is the Requester, and a Bot's explicit refresh.inbox escalation (carrying its diagnosis and attempted steps) is anchored to its existing source conversation or the Bot conversation that issued the scheduled report; delivery retries, reconnects, refreshes and report redelivery never create a second card or show an extra card in an intermediate non-human executor thread. R2 every refresh.inbox Inbox Item shares the same pending/decided record; an item with a source conversation renders as one card there, while an item with no source conversation remains visible and decidable in the Inbox detail list. R3 existing Inbox Item ids, decisions and decided states survive unchanged and are never reopened. R13 when the Requester is a Bot, a needs_input Task Report is delivered only through the existing M1 path to that Bot; its model may answer, reassign or escalate, and the host automatically creates no Inbox Item and renders no Conversation Card."
}

impl.Bind(ref.invariant("inbox_card_single_anchor")) {
    verified_by = [
        impl.file("apps/server/src/bots/desk/inboxCard.test.ts", "R1/R13 creates exactly one anchored Inbox Item for human-requester needs_input and none for Bot-requester needs_input"),
        impl.file("packages/client-runtime/src/inboxCards.test.ts", "merges each inbox card once, anchoring task cards after their receipt message"),
    ]
}

ael.Invariant("inbox_human_only_first_decision") {
    title = "Only a human decides an Inbox Item and the first decision wins"
    category = "consistency"
    scope = [ref.component("server"), ref.component("web"), ref.component("contracts")]
    statement = "R4 an Inbox Item card shows the report summary, question or decision basis, and exactly adopt, reject-with-reason and dismiss actions; reject without a non-empty reason or a known rejection reason code is refused and leaves the item pending; dismiss only closes the item. R5 only an authenticated human through a client path can decide; no Bot, MCP tool or model tool can submit a decision. R6 a card decision and an Inbox detail-list decision are equivalent; the first successful decision commits atomically and synchronizes across the card, Inbox list, sidebar count and all open clients, while later decisions are rejected as already decided without overwriting it. R7 a decided card updates in place to adopted, rejected with its reason, or dismissed and offers no further action."
}

impl.Bind(ref.invariant("inbox_human_only_first_decision")) {
    verified_by = [
        impl.file("apps/server/src/bots/desk/inboxCard.test.ts", "R2/R6 streams thread inbox updates on decision and enforces first-decision-wins"),
        impl.file("apps/web/src/bots/HomeDesk.browser.test.tsx", "DD-1014 renders in-conversation Inbox card, validates rejection, distinguishes dismiss copy, and handles already-decided race"),
    ]
}

ael.Invariant("inbox_decision_wakes_executor") {
    title = "Adopt or reject wakes the original executor in a new Bot Run with the decision"
    category = "liveness"
    scope = [ref.component("server")]
    statement = "R8 after a human adopt or reject, the host wakes the proposer in a new Bot Run with its original context: for a human-requester needs_input Task Report, the original executor Bot that emitted it, bound to its executor thread, executor run, pending questions and task id; for a Bot's refresh.inbox escalation, the Bot that proposed that item. The wake input carries the adopted outcome, or the rejection reason on reject. R9 dismiss only closes the item without waking any Bot and the card states that the task will not continue (or for non-task escalations, that follow-up stops); concurrent, retried or duplicate notifications for one decision wake at most once and never create a second Bot Run. A decision committed while the server is down still wakes after restart. R10 the woken Bot sees the decision and any rejection reason in the new run, and the original executor resumes its task from the breakpoint where applicable under the existing run, budget and hourly breaker rules, with no new delegation depth, budget or concurrency cap."
}

impl.Bind(ref.invariant("inbox_decision_wakes_executor")) {
    verified_by = [
        impl.file("apps/server/src/bots/desk/inboxCard.test.ts", "R8/R9 resolves wake targets for adopt/reject with original executor context and never wakes on dismiss"),
        impl.file("apps/server/src/bots/run/BotRunService.test.ts", "DD-1014 R8/R9 a decision made just before a crash wakes its proposer exactly once"),
    ]
}

ael.Invariant("inbox_detail_list_and_badge") {
    title = "The Inbox page is a detail list and the sidebar badge opens the conversation"
    category = "consistency"
    scope = [ref.component("web"), ref.component("desktop")]
    statement = "R11 the Inbox page becomes a pending/decided detail list showing title, source Bot or conversation, state, decision and rejection reason, with a link to the source conversation and equivalent decision entry; when empty, the Needs attention tab remains visible with an empty state while Home defaults to Recent. R12 when a pending item exists, clicking the sidebar Inbox badge opens the conversation card of the newest pending item; with no pending item it opens the Inbox detail list; the badge count agrees with the detail list and card decisions."
}

impl.Bind(ref.invariant("inbox_detail_list_and_badge")) {
    verified_by = [
        impl.file("apps/web/src/bots/HomeDesk.browser.test.tsx", "HomeDesk"),
    ]
}

ael.Decision("dd1014_executor_is_proposer") {
    title = "The wake target is the original executor or the explicit escalation proposer"
    statement = "For a human-requester needs_input Task Report, the host wakes the original executor Bot that emitted it (using its executor thread, run and questions), not an intermediate Requester. For a Bot's explicit refresh.inbox escalation, the host wakes the Bot that proposed that item. This resolves the Linear wording '提出方' with the M2 scope and M1 R12."
    rationale = "M1 records the executor run identity and questions specifically so a later decision can resume the original executor; an escalation has no pending needs_input executor wake, so its proposer is the Bot that asked the human."
    governs = [ref.component("server")]
}

ael.Decision("dd1014_human_intake_only") {
    title = "Bot Requester needs_input does not create an Inbox Item"
    statement = "When the Requester of a Delegated Task is a Bot, a needs_input Task Report follows the existing M1 delivery to that Bot and its model decides whether to answer, reassign or escalate. The host creates no Inbox Item or Conversation Card automatically; only a report or escalation that reaches a human creates one."
    rationale = "ADR 0011 assigns diagnosis, retry and re-delegation to the Requester model and reserves Inbox Items for irreversible decisions that people must make; automatically showing every Bot-to-Bot needs_input to a human would turn diagnosis into human interrupt noise."
    governs = [ref.component("server")]
}

ael.Decision("dd1014_shared_file_boundaries") {
    title = "Parallel M3 and M4 shared-file boundaries"
    statement = "M2 limits BotMail changes to the needs_input report to single Inbox Item/card anchor association and decision wake hooks, leaving delivery leases, retries, report synthesis, lineage, opaque metadata and inReplyTo to M1/M4. M2 does not edit BotConversationPrompt; decision content travels only as new Bot Run input. M2 changes the bots contract only additively for Inbox cards, anchors, human decisions and decision wake types; existing Delegated Task, Task Report and Work Session semantics stay unchanged. Other shared run/conversation/sidebar entry points receive independent Inbox modules/components or minimal additive hooks, with no M3 wake-budget or M4 task-chain semantics changes."
    rationale = "M3 DD-1015 and M4 DD-1016 are implemented in parallel; disjoint ownership keeps merges additive and prevents one MMF from silently changing another's behavior."
    governs = [ref.component("server"), ref.component("web"), ref.component("desktop"), ref.component("contracts")]
}

ael.Decision("dd1014_scope_and_clients") {
    title = "DD-1014 deferred scope and client surfaces"
    statement = "Web and desktop share the Conversation Card, detail list and badge changes; mobile clients currently have no Bot/Inbox UI, so no mobile screen is added and shared logic/contracts remain reusable there. M1 leftovers listed in the thin MMF body stay outside M2 except the needs_input card and wake flow and related user documentation. No host CEO proper noun, ventureId or new depth/budget/concurrency limit is introduced."
    rationale = "The current mobile clients lack the affected Bot/Inbox feature surface; the M2 outcome belongs on the surface that ships Bot conversations today."
    governs = [ref.component("server"), ref.component("web"), ref.component("desktop"), ref.component("mobile"), ref.component("mobile_nitro"), ref.component("contracts")]
}
