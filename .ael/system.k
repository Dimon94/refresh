import ael
import ael.impl
import ael.ref

# ==============================================================================
# Core Architectural Decisions
# ==============================================================================

ael.Decision("server_owned_execution") {
    title = "Server-Owned Execution"
    statement = "Execution, provider processes, terminals, Git, checkpoints, durable state, and project files stay on the owning server; web, desktop, and mobile clients control it over authenticated RPC."
    rationale = "Keeping all execution and state on the owning environment ensures local, remote, Tailscale, and T3 Connect relay sessions behave identically and prevents remote clients from substituting local machine state or credentials."
    governs = [
        ref.component("server"),
        ref.component("client_runtime"),
        ref.component("contracts"),
        ref.component("web"),
        ref.component("desktop"),
        ref.component("mobile"),
        ref.component("mobile_nitro"),
    ]
    rejected_alternatives = {
        client_side_execution = "Letting clients access filesystems or provider credentials directly breaks remote/relay parity and leaks environment boundaries."
    }
}

ael.Decision("pure_wire_contracts") {
    title = "Pure Wire Contracts"
    statement = "packages/contracts defines Effect/Schema wire contracts and small derived helpers only, with no heavy runtime logic or app/adapter dependencies."
    rationale = "Independently versioned clients (web, desktop, mobile), servers, and edge services all import contracts; keeping it a pure leaf prevents runtime coupling and bundle bloat."
    governs = [
        ref.component("contracts"),
        ref.component("shared"),
    ]
    rejected_alternatives = {
        runtime_logic_in_contracts = "Pulling Node, Electron, or React runtime code into contracts breaks isomorphic imports across server, browser, mobile, and edge relay."
    }
}

ael.Decision("shared_client_runtime") {
    title = "Shared Client Runtime"
    statement = "WebSocket connection management, reconnects, and multi-environment domain state live in packages/client-runtime; client apps supply platform services and UI."
    rationale = "Centralizing connection and domain state prevents reconnect, sync, and multi-environment behavior from diverging across web, desktop, mobile, and mobile-nitro."
    governs = [
        ref.component("client_runtime"),
        ref.component("web"),
        ref.component("mobile"),
        ref.component("mobile_nitro"),
    ]
    rejected_alternatives = {
        per_client_sync_logic = "Maintaining separate WebSocket and state-sync loops in web and mobile causes subtle state drift and duplicated fixes."
    }
}

ael.Decision("event_sourced_orchestration") {
    title = "Pure Orchestration with Transactional Outbox"
    statement = "Orchestrator serializes commands and decides events without doing I/O; EventSink commits events, projections, command receipts, and outbox effects in one SQLite transaction; EffectWorker runs side effects after commit."
    rationale = "Separating pure event decisions from post-commit side effects keeps command handling deterministic, guarantees atomic state transitions, and makes crash recovery explicit."
    governs = [
        ref.component("server"),
    ]
    rejected_alternatives = {
        io_inside_command_decision = "Performing external I/O inside command decisions or DB transactions breaks atomicity, stalls the command loop, and makes crash recovery non-deterministic."
    }
}

ael.Decision("provider_adapter_isolation") {
    title = "Provider Adapter Isolation"
    statement = "Provider-specific CLI protocols and quirks stay behind provider-core and provider-* adapters; orchestration and clients read capabilities rather than provider names."
    rationale = "Isolating provider complexity at the adapter boundary keeps orchestration pure and prevents provider-specific branching from leaking into web and mobile clients."
    governs = [
        ref.component("provider_core"),
        ref.component("provider_adapters"),
        ref.component("provider_protocols"),
        ref.component("server"),
        ref.component("client_runtime"),
        ref.component("provider_client_descriptors"),
    ]
    rejected_alternatives = {
        provider_branching_in_clients = "Hardcoding provider-specific behavior in clients or core orchestration duplicates protocol quirks across surfaces."
    }
}

# ==============================================================================
# Core Invariants
# ==============================================================================

ael.Invariant("no_io_in_orchestrator_decision") {
    title = "No External I/O in Orchestrator Decisions"
    statement = "Orchestrator command decisions and EventSink SQLite transactions never perform external I/O; side effects execute only after commit in EffectWorker."
    category = "consistency"
    scope = [ref.component("server")]
}

impl.Bind(ref.invariant("no_io_in_orchestrator_decision")) {
    verified_by = [
        impl.file("apps/server/src/orchestration-v2/ProjectionStore.test.ts", "Verifies transactional projection and outbox persistence"),
        impl.file("apps/server/src/orchestration-v2/RunCompletionReads.test.ts", "Verifies turn completion and post-commit checkpoint sequencing"),
    ]
}

ael.Invariant("desktop_native_isolation") {
    title = "Desktop Main-Process Native Isolation"
    statement = "Native modules never load on the Electron main process startup path; crash-prone native capabilities run in isolated child processes or workers with deadlines."
    category = "safety"
    scope = [ref.component("desktop")]
}

impl.Bind(ref.invariant("desktop_native_isolation")) {
    verified_by = [
        impl.file("apps/desktop/src/app/DesktopEarlyElectronStartup.test.ts", "Verifies Electron early startup stays free of native module loads"),
        impl.file("apps/desktop/src/app/DesktopExitChildren.test.ts", "Verifies isolated child process cleanup on desktop exit"),
    ]
}

# ==============================================================================
# Core Shared Packages
# ==============================================================================

ael.Component("contracts") {
    title = "Wire Contracts"
    statement = "Defines Effect/Schema wire contracts, RPC schemas, and derived domain helpers shared between independently versioned clients and servers."
    runtime = "isomorphic_ts_package"
    forbids = [
        ael.Forbid(ref.component("server")) {
            per = [ref.decision("pure_wire_contracts")]
            reason = "Wire contracts must remain a pure isomorphic leaf with no server runtime imports."
        },
        ael.Forbid(ref.component("client_runtime")) {
            per = [ref.decision("pure_wire_contracts")]
            reason = "Wire contracts must not depend on client runtime state."
        },
        ael.Forbid(ref.component("web")) {
            per = [ref.decision("pure_wire_contracts")]
            reason = "Wire contracts must not depend on UI applications."
        },
        ael.Forbid(ref.component("desktop")) {
            per = [ref.decision("pure_wire_contracts")]
            reason = "Wire contracts must not depend on Electron desktop code."
        },
        ael.Forbid(ref.component("mobile")) {
            per = [ref.decision("pure_wire_contracts")]
            reason = "Wire contracts must not depend on React Native mobile code."
        },
        ael.Forbid(ref.component("mobile_nitro")) {
            per = [ref.decision("pure_wire_contracts")]
            reason = "Wire contracts must not depend on Nitro mobile code."
        },
        ael.Forbid(ref.component("provider_adapters")) {
            per = [ref.decision("pure_wire_contracts")]
            reason = "Wire contracts must not depend on concrete provider adapters."
        },
    ]
}

impl.Bind(ref.component("contracts")) {
    owns = [impl.glob("packages/contracts/**", "Typed wire contracts and RPC schemas")]
}

ael.Component("shared") {
    title = "Shared Utilities"
    statement = "Provides pure shared runtime utilities via subpath exports with no barrel file."
    runtime = "isomorphic_ts_package"
    forbids = [
        ael.Forbid(ref.component("server")) {
            per = [ref.decision("pure_wire_contracts")]
            reason = "Shared utilities must stay decoupled from server runtime internals."
        },
        ael.Forbid(ref.component("client_runtime")) {
            per = [ref.decision("pure_wire_contracts")]
            reason = "Shared utilities must not depend on client-runtime."
        },
        ael.Forbid(ref.component("web")) {
            per = [ref.decision("pure_wire_contracts")]
            reason = "Shared utilities must not depend on web UI."
        },
        ael.Forbid(ref.component("desktop")) {
            per = [ref.decision("pure_wire_contracts")]
            reason = "Shared utilities must not depend on desktop shell."
        },
        ael.Forbid(ref.component("mobile")) {
            per = [ref.decision("pure_wire_contracts")]
            reason = "Shared utilities must not depend on mobile UI."
        },
        ael.Forbid(ref.component("mobile_nitro")) {
            per = [ref.decision("pure_wire_contracts")]
            reason = "Shared utilities must not depend on mobile-nitro UI."
        },
    ]
}

impl.Bind(ref.component("shared")) {
    owns = [impl.glob("packages/shared/**", "Shared runtime utilities")]
}

ael.Component("client_runtime") {
    title = "Client Runtime"
    statement = "Owns shared WebSocket connection management, multi-environment routing, and domain state across web, desktop, and mobile clients."
    runtime = "isomorphic_ts_package"
    forbids = [
        ael.Forbid(ref.component("server")) {
            per = [ref.decision("server_owned_execution")]
            reason = "Client runtime communicates with server only over RPC contracts, never via direct server imports."
        },
        ael.Forbid(ref.component("web")) {
            per = [ref.decision("shared_client_runtime")]
            reason = "Client runtime is shared across all clients and must not import web UI."
        },
        ael.Forbid(ref.component("desktop")) {
            per = [ref.decision("shared_client_runtime")]
            reason = "Client runtime is shared across all clients and must not import desktop shell code."
        },
        ael.Forbid(ref.component("mobile")) {
            per = [ref.decision("shared_client_runtime")]
            reason = "Client runtime is shared across all clients and must not import mobile UI."
        },
        ael.Forbid(ref.component("mobile_nitro")) {
            per = [ref.decision("shared_client_runtime")]
            reason = "Client runtime is shared across all clients and must not import mobile-nitro UI."
        },
        ael.Forbid(ref.component("provider_adapters")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Clients read provider capabilities over contracts rather than importing provider adapters."
        },
    ]
}

impl.Bind(ref.component("client_runtime")) {
    owns = [impl.glob("packages/client-runtime/**", "Shared client connection and domain state")]
}

# ==============================================================================
# Applications
# ==============================================================================

ael.Component("server") {
    title = "T3 Code Server"
    statement = "Runs the Node WebSocket server, event-sourced orchestration (Orchestrator -> EventSink -> EffectWorker), provider processes, terminals, Git checkpoints, and durable SQLite state."
    runtime = "node_service"
    uses = [
        ael.Use(ref.component("scripts")) {
            purpose = "Shares CLI dev and build helper utilities for apps/server/scripts."
        },
    ]
    forbids = [
        ael.Forbid(ref.component("web")) {
            per = [ref.decision("server_owned_execution")]
            reason = "Server must never import browser web UI code."
        },
        ael.Forbid(ref.component("desktop")) {
            per = [ref.decision("server_owned_execution")]
            reason = "Server must run standalone without depending on the Electron shell."
        },
        ael.Forbid(ref.component("mobile")) {
            per = [ref.decision("server_owned_execution")]
            reason = "Server must never import React Native mobile UI code."
        },
        ael.Forbid(ref.component("mobile_nitro")) {
            per = [ref.decision("server_owned_execution")]
            reason = "Server must never import Nitro mobile UI code."
        },
        ael.Forbid(ref.component("marketing")) {
            per = [ref.decision("server_owned_execution")]
            reason = "Server must never import marketing site code."
        },
        ael.Forbid(ref.component("evals")) {
            per = [ref.decision("server_owned_execution")]
            reason = "Production server code must not depend on model eval harnesses."
        },
    ]
    preserves = [
        ref.invariant("no_io_in_orchestrator_decision"),
        ref.invariant("bot_topic_delivery"),
        ref.invariant("schedule_wake_cost"),
        ref.invariant("bot_room_voice"),
        ref.invariant("bot_memory_isolation"),
        ref.invariant("bot_memory_reversal"),
        ref.invariant("bot_commitment_admission"),
        ref.invariant("bot_commitment_follow_through"),
        ref.invariant("bot_commitment_legacy_cadence"),
        ref.invariant("bot_followup_evidence_integrity"),
        ref.invariant("bot_activity_evidence_authority"),
        ref.invariant("bot_mail_follow_up_cadence"),
        ref.invariant("dd956_follow_up_completion_evidence"),
        ref.invariant("external_mcp_list_changed_invalidates"),
        ref.invariant("external_mcp_token_generation_cache"),
        ref.invariant("external_mcp_fetch_bounds"),
        ref.invariant("bot_mail_delivery_terminal_state"),
        ref.invariant("legacy_coordinator_revocation"),
        ref.invariant("task_report_returns_to_requester"),
        ref.invariant("delegated_task_lineage"),
        ref.invariant("delegated_task_migration_lossless"),
        ref.invariant("delegated_task_breaker_stop"),
        ref.invariant("inbox_card_single_anchor"),
        ref.invariant("inbox_human_only_first_decision"),
        ref.invariant("inbox_decision_wakes_executor"),
    ]
}

impl.Bind(ref.component("server")) {
    owns = [impl.glob("apps/server/**", "Node WebSocket server and orchestration engine")]
}

ael.Component("web") {
    title = "Web Client"
    statement = "Provides the React/Vite web UI for local, remote, and relay-connected T3 Code environments."
    runtime = "browser_spa"
    forbids = [
        ael.Forbid(ref.component("server")) {
            per = [ref.decision("server_owned_execution")]
            reason = "Web client communicates with the server only over authenticated RPC contracts."
        },
        ael.Forbid(ref.component("desktop")) {
            per = [ref.decision("server_owned_execution")]
            reason = "Web client must run both standalone and inside Electron without importing Electron main internals."
        },
        ael.Forbid(ref.component("mobile")) {
            per = [ref.decision("shared_client_runtime")]
            reason = "Web and mobile share logic via client-runtime, not cross-app imports."
        },
        ael.Forbid(ref.component("mobile_nitro")) {
            per = [ref.decision("shared_client_runtime")]
            reason = "Web and mobile-nitro share logic via client-runtime, not cross-app imports."
        },
        ael.Forbid(ref.component("provider_adapters")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Web client reads provider capabilities over RPC rather than importing Node provider adapters."
        },
    ]
    preserves = [
        ref.invariant("inbox_card_single_anchor"),
        ref.invariant("inbox_human_only_first_decision"),
        ref.invariant("inbox_detail_list_and_badge"),
    ]
}

impl.Bind(ref.component("web")) {
    owns = [
        impl.glob("apps/web/**", "React/Vite web application"),
        impl.glob("packages/terminal-ghostty/**", "Ghostty terminal renderer for the web client"),
    ]
}

ael.Component("desktop") {
    title = "Desktop Shell"
    statement = "Packages the Electron desktop shell that wraps the web renderer and manages the bundled local server and isolated native helpers."
    runtime = "electron_app"
    uses = [
        ael.Use(ref.component("server")) {
            purpose = "Bundles and locates local server state paths and pre-ready platform helpers."
        },
        ael.Use(ref.component("scripts")) {
            purpose = "Shares Node compile-cache helpers during desktop startup."
        },
    ]
    forbids = [
        ael.Forbid(ref.component("mobile")) {
            per = [ref.decision("shared_client_runtime")]
            reason = "Desktop shell must not import React Native mobile app code."
        },
        ael.Forbid(ref.component("mobile_nitro")) {
            per = [ref.decision("shared_client_runtime")]
            reason = "Desktop shell must not import Nitro mobile app code."
        },
    ]
    preserves = [ref.invariant("desktop_native_isolation")]
}

impl.Bind(ref.component("desktop")) {
    owns = [impl.glob("apps/desktop/**", "Electron main, preload, and desktop shell")]
}

ael.Component("mobile") {
    title = "Mobile Client (React Native)"
    statement = "Provides the React Native iOS and Android client for connecting to and controlling T3 Code servers remotely."
    runtime = "react_native_app"
    uses = [
        ael.Use(ref.component("scripts")) {
            purpose = "Uses shared build helpers in Expo app.config.ts."
        },
    ]
    forbids = [
        ael.Forbid(ref.component("server")) {
            per = [ref.decision("server_owned_execution")]
            reason = "Mobile client controls remote servers only over authenticated RPC."
        },
        ael.Forbid(ref.component("web")) {
            per = [ref.decision("shared_client_runtime")]
            reason = "Mobile shares domain logic through client-runtime, never by importing web UI."
        },
        ael.Forbid(ref.component("desktop")) {
            per = [ref.decision("shared_client_runtime")]
            reason = "Mobile client must not import Electron desktop code."
        },
        ael.Forbid(ref.component("mobile_nitro")) {
            per = [ref.decision("shared_client_runtime")]
            reason = "React Native and Nitro mobile clients stay independent and share logic through client-runtime."
        },
        ael.Forbid(ref.component("provider_adapters")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Mobile client reads provider capabilities over RPC rather than importing server-side provider adapters."
        },
    ]
}

impl.Bind(ref.component("mobile")) {
    owns = [impl.glob("apps/mobile/**", "React Native mobile app and native modules")]
}

ael.Component("mobile_nitro") {
    title = "Mobile Client (Nitro UI)"
    statement = "Provides the Nitro UI mobile client for iOS and Android."
    runtime = "react_native_nitro_app"
    uses = [
        ael.Use(ref.component("mobile")) {
            purpose = "Reads shared mobile i18n translation catalogs and static context-chip icon assets."
        },
    ]
    forbids = [
        ael.Forbid(ref.component("server")) {
            per = [ref.decision("server_owned_execution")]
            reason = "Mobile Nitro client controls remote servers only over authenticated RPC."
        },
        ael.Forbid(ref.component("web")) {
            per = [ref.decision("shared_client_runtime")]
            reason = "Mobile Nitro shares domain logic through client-runtime, never by importing web UI."
        },
        ael.Forbid(ref.component("desktop")) {
            per = [ref.decision("shared_client_runtime")]
            reason = "Mobile Nitro client must not import Electron desktop code."
        },
        ael.Forbid(ref.component("provider_adapters")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Mobile Nitro client reads provider capabilities over RPC rather than importing provider adapters."
        },
    ]
}

impl.Bind(ref.component("mobile_nitro")) {
    owns = [impl.glob("apps/mobile-nitro/**", "Nitro UI mobile application")]
}

ael.Component("marketing") {
    title = "Marketing Site"
    statement = "Serves the public marketing website and download landing pages."
    runtime = "web_site"
    forbids = [
        ael.Forbid(ref.component("server")) {
            per = [ref.decision("server_owned_execution")]
            reason = "Marketing site is a public web app and must not import server runtime internals."
        },
    ]
}

impl.Bind(ref.component("marketing")) {
    owns = [impl.glob("apps/marketing/**", "Marketing website")]
}

# ==============================================================================
# Domain Adapter Packages
# ==============================================================================

ael.Component("provider_core") {
    title = "Provider Core"
    statement = "Defines the shared provider adapter abstractions, capability descriptors, and common runtime helpers."
    runtime = "node_ts_package"
    forbids = [
        ael.Forbid(ref.component("server")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Provider core abstractions must not depend on server orchestration."
        },
        ael.Forbid(ref.component("web")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Provider core must not depend on client UI."
        },
        ael.Forbid(ref.component("mobile")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Provider core must not depend on mobile UI."
        },
        ael.Forbid(ref.component("mobile_nitro")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Provider core must not depend on mobile-nitro UI."
        },
    ]
}

impl.Bind(ref.component("provider_core")) {
    owns = [impl.glob("packages/provider-core/**", "Shared provider adapter contracts and helpers")]
}

ael.Component("provider_protocols") {
    title = "Provider Protocols"
    statement = "Implements Effect-based client bindings for external agent protocols (ACP and Codex App Server)."
    runtime = "node_ts_package"
    forbids = [
        ael.Forbid(ref.component("web")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Protocol bindings are server-side and must not depend on web UI."
        },
        ael.Forbid(ref.component("mobile")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Protocol bindings are server-side and must not depend on mobile UI."
        },
    ]
}

impl.Bind(ref.component("provider_protocols")) {
    owns = [
        impl.glob("packages/effect-acp/**", "ACP protocol bindings"),
        impl.glob("packages/effect-codex-app-server/**", "Codex App Server protocol bindings"),
    ]
}

ael.Component("provider_client_descriptors") {
    title = "Provider Client Descriptors"
    statement = "Exposes each provider package's client-safe capability descriptor (label, icon, settings schema, environment fields) through its `client` and `settings` entrypoints, importable by clients without loading adapter runtimes."
    runtime = "isomorphic_ts_package"
    forbids = [
        ael.Forbid(ref.component("provider_adapters")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Client-safe descriptors must not pull in server-side adapter runtimes."
        },
        ael.Forbid(ref.component("server")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Client-safe descriptors must not depend on server orchestration."
        },
        ael.Forbid(ref.component("client_runtime")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Descriptors are consumed by client-runtime and must not depend on it."
        },
        ael.Forbid(ref.component("web")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Descriptors must not depend on web UI."
        },
        ael.Forbid(ref.component("desktop")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Descriptors must not depend on desktop shell code."
        },
        ael.Forbid(ref.component("mobile")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Descriptors must not depend on mobile UI."
        },
        ael.Forbid(ref.component("mobile_nitro")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Descriptors must not depend on mobile-nitro UI."
        },
    ]
}

impl.Bind(ref.component("provider_client_descriptors")) {
    owns = [
        impl.glob("packages/provider-acp-registry/src/client.ts", "acp-registry client-safe client descriptor"),
        impl.glob("packages/provider-acp-registry/src/settings.ts", "acp-registry client-safe settings descriptor"),
        impl.glob("packages/provider-cursor/src/client.ts", "cursor client-safe client descriptor"),
        impl.glob("packages/provider-cursor/src/settings.ts", "cursor client-safe settings descriptor"),
        impl.glob("packages/provider-fx/src/client.ts", "fx client-safe client descriptor"),
        impl.glob("packages/provider-fx/src/settings.ts", "fx client-safe settings descriptor"),
        impl.glob("packages/provider-kiro/src/client.ts", "kiro client-safe client descriptor"),
        impl.glob("packages/provider-kiro/src/settings.ts", "kiro client-safe settings descriptor"),
        impl.glob("packages/provider-muse/src/client.ts", "muse client-safe client descriptor"),
        impl.glob("packages/provider-muse/src/settings.ts", "muse client-safe settings descriptor"),
        impl.glob("packages/provider-opencode/src/client.ts", "opencode client-safe client descriptor"),
        impl.glob("packages/provider-opencode/src/settings.ts", "opencode client-safe settings descriptor"),
        impl.glob("packages/provider-pi/src/client.ts", "pi client-safe client descriptor"),
        impl.glob("packages/provider-pi/src/settings.ts", "pi client-safe settings descriptor"),
    ]
}

ael.Component("provider_adapters") {
    title = "Provider Adapters"
    statement = "Wraps individual coding-agent CLIs and protocols (ACP, Cursor, fx, Kiro, Muse, OpenCode, Pi, testing) behind provider-core interfaces."
    runtime = "node_ts_package"
    forbids = [
        ael.Forbid(ref.component("web")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Provider adapters are server-side only and must not import web UI."
        },
        ael.Forbid(ref.component("desktop")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Provider adapters must not depend on Electron desktop code."
        },
        ael.Forbid(ref.component("mobile")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Provider adapters must not depend on mobile UI."
        },
        ael.Forbid(ref.component("mobile_nitro")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Provider adapters must not depend on mobile-nitro UI."
        },
        ael.Forbid(ref.component("client_runtime")) {
            per = [ref.decision("provider_adapter_isolation")]
            reason = "Provider adapters must not depend on client-runtime."
        },
    ]
}

impl.Bind(ref.component("provider_adapters")) {
    owns = [
        impl.glob("packages/provider-acp/**", "ACP provider adapter"),
        impl.glob("packages/provider-acp-registry/src/server/**", "ACP provider registry runtime"),
        impl.glob("packages/provider-acp-registry/src/server.ts", "ACP provider registry server entrypoint"),
        impl.glob("packages/provider-acp-registry/src/testing.ts", "ACP provider registry test fixtures"),
        impl.glob("packages/provider-cursor/src/server/**", "Cursor provider adapter runtime"),
        impl.glob("packages/provider-cursor/src/server.ts", "Cursor provider adapter server entrypoint"),
        impl.glob("packages/provider-cursor/src/testing.ts", "Cursor provider adapter test fixtures"),
        impl.glob("packages/provider-fx/src/server/**", "fx provider adapter runtime"),
        impl.glob("packages/provider-fx/src/server.ts", "fx provider adapter server entrypoint"),
        impl.glob("packages/provider-fx/src/testing.ts", "fx provider adapter test fixtures"),
        impl.glob("packages/provider-kiro/src/server/**", "Kiro provider adapter runtime"),
        impl.glob("packages/provider-kiro/src/server.ts", "Kiro provider adapter server entrypoint"),
        impl.glob("packages/provider-kiro/src/testing.ts", "Kiro provider adapter test fixtures"),
        impl.glob("packages/provider-muse/src/server/**", "Muse provider adapter runtime"),
        impl.glob("packages/provider-muse/src/server.ts", "Muse provider adapter server entrypoint"),
        impl.glob("packages/provider-muse/src/testing.ts", "Muse provider adapter test fixtures"),
        impl.glob("packages/provider-opencode/src/server/**", "OpenCode provider adapter runtime"),
        impl.glob("packages/provider-opencode/src/server.ts", "OpenCode provider adapter server entrypoint"),
        impl.glob("packages/provider-opencode/src/testing.ts", "OpenCode provider adapter test fixtures"),
        impl.glob("packages/provider-pi/src/server/**", "Pi provider adapter runtime"),
        impl.glob("packages/provider-pi/src/server.ts", "Pi provider adapter server entrypoint"),
        impl.glob("packages/provider-testing/**", "Testing/replay provider adapter"),
    ]
}

ael.Component("source_control") {
    title = "Source Control Adapters"
    statement = "Provides VCS and Git forge integrations (GitHub, GitLab, Bitbucket, Azure DevOps, Forgejo, GitCafe, Cursor Origin, TanStack Source) behind shared source-control definitions."
    runtime = "node_ts_package"
}

impl.Bind(ref.component("source_control")) {
    owns = [
        impl.glob("packages/source-control-core/**", "Source control core abstractions"),
        impl.glob("packages/source-control-definitions/**", "Source control definitions"),
        impl.glob("packages/source-control-azure-devops/**", "Azure DevOps adapter"),
        impl.glob("packages/source-control-bitbucket/**", "Bitbucket adapter"),
        impl.glob("packages/source-control-cursor-origin/**", "Cursor Origin adapter"),
        impl.glob("packages/source-control-forgejo/**", "Forgejo adapter"),
        impl.glob("packages/source-control-gitcafe/**", "GitCafe adapter"),
        impl.glob("packages/source-control-github/**", "GitHub adapter"),
        impl.glob("packages/source-control-gitlab/**", "GitLab adapter"),
        impl.glob("packages/source-control-tanstack-source/**", "TanStack Source adapter"),
        impl.glob("packages/source-control-testing/**", "Source control test fixtures"),
    ]
}

ael.Component("issue_trackers") {
    title = "Issue Tracker Adapters"
    statement = "Integrates external issue trackers (Linear, Jira) with T3 Code workflows."
    runtime = "node_ts_package"
}

impl.Bind(ref.component("issue_trackers")) {
    owns = [
        impl.glob("packages/issue-tracker-jira/**", "Jira integration"),
        impl.glob("packages/issue-tracker-linear/**", "Linear integration"),
    ]
}

ael.Component("secret_providers") {
    title = "Secret Providers"
    statement = "Provides secret provider abstractions, definitions, and concrete backends such as 1Password."
    runtime = "node_ts_package"
}

impl.Bind(ref.component("secret_providers")) {
    owns = [
        impl.glob("packages/secret-provider-core/**", "Secret provider core"),
        impl.glob("packages/secret-provider-definitions/**", "Secret provider definitions"),
        impl.glob("packages/secret-provider-onepassword/**", "1Password secret provider"),
    ]
}

ael.Component("connectivity") {
    title = "Remote Connectivity"
    statement = "Provides SSH and Tailscale transport integrations for connecting to remote T3 Code environments."
    runtime = "node_ts_package"
}

impl.Bind(ref.component("connectivity")) {
    owns = [
        impl.glob("packages/ssh/**", "SSH transport helpers"),
        impl.glob("packages/tailscale/**", "Tailscale connectivity helpers"),
    ]
}

ael.Component("native_helpers") {
    title = "Native Helpers"
    statement = "Provides isolated native OS helpers (audio, speech, window capture, browser secrets, resource monitoring) executed out-of-process or via native bindings."
    runtime = "native_helper_binaries"
}

impl.Bind(ref.component("native_helpers")) {
    owns = [
        impl.glob("packages/audio-cpp/**", "Native C++ audio helpers"),
        impl.glob("native/**", "Standalone native Rust/C/Swift helpers"),
    ]
}

# ==============================================================================
# Infrastructure
# ==============================================================================

ael.Component("infra_relay") {
    title = "T3 Connect Relay"
    statement = "Runs the T3 Connect relay service mediating remote client-to-server tunnels."
    runtime = "edge_service"
    forbids = [
        ael.Forbid(ref.component("server")) {
            per = [ref.decision("server_owned_execution")]
            reason = "Edge relay stays decoupled from the Node server runtime."
        },
        ael.Forbid(ref.component("web")) {
            per = [ref.decision("server_owned_execution")]
            reason = "Edge relay stays decoupled from web UI."
        },
        ael.Forbid(ref.component("desktop")) {
            per = [ref.decision("server_owned_execution")]
            reason = "Edge relay stays decoupled from desktop shell."
        },
        ael.Forbid(ref.component("mobile")) {
            per = [ref.decision("server_owned_execution")]
            reason = "Edge relay stays decoupled from mobile UI."
        },
        ael.Forbid(ref.component("mobile_nitro")) {
            per = [ref.decision("server_owned_execution")]
            reason = "Edge relay stays decoupled from mobile-nitro UI."
        },
    ]
}

impl.Bind(ref.component("infra_relay")) {
    owns = [impl.glob("infra/relay/**", "T3 Connect relay service")]
}

ael.Component("infra_task_cache") {
    title = "Remote Task Cache"
    statement = "Runs the remote build and task cache infrastructure service."
    runtime = "edge_service"
}

impl.Bind(ref.component("infra_task_cache")) {
    owns = [impl.glob("infra/task-cache/**", "Remote task cache service")]
}

ael.Component("infra_state_key") {
    title = "Alchemy State Key"
    statement = "Owns the AWS KMS key that seals the relay and task-cache Alchemy state secrets."
    runtime = "edge_service"
}

impl.Bind(ref.component("infra_state_key")) {
    owns = [impl.glob("infra/state-key/**", "Alchemy state secret sealing key stack")]
}

# ==============================================================================
# Repository Tooling and Verification
# ==============================================================================

ael.Component("oxlint_plugin") {
    title = "Oxlint Plugin"
    statement = "Enforces T3 Code architectural, React, and code-quality lint rules across the monorepo."
    runtime = "dev_tooling"
}

impl.Bind(ref.component("oxlint_plugin")) {
    owns = [impl.glob("oxlint-plugin-t3code/**", "Custom oxlint rules")]
}

ael.Component("evals") {
    title = "Model Evaluations"
    statement = "Evaluates model behavior against T3 Code agent instructions, MCP tool schemas, and generated outputs."
    runtime = "dev_tooling"
    uses = [
        ael.Use(ref.component("server")) {
            purpose = "Runs MCP tool and orchestration evals against server helpers."
        },
        ael.Use(ref.component("client_runtime")) {
            purpose = "Grades file-link and client rendering evals against client-runtime helpers."
        },
        ael.Use(ref.component("provider_adapters")) {
            purpose = "Evaluates voice-cleanup and provider adapter behavior."
        },
    ]
}

impl.Bind(ref.component("evals")) {
    owns = [impl.glob("evals/**", "Model behavior eval suites")]
}

ael.Component("scripts") {
    title = "Workspace Scripts & Scenarios"
    statement = "Contains repository automation, dev seeding, metrics, release tooling, CI scripts, and end-to-end verification scenarios."
    runtime = "dev_tooling"
}

impl.Bind(ref.component("scripts")) {
    owns = [
        impl.glob("scripts/**", "Repo scripts and scenarios"),
        impl.glob(".github/scripts/**", "GitHub Actions CI and release scripts"),
    ]
}

ael.Decision("bot_topic_delivery") {
    title = "Durable Bot topic delivery"
    statement = "The host consumes committed TopicBus rows through explicit subscriptions. The Run service owns wake reservations and emits terminal events in the same transaction as the terminal transition."
    rationale = "Distinct approvals must survive downtime, contention and cooldown. The Inbox and business plugins do not own Run scheduling."
    governs = [ref.component("server"), ref.component("contracts")]
    rejected_alternatives = {
        live_only = "A live-only debounce loses decisions while offline and can collapse unrelated approvals."
        desk_trigger = "Triggering from the Desk bypasses the common single-flight and cooldown checks."
    }
}

ael.Invariant("bot_topic_delivery") {
    title = "Topic wake and terminal event uniqueness"
    statement = "Only the enabled subscribing author resumes a decided Inbox item. A consumed message cannot reserve another Run. Each terminal transition emits one host event."
    category = "consistency"
    scope = [ref.component("server"), ref.component("contracts"), ref.component("web")]
}

impl.Bind(ref.invariant("bot_topic_delivery")) {
    verified_by = [
        impl.file("apps/server/src/bots/run/BotRunService.test.ts", "S1-S4 decision routing, coalescing, recovery and terminal delivery"),
        impl.file("apps/web/src/bots/HomeDesk.browser.test.tsx", "S5 Running identifies a topic wake and opens its thread"),
    ]
}

ael.Decision("schedule_wake_ownership") {
    title = "One scheduler clock, decision inside the reserved Run"
    statement = "ScheduledTaskService is the only persistent schedule clock; Bot due-times live as bot-owned rows in its task store. When a Bot row fires, ScheduledTaskService calls the runner BotRunService registered, which single-flight reserves a bot_runs row and evaluates the configured read-only probe and small model inside that reservation, before thread allocation."
    rationale = "A busy Bot spends nothing, and one durable scheduler owns every due-time advance. Both skips use the existing terminal transition and become observable to history and schedule readers without a second execution ledger."
    governs = [ref.component("server"), ref.component("contracts"), ref.component("web")]
    rejected_alternatives = {
        before_claim = "The scheduler cannot know the reservation winner. Duplicated probes can charge twice and bypass Run history."
        after_launch = "A thread has already been allocated and the main model may have consumed tokens."
        domain_fallback = "Only plugins can interpret business signals. The host cannot infer authority to act from an unavailable classifier."
        bot_owned_clock = "A second bot_schedules store with its own wake loop duplicates crash recovery, missed-run policy and pause semantics the shared scheduler already owns."
    }
}

ael.Invariant("schedule_wake_cost") {
    title = "Only a positive scheduled wake reaches the Bot thread"
    category = "budget"
    scope = [ref.component("server"), ref.component("contracts"), ref.component("web")]
    statement = "No work at precheck costs zero model calls. Gate rejection costs zero main-model calls. Both outcomes end the reserved Run without a thread, retain a safe reason and advance the Schedule once. A positive gate contributes one focused brief. Neither skip emits refresh.bot.run.ended. Probe faults are errors. Gate faults skip with 1/2/4-period capped backoff reset by a valid classification or configuration change. Omitted checks preserve prior behavior."
}
impl.Bind(ref.invariant("schedule_wake_cost")) {
    verified_by = [
        impl.file("apps/server/src/bots/run/BotRunService.test.ts", "S8, S9 and DD-921 due-time, call budget, prompt, terminal readback and recovery cases."),
        impl.file("apps/web/src/bots/HomeDesk.browser.test.tsx", "Run history, reasons and unavailable thread actions.")
    ]
}

ael.Decision("bot_voice_delivery") {
    title = "One voice policy and one room writer"
    statement = "BotConversationPrompt(threadId, ordinal) and BotRunService use one immutable voice block with local persona. BotGroups.sendMessage and relay share the same guarded completion transaction."
    governs = [ref.component("server")]
    rationale = "Only BotGroups knows which peer sequence was presented, which epoch is valid and whether the turn is still running."
    rejected_alternatives = {
        separate_send_service = "send(botId, groupId, text) with a separate cursor races the existing queue and duplicates ownership."
        prompt_only = "A model cannot see a message committed after it drafted the reply."
    }
}
ael.Invariant("bot_room_voice") {
    title = "One considered contribution per group turn"
    category = "consistency"
    scope = [ref.component("server")]
    statement = "Bot prompts retain local identity and shared voice. A running turn in the current epoch may post at most once, only after seeing the latest peer input. Silence and holds never publish placeholders or re-dispatch work."
}
impl.Bind(ref.invariant("bot_room_voice")) {
    verified_by = [
        impl.file("apps/server/src/bots/contract/services.test.ts", "S1 direct conversation voice, persona, memory and ordinary thread isolation"),
        impl.file("apps/server/src/bots/groups/BotGroups.test.ts", "S1-S5 group input, silence, freshness, deduplication and DD-922 recovery"),
        impl.file("apps/server/src/bots/run/BotRunService.test.ts", "S1 standalone Run voice and memory coexistence")
    ]
}

ael.Decision("bot_memory_ownership") {
    title = "Keep each Bot's memory in its own home"
    statement = "BotMemory owns dated facts, provenance, proposed changes, guarded history and offline batches. Run and conversation prompts consume one resident selection. The host derives global and Venture visibility for both wake retrieval and authenticated on-demand recall. Mixed writes stay global."
    rationale = "One host policy preserves the same provenance, budget and recovery rules across provider launches and conversations, including A7."
    governs = [ref.component("server")]
    rejected_alternatives = {
        prompt_owned = "An agent editing files directly cannot establish the origin of events or atomically undo a batch."
        global_index = "A shared knowledge store changes ownership and exposes unrelated Bots."
        partial_undo = "Restoring only the index leaves stale references and can overwrite concurrent work."
    }
}

ael.Invariant("bot_memory_isolation") {
    title = "Only accepted facts enter bounded Bot context"
    category = "safety"
    scope = [ref.component("server")]
    statement = "Every executing turn receives only that Bot's bounded resident facts with dates and provenance plus an omission notice on overflow. Pinned facts cross Ventures within one Bot. Filter by scope before ranking pinned, relevant and recent facts, deduplicate and share the resident budget. Review suggestions in a single owner-only batch. External content, payloads, secrets and unapproved observations or inferences never become active facts."
}
impl.Bind(ref.invariant("bot_memory_isolation")) {
    verified_by = [
        impl.file("apps/server/src/bots/run/BotRunService.test.ts", "DD-927 S1 Run launch and skip readback"),
        impl.file("apps/server/src/bots/groups/BotGroups.test.ts", "DD-927 S1-S2 per-member isolation across turns"),
        impl.file("apps/server/src/bots/contract/services.test.ts", "DD-927 S1-S3 prompt, recall, approval and rejected provenance"),
        impl.file("apps/server/src/bots/contract/entrypoints.test.ts", "DD-927 S2-S3 scoped MCP proposal and recall"),
    ]
}
ael.Invariant("bot_memory_reversal") {
    title = "Reversible offline consolidation"
    category = "consistency"
    scope = [ref.component("server")]
    statement = "Only merge, retire and demote operate on checked snapshots. Undo restores the entire uncontested batch and preserves later edits on conflict. Recovery never exposes partial changes. Only tidy-up removals trigger the fourteen-day guard. Match normalized text or similarity >= 0.8. Only current owner words covering >= 0.5 bypass that guard. Undo creates no guard."
}
impl.Bind(ref.invariant("bot_memory_reversal")) {
    verified_by = [
        impl.file("apps/server/src/bots/contract/services.test.ts", "DD-927 S4-S6 home readback, concurrent changes, restart, undo and clock boundaries"),
    ]
}

# DD-949 M4-follow: external MCP gateway index lifecycle.
ael.Decision("external_mcp_index_lifecycle") {
    title = "External MCP index lifecycle is upstream- and credential-aware"
    statement = "The server-owned external MCP tool index invalidates one upstream cache entry when that upstream emits notifications/tools/list_changed, keys entries by upstream route and token generation, and applies one 10-second timeout policy to both initialize and listTools, with a fixed multi-upstream concurrency limit of 4."
    rationale = "An index is current only for the upstream notification stream and credential generation that produced it. Bounded, isolated fetches keep one unhealthy upstream from delaying the rest."
    governs = [ref.component("server")]
}

ael.Invariant("external_mcp_list_changed_invalidates") {
    title = "Upstream tool-list change invalidates only its index"
    category = "consistency"
    scope = [ref.component("server")]
    statement = "After an upstream notifications/tools/list_changed event is observed, the corresponding route's external tool index cache is absent or stale before the next tool_search or tools/list fetch. Other upstream entries remain usable."
}

ael.Invariant("external_mcp_token_generation_cache") {
    title = "Credential generations never share index or call cache"
    category = "security"
    scope = [ref.component("server")]
    statement = "The cache identity includes the existing credential generation or version identifier, falling back to the token hash when no generation identifier exists, and adds no persistent field. A token rotation, logout or revocation cannot reuse an index or call result produced under an older generation in either listing or invocation resolution."
}

ael.Invariant("external_mcp_fetch_bounds") {
    title = "Bounded isolated upstream fetches"
    category = "liveness"
    scope = [ref.component("server")]
    statement = "Each upstream initialize and listTools operation is covered by the same 10-second timeout. Multi-upstream indexing uses a fixed concurrency limit of 4. A timeout or failure records that upstream as unavailable while remaining upstreams complete and remain exposed."
}

impl.Bind(ref.invariant("external_mcp_list_changed_invalidates")) {
    verified_by = [impl.file("apps/server/src/mcp/McpGateway.test.ts", "Route-scoped tools/list_changed invalidation")]
}
impl.Bind(ref.invariant("external_mcp_token_generation_cache")) {
    verified_by = [impl.file("apps/server/src/mcp/McpGateway.test.ts", "Listing and invocation token rotation cache separation")]
}
impl.Bind(ref.invariant("external_mcp_fetch_bounds")) {
    verified_by = [impl.file("apps/server/src/mcp/McpGateway.test.ts", "Initialize/listTools timeout, concurrency 4 and failure isolation")]
}
import ael
import ael.impl
import ael.ref

# DD-956 M2c-follow thin contract. This change refines the existing
# bot_mail_follow_up_cadence invariant and keeps groupId relay behavior intact.
ael.Decision("dd956_follow_up_gate_and_receipt") {
    title = "Groupless follow-up gates acceptance before durable ownership"
    statement = "A groupless follow_up performs the sender, target, legacy-footprint, sender-state, target single-flight, and round admission checks before it persists bot_mail_follow_up_work or a slot claim. Busy, paused, tripped, exhausted, deleted, disabled, self, or concurrently lost targets produce zero work, slot, mail, and round side effects. Once an accepted slot has a durable mail identity, retries reuse it idempotently. A terminal target run is repaired as a terminal bot_mail receipt only when its durable run outcome is already available; no repair inserts a running receipt."
    rationale = "The work row and slot claim are ownership commitments. Writing them before the send gate makes a transient busy target look adopted and prevents reassignment, while a target deletion race leaves phantom ownership. Durable terminal run evidence is already available in bot_runs and must be joined without inventing an intermediate running state."
    governs = [ref.component("server")]
    rejected_alternatives = {
        persist_before_gate = "Persisting work and slot before busy, paused, target and trigger gates creates the exact zero-side-effect and reassignment races this change closes."
        infer_from_run_end = "A run end without a host-written bot_mail receipt does not prove the follow-up was accepted or completed."
    }
}

ael.Invariant("dd956_follow_up_completion_evidence") {
    title = "Follow-up completion uses durable host receipt evidence"
    category = "consistency"
    scope = [ref.component("server"), ref.component("contracts")]
    statement = "For a groupless follow-up, fulfilled is proven by the same dispatch identity having bot_mail receipt_status = 'succeeded' and a durable completed receipt state of delivered, pending, or closed. A succeeded bot_runs row alone is insufficient. Pending or closed with a persisted succeeded receipt stops further nudges and escalation even when delivery was paused or the sender generation was reset. A receipt with no persisted terminal status remains Unknown to evidence and never becomes an open cadence signal."
}

impl.Bind(ref.invariant("dd956_follow_up_completion_evidence")) {
    verified_by = [
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-956 completion tests distinguish delivered, paused pending, reset closed, and run-only states"),
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-956 evidence requires a durable succeeded bot_mail receipt and fails closed on run-only evidence"),
    ]
}

impl.Bind(ref.decision("dd956_follow_up_gate_and_receipt")) {
    verified_by = [
        impl.file("apps/server/src/bots/mail/BotMail.test.ts", "DD-956 admission race, slot-0 busy/paused, groupless versus groupId routing, concurrent callers, and S4 slot/round assertions"),
        impl.file("apps/server/src/bots/groups/BotGroups.test.ts", "DD-956 groupId routing remains on the legacy relay path"),
    ]
}
