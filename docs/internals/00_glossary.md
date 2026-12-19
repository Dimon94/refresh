# Glossary

Shared vocabulary across Refresh. Architecture and lifecycle constraints belong in the
[architecture](./01_architecture.md).

## Workspace and conversation

| Term           | Meaning                                                                                                                                                     |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Environment    | One running server and the machine, credentials, workspace access, and state it owns.                                                                       |
| Client         | A web, desktop, or mobile UI connected to an environment. The desktop app can also host a server.                                                           |
| Project        | An environment-local workspace record rooted at a directory.                                                                                                |
| Workspace root | The project's base filesystem directory on the environment.                                                                                                 |
| Worktree       | A separate Git checkout a thread can use instead of the project's main checkout.                                                                            |
| Thread         | The durable conversation and work history for a project. Survives provider process exits.                                                                   |
| Turn           | One user-to-agent cycle (a run). Provider work can end before checkpoint and diff work settles.                                                             |
| Activity Phase | Coarse execution phase of an active turn or Bot run (`thinking` while reasoning, `tool` while running a tool), representing current work state at a glance. |
| Refresh home   | The base data directory. Runtime state normally lives under its `userdata` directory.                                                                       |

## Orchestration

| Term                    | Meaning                                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------------------------- |
| Command                 | A request to change domain state. Accepting it means intent committed, not that side effects finished.    |
| Event                   | A persisted fact produced by a command.                                                                   |
| Orchestrator            | The service that serializes commands and decides their events from current state, without I/O.            |
| Projection / read model | A persisted view of current state, committed in the same transaction as the events that change it.        |
| Command receipt         | A durable record of a command's result, used to make retries idempotent.                                  |
| Outbox effect           | Side-effect intent committed with the events, such as starting a provider turn or capturing a checkpoint. |
| Effect worker           | The worker that runs outbox effects after commit and feeds their results back as commands.                |

## Providers and checkpoints

| Term              | Meaning                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------ |
| Provider          | The agent runtime Refresh controls, such as Codex or Claude Code.                                            |
| Driver            | The integration for a provider kind.                                                                         |
| Provider instance | One configured provider, with its own settings and lifecycle. Multiple instances can use the same driver.    |
| Adapter           | The boundary translating a provider's native protocol into Refresh operations and events.                    |
| Session           | The provider runtime attached to a thread. A session can be stopped and resumed without deleting the thread. |
| Runtime mode      | The thread's permission policy. See [permission modes](../user/permission-modes.md).                         |
| Interaction mode  | How the agent approaches the task, such as planning. Separate from permission policy.                        |
| Checkpoint        | A saved workspace state used for diffs and restore, stored as a hidden Git ref.                              |

## Bots

| Term      | Meaning                                                                                                                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Quiet Run | A background Bot run that finishes normally with zero actionable outputs (no pending approvals, errors, or unread findings) and returns to idle without surfacing a triage item or notification. |

## Plugins and navigation

| Term               | Meaning                                                                                                                                                   |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Extension Host     | An isolated runtime host that manages plugin lifecycles and capabilities so Refresh features evolve without modifying upstream core logic.                |
| Contribution Point | A declarative manifest hook through which a plugin registers into a host-owned UI surface while the host retains layout authority.                        |
| Opt-In Pinning     | Placement policy where plugins collapse into a secondary surface by default and occupy a prominent top slot only when explicitly declared and permitted.  |
| Utility Navigation | The secondary icon-level navigation strip in the sidebar footer for auxiliary tools and collapsed extensions, separated from primary conversation chrome. |

## Upstream sync

| Term                         | Meaning                                                                                                                                                         |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Long-lived Soft Fork         | A downstream fork that continuously tracks an active upstream mainline while shipping its own product features without upstreaming them.                        |
| Extension Seam               | A minimal, single-purpose hook point in an upstream file that delegates behavior to an isolated downstream module to minimize merge conflicts.                  |
| Patch Stack                  | The bounded, auditable set of direct modifications to upstream files that cannot yet be moved into plugins or overlays.                                         |
| Patch Justification          | The recorded reason a direct upstream patch exists together with the exit condition under which it can be retired.                                              |
| Base / Overlay               | Separation between read-only upstream defaults or assets (Base) and composable downstream overrides for branding, configuration, or wiring (Overlay).           |
| Stateful Namespace Isolation | Keeping downstream persisted state—migration tables, setting keys, and storage namespaces—separate from upstream sequences so syncs never collide on user data. |
| Silent Semantic Drift        | A post-sync regression where an upstream refactor merges and compiles cleanly without conflicts, yet alters or breaks downstream behavior at runtime.           |

## Home

| Term                   | Meaning                                                                                                                                                                     |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Composer-First Entry   | A home-screen launch pattern that places a ready-to-use task or prompt input at the primary focus so users can start work immediately without navigating projects first.    |
| Unified Triage Queue   | A single prioritized stream that consolidates all items requiring human judgment—blocking thread prompts, async Inbox decisions, and plugin requests—for inline resolution. |
| Actionable Empty State | A zero-item or first-run view that replaces passive "nothing here" copy with concrete starter actions, guided onboarding, or recent work to resume.                         |
