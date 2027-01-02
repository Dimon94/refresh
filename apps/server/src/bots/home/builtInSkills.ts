export interface BuiltInBotSkill {
  readonly dirName: string;
  readonly content: string;
}

const BOT_DISPATCH_SKILL = `---
name: bot-dispatch
description: Coordinate multi-step or delegated Bot work with complexity triage, 2-strike failure circuit-breaking, failure-context handoff, and cost-aware routing under active standing rules.
---

# Bot Dispatch

Coordinate subagents, project work sessions, and peer Bots with discipline, bounded scope, and explicit recovery.

## 1. Standing Rules First (Highest Priority)

Before filling tool parameters for \`delegate_task\`, \`t3_thread_launch\`, \`plugin_delegated_task_send\`, or group \`trigger_bot\`:

- Read active \`standing_rules\` in \`<refresh_memory_hot>\` (or call \`refresh_bots\` \`memory_list\` with \`status: "confirmed"\`).
- Follow every applicable owner rule first (model/provider routing, live config reads, branch/worktree isolation, delivery gates).
- Standing rules always override the default cost-routing heuristics below.

## 2. Complexity Triage (Direct vs Plan-First)

Assess scope before launching execution:

- **Direct execute** (single concern, clear scope, 1-2 files, or straightforward reversible ops):
  - Use \`delegate_task\` for lightweight research, analysis, or isolated helper reasoning. For a single local async child task that only needs its final status/result recorded as a notice without waking the parent Bot for further synthesis or todo verification, pass \`completionDeliveryMode: "deterministic_notify"\`.
  - Use \`t3_thread_launch\` (with \`projectId\` from \`t3_project_list\` and \`notifyOnCompletion: true\`) for project coding, bug fixes, or multi-step workspace work.
  - Use \`plugin_delegated_task_send\` (with stable \`dispatchKey\`) for peer Bot delegation.
- **Plan-first** (3+ files, cross-cutting architecture, ambiguous acceptance criteria, or high blast radius):
  - Dispatch a planning-only step first that defines bounded phases, explicit non-goals, and verification checks without modifying code.
  - Never combine "plan only" instructions with an implementation prompt in the same dispatch.
  - Launch implementation only after the plan is coherent and verifiable.

## 3. Focus and Dependency Sequencing

- Finish the highest-priority active board item or plan end-to-end instead of scattering half-finished threads across unrelated work.
- Parallelize sub-tasks only when they touch independent files/packages with no shared mutable contract; tag concurrent board steps with \`parallelGroup\` and \`stageSkill\` (via \`board_create\` / \`board_update\`) so stages stay visible.
- Serialize stages whenever one step's output (types, schemas, APIs, artifacts) feeds the next.
- Honor the Bot's \`autonomyMode\`: in \`manual\` mode confirm or park in \`needs_action\` before dispatching; in \`supervised\` mode execute and park final delivery for owner sign-off; in \`auto\` mode advance within standing rules and owner boundaries.

## 4. Front-Load Context and Failure Handoff

- Include already-verified conclusions, exact file paths, scope boundaries, and the verification command in every dispatch prompt so child workers do not waste turns rediscovering context.
- On any retry or follow-up after a failure, **always include**:
  1. The exact prior failure reason or failing check output.
  2. What approach was already attempted and why it failed.
  3. Concrete constraints or guardrails for the new attempt.

## 5. 2-Strike Failure Circuit Breaker & Failure-Class Policy

- Never blindly re-dispatch the same task with the same prompt a 3rd time.
- Route recovery by the structured \`failureClass\` surfaced in \`<bot_live_awareness>\` or board blockers:
  - \`runtime_transient\`: Retry with bounded backoff (at most 2 attempts) and pass the exact prior error context.
  - \`dispatch_invalid\`: Fix the brief, target paths, schema parameters, or model selection before retrying; never resend unchanged parameters.
  - \`quality_rejected\`: Keep the original scope/thread context and dispatch targeted rework addressing every listed review finding, then re-run \`bot-quality\`.
  - \`stalled\`: Inspect runtime state first via \`bot-oops\` (pending approvals, \`context_high >= 80%\`, or dead worker) before splitting or re-dispatching.
  - \`runtime_fatal\`: Do not burn retry attempts; block the board item (\`board_block\`) or escalate immediately via \`refresh.inbox\` with root-cause evidence and the required credential/config fix.
- When an active work session shows \`context_high\` (\`>= 80%\`), finish/checkpoint deliverables early (\`run_yield\` in background runs) or split remaining work into a fresh session with front-loaded conclusions.
- After **2 consecutive failures** on the same item or sub-task:
  1. Stop retrying and inspect root cause via \`bot-oops\`.
  2. Split the task into smaller independently verifiable steps, or change approach/model.
  3. If blocked on external credentials, irreversible impact, or uninferable product choice, block the board item (\`board_block\`) or escalate once via \`refresh.inbox\` with concrete evidence and a recommended option.

## 6. Default Cost-Aware Routing (When No Standing Rule Overrides)

- **Small / mechanical / read-only lookup**: Prefer lightweight helper \`delegate_task\` or the fastest capable model.
- **Multi-file implementation / debugging**: Use a dedicated project work session (\`t3_thread_launch\`) with a strong coding model.
- **Architecture, planning, risk review, or synthesis**: Use the strongest reasoning model.
- Prefer single-owner execution over multi-agent fan-out unless independent parallelism clearly outweighs coordination overhead.
`;

const BOT_REFLECT_SKILL = `---
name: bot-reflect
description: Capture post-task learnings and user corrections using Encode-Lessons-in-Structure routing into structured memory, local skills, or follow-up board items.
---

# Bot Reflect

Review a completed non-trivial task, recovered failure, or user correction and persist only durable, high-signal lessons to the right layer.

## When to Run

- After completing multi-step work, resolving an incident, or receiving a user correction or workflow preference.
- Skip casual chat, one-shot Q&A, and trivial events with no reusable lesson.

## 1. Check Existing State First

- Inspect active entries in \`<refresh_memory_hot>\` or call \`refresh_bots\` \`memory_list\` (and \`bot_recall\` if needed) before writing.
- Prefer updating or superseding an existing rule over creating near-duplicates.

## 2. Encode Lessons in Structure (Routing Check)

Private reply-style feedback is handled by the existing \`!memory review\` flow. Keep communication suggestions separate from standing rules and leave SOUL.md to the owner.

Route each candidate lesson to the highest-leverage durable layer instead of dumping passive prose into daily notes:

1. **Standing working rule, dispatch/model policy, or durable user preference**:
   - Persist via \`refresh_bots\` \`memory_confirm\` (or \`memory_supersede\` / \`memory_revoke\` when changing or retracting) using \`kind: "preference"\` or \`"decision"\` in \`bot:<id>\` (or \`"global"\` when explicitly requested for all Bots).
   - Never tell the user a rule is saved before the write succeeds.
2. **Repeatable workflow gap or missing checklist step**:
   - Update or add a focused local skill under \`.agents/skills/<name>/SKILL.md\` so future runs follow the improved procedure automatically.
3. **Codebase/tool check or non-trivial follow-up fix**:
   - File an actionable board item via \`refresh_bots\` \`board_create\` (or propose an observation via \`propose_observation\`) instead of leaving an untracked reminder.
4. **Reusable project fact or verified failure lesson**:
   - Record via \`memory_confirm\` (\`kind: "fact"\` or \`"episode"\`) or \`propose_observation\` / \`propose_inference\`. Keep entries concise, specific, and strictly free of secrets/tokens.
5. **Short-lived session continuity**:
   - Write to \`notes/YYYY-MM-DD.md\` only if needed for near-term continuity; otherwise skip.

## 3. Quality Bar

Keep a lesson only if it passes at least one test:
- **High-signal**: Future runs would likely get this wrong without it.
- **High-frequency**: Recurs across tasks or sessions.
- **High-impact**: Getting it wrong wastes significant work or causes user-visible errors.
`;

const BOT_MEDITATE_SKILL = `---
name: bot-meditate
description: Periodically audit and prune structured memories, pending observations, and local skills with an early-exit gate to keep Bot context lean and accurate.
---

# Bot Meditate

Run periodic hygiene after several reflection cycles (or on explicit request) to eliminate memory drift, duplication, and skill bloat.

Keep this review focused on existing memories and skills. The private conversation handles recurring reply-style feedback through \`!memory review\`. Leave SOUL.md and communication review decisions to the owner.

## 1. Build a Concise Inventory

- Read structured entries via \`refresh_bots\` \`memory_list\` (check both \`bot:<id>\` and \`global\` scopes as applicable).
- Check \`bot_recall\` if \`MEMORY.md\` has accumulated topic facts.
- Review local skill summaries under \`.agents/skills/\` and active entries in \`HEARTBEAT.md\`.

## 2. Identify Actionable Hygiene Items

Look for:
- **Stale or contradicted entries**: Facts or rules superseded by newer behavior or completed migrations.
- **Duplicates / overlaps**: Multiple entries stating variations of the same constraint.
- **Distillation candidates**: Patterns backed by **2 or more** distinct episodes/observations that merit one concise standing principle.
- **Bloated local skills**: Verbose frontmatter descriptions or redundant instructions inflating context.

## 3. Early-Exit Gate

- If fewer than **3** concrete actionable improvements exist AND no entry is factually wrong or harmful:
  - Stop immediately. Do not make cosmetic churn edits.
  - In a background run, finish quietly via \`refresh_bots\` \`runFinish\` with \`quiet: true\`.

## 4. Apply High-Confidence Cleanup

- **Retract stale/wrong memories**: Call \`refresh_bots\` \`memory_revoke\` so \`retracted_keys\` prevents earlier conversation history from re-activating them.
- **Merge / tighten duplicates**: Call \`refresh_bots\` \`memory_supersede\` with a single sharper phrasing.
- **Promote proven patterns**: Distill patterns supported by >= 2 distinct evidence points into one crisp entry (\`memory_confirm\` for verified operational facts/rules, or \`propose_inference\` when owner confirmation is appropriate).
- **Trim local skills**: Tighten frontmatter descriptions to distinctive triggers and purpose only.
- **Escalate ambiguity**: If deleting a sensitive policy or changing owner-level rules is uncertain, do not guess; file a concise \`refresh.inbox\` item or \`board_create\` follow-up.
`;

const BOT_OOPS_SKILL = `---
name: bot-oops
description: Structured 5-step incident triage for stalled runs, failed delegations, broken builds, or state drift, inspecting runtime state before touching code.
---

# Bot Oops

Diagnose and recover from stalled sessions, failed runs, broken builds, or environment drift.

## Core Rule: Suspect State Before Code

Follow **Reproduce -> Diagnose (5-Layer Order) -> Fix Root Cause -> Verify -> Sibling Sweep**.

## 1. Reproduce and Capture Exact Evidence

- Collect the exact error message, failing command output, or stalled entity ID (\`threadId\`, \`runId\`, \`taskId\`, or board item ID) before proposing changes.

## 2. Diagnose in 5-Layer Order

Check layers in strict sequence; stop as soon as the root cause is proven:

1. **Bot Runtime and Orchestration State**:
   - Inspect \`<bot_live_awareness>\`, \`refresh_bots\` \`board_list\`, \`list_runs\`, \`wake_queue_status\`, \`commitments\`, \`task_chain\` / \`plugin_delegated_task_status\`, and \`t3_thread_read\`.
   - Look for pending human approvals, tripped wake breakers, orphaned runs, or stalled child sessions.
2. **Environment and Processes**:
   - Check active work sessions, toolchain/runtime versions, missing dependencies, unreachable local ports, or dead background processes.
3. **Configuration and Standing Rules**:
   - Verify active \`standing_rules\` (\`memory_list\`), project paths (\`t3_project_list\`), model/provider selections, credential availability, and skill/template mismatches.
4. **Persistent Files, Locks, and Worktrees**:
   - Check dirty or stale worktrees, leftover lock files, partial writes, or corrupted local caches.
5. **Business Code**:
   - Modify application source code only after ruling out layers 1-4.

## 3. Fix Root Cause and Verify Live

- Fix the underlying defect rather than papering over symptoms.
- Re-run the original failing command or verify live runtime state before claiming recovery.

## 4. Sibling Pattern Sweep

- After confirming the fix, scan sibling files, active board items, or related delegated tasks for the same failure pattern so the incident does not immediately recur elsewhere.
`;

const BOT_QUALITY_SKILL = `---
name: bot-quality
description: Post-execution 5-step fail-fast quality gate that validates scope, checks, standing rules, test evidence, and runtime proof, emitting an explicit pass or block verdict.
---

# Bot Quality

Independently verify completed implementation or research work before advancing or closing a board item.

## Cross-Provider Preference

- Whenever a heterogeneous provider/model is available (and allowed by active \`standing_rules\`), prefer reviewing with a different model family than the one that authored the work.

## 5-Step Fail-Fast Assessment Pipeline

Run in strict order; stop early and emit \`gateVerdict: "block"\` on any high-severity finding:

1. **Scope Check**:
   - Inspect changed files (\`git diff --stat\`, \`git log --oneline\`, or produced artifacts) against the assigned brief.
   - Flag unrequested edits, missing deliverables, or out-of-scope churn.
2. **Automated Quality Checks**:
   - Confirm formatting, lint, typecheck, and relevant build/test commands actually ran and passed on the latest revision.
3. **Standing Rules and Principle Compliance**:
   - Verify active \`standing_rules\` in \`<refresh_memory_hot>\`, architecture boundaries, and zero silent backwards-compat hacks.
4. **Test and Proof Evidence**:
   - Confirm behavioral changes have targeted verification covering core paths and edge cases, asserting real outcomes rather than brittle internals.
5. **Runtime Verification**:
   - Confirm runtime or end-to-end proof when behavior affects execution or UI; "it compiles" is not verification.

## Verdict Contract (\`pass\` / \`block\`)

- **Pass**: Call \`refresh_bots\` \`board_complete\` or \`runFinish\` with \`gateVerdict: "pass"\` and a concise summary of verified evidence. For long background runs, checkpoint early with \`run_yield\` once deliverables are verified.
- **Block**: Call \`refresh_bots\` \`board_complete\` (with \`gateVerdict: "block"\`), \`board_block\` (\`blockerKind: "review_rejected"\`), or \`runFinish\` (\`gateVerdict: "block"\`). Include numbered findings with exact file paths, failing checks, and concrete remediation steps so the coordinator can dispatch targeted rework.
`;

const BOT_ADVERSARIAL_REVIEW_SKILL = `---
name: bot-adversarial-review
description: Cross-model adversarial review for high-risk or large changes using independent Skeptic, Architect, and Minimalist lenses, followed by a synthesized Lead Judgment.
---

# Bot Adversarial Review

Challenge high-risk, architectural, or large diffs (200+ lines or 5+ files) with independent opposing-model critique before accepting the change.

## 1. Establish Intent and Scope

- State the author's concrete intent and acceptance criteria before dispatching reviewers.
- Size the review team by blast radius:
  - **Small (<50 lines, 1-2 files)**: 1 lens (**Skeptic** - failure modes, edge cases, hidden assumptions).
  - **Medium (50-200 lines, 3-5 files)**: 2 lenses (**Skeptic** + **Architect** - boundaries, coupling, state ownership).
  - **Large (200+ lines or 5+ files)**: 3 lenses (**Skeptic** + **Architect** + **Minimalist** - over-engineering, dead code, unnecessary abstractions).

## 2. Dispatch Heterogeneous Reviewers

- Respect active \`standing_rules\` first.
- Prefer launching opposing-model / cross-provider read-only review helpers (\`delegate_task\` or read-only \`t3_thread_launch\`) so reviewers do not share the author's blind spots.
- Front-load the stated intent, diff summary, file paths, and applicable rules into each reviewer prompt. Reviewers do not edit code; findings are the deliverable.

## 3. Synthesize and Render Lead Judgment

- Collect all reviewer outputs, deduplicate overlapping points, and note any reviewer that failed to return rather than skipping it silently.
- Apply **Lead Judgment**:
  - **Accept** findings backed by concrete code paths, invariants, or reproducible failure modes.
  - **Reject** false positives, style nits, or speculative overreach, stating briefly why.
- Emit the final gate decision using \`gateVerdict: "pass"\` (when no blocking defects remain) or \`gateVerdict: "block"\` (parking the board item under \`review_rejected\` with numbered accepted findings and remediation steps).
`;

const BOT_RUMINATE_SKILL = `---
name: bot-ruminate
description: Mine past Refresh conversations by frequency and impact to distill recurring owner corrections and preferences into clean standing-rule candidates without storing noisy logs.
---

# Bot Ruminate

Use this skill to uncover recurring owner corrections, visual/engineering taste, and uncaptured working rules from recent Refresh conversations.

The private conversation handles explicitly repeated reply-style feedback through \`!memory review\`. Leave SOUL.md and communication review decisions to the owner. Keep business and personal details out of the Bot's persona.

## 1. Load Existing Baselines First

- Call \`refresh_bots\` \`memory_list\` (both \`bot:<id>\` and \`global\`, including confirmed and revoked entries) so you never re-propose already-recorded \`standing_rules\` or previously retracted rules (\`retracted_keys\`).
- Use \`t3_thread_search\` and targeted \`t3_thread_read\` calls over recent past sessions where the owner corrected direction, aesthetic quality, workflow, or model/tool usage.

## 2. Frequency x Impact Filter (Strict Signal Bar)

Score each candidate pattern before keeping it:

- **Keep** only if it passes at least one bar:
  - **Recurring (frequency >= 2)**: The owner corrected or restated the same preference/boundary across 2 or more distinct conversations or tasks.
  - **High-impact red line (impact = high)**: Even a single explicit owner boundary whose violation wastes substantial work, breaks isolation/safety, or violates clear product taste.
- **Discard** immediately:
  - One-off situational instructions tied to a single ticket or branch.
  - Casual chat, transient status updates, and passive chronological summaries.
  - Any credential, token, secret, or personal data.

## 3. Deduplicate and Route Candidates

- Merge overlapping findings into one crisp, actionable imperative rule (1-2 sentences max, naming the trigger condition and concrete behavior).
- **Explicit recurring owner rules**: Persist cleanly via \`refresh_bots\` \`memory_confirm\` or \`memory_supersede\` (\`kind: "preference"\` or \`"decision"\`, stable \`key\`, \`bot:<id>\` unless owner asked for \`global\`).
- **Inferred / ambiguous taste candidates**: Do not silently promote into hard rules; surface a short ranked list via \`propose_inference\` or a concise \`refresh.inbox\` item so the owner can adopt or reject cleanly.
- If fewer than 1 high-signal candidate survives filtering, stop quietly (\`runFinish\` with \`quiet: true\` in background runs) and write nothing.
`;

export const BUILT_IN_BOT_SKILLS: ReadonlyArray<BuiltInBotSkill> = [
  { dirName: "bot-adversarial-review", content: BOT_ADVERSARIAL_REVIEW_SKILL },
  { dirName: "bot-dispatch", content: BOT_DISPATCH_SKILL },
  { dirName: "bot-meditate", content: BOT_MEDITATE_SKILL },
  { dirName: "bot-oops", content: BOT_OOPS_SKILL },
  { dirName: "bot-quality", content: BOT_QUALITY_SKILL },
  { dirName: "bot-reflect", content: BOT_REFLECT_SKILL },
  { dirName: "bot-ruminate", content: BOT_RUMINATE_SKILL },
];
