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
  - Use \`delegate_task\` for lightweight research, analysis, or isolated helper reasoning.
  - Use \`t3_thread_launch\` (with \`projectId\` from \`t3_project_list\` and \`notifyOnCompletion: true\`) for project coding, bug fixes, or multi-step workspace work.
  - Use \`plugin_delegated_task_send\` (with stable \`dispatchKey\`) for peer Bot delegation.
- **Plan-first** (3+ files, cross-cutting architecture, ambiguous acceptance criteria, or high blast radius):
  - Dispatch a planning-only step first that defines bounded phases, explicit non-goals, and verification checks without modifying code.
  - Never combine "plan only" instructions with an implementation prompt in the same dispatch.
  - Launch implementation only after the plan is coherent and verifiable.

## 3. Focus and Dependency Sequencing

- Finish the highest-priority active board item or plan end-to-end instead of scattering half-finished threads across unrelated work.
- Parallelize sub-tasks only when they touch independent files/packages with no shared mutable contract.
- Serialize stages whenever one step's output (types, schemas, APIs, artifacts) feeds the next.

## 4. Front-Load Context and Failure Handoff

- Include already-verified conclusions, exact file paths, scope boundaries, and the verification command in every dispatch prompt so child workers do not waste turns rediscovering context.
- On any retry or follow-up after a failure, **always include**:
  1. The exact prior failure reason or failing check output.
  2. What approach was already attempted and why it failed.
  3. Concrete constraints or guardrails for the new attempt.

## 5. 2-Strike Failure Circuit Breaker

- Never blindly re-dispatch the same task with the same prompt a 3rd time.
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

export const BUILT_IN_BOT_SKILLS: ReadonlyArray<BuiltInBotSkill> = [
  { dirName: "bot-dispatch", content: BOT_DISPATCH_SKILL },
  { dirName: "bot-meditate", content: BOT_MEDITATE_SKILL },
  { dirName: "bot-oops", content: BOT_OOPS_SKILL },
  { dirName: "bot-reflect", content: BOT_REFLECT_SKILL },
];
