import ael
import ael.impl
import ael.ref

# DD-949 M4-follow. Thin contract for the external MCP tool index cache.
# Product changes remain owned by the server MCP implementation and its tests.

ael.Decision("external_mcp_index_lifecycle") {
    title = "External MCP index lifecycle is upstream- and credential-aware"
    statement = "The server-owned external MCP tool index invalidates one upstream cache entry when that upstream emits notifications/tools/list_changed, keys entries by upstream route and token generation, and applies one 10-second timeout policy to both initialize and listTools, with a fixed multi-upstream concurrency limit of 4."
    rationale = "An index is only current for the upstream notification stream and credential generation that produced it. Bounded, isolated fetches keep one unhealthy upstream from delaying or invalidating the rest."
    governs = [ref.component("server")]
}

ael.Invariant("external_mcp_list_changed_invalidates") {
    title = "Upstream tool-list change invalidates only its index"
    category = "consistency"
    scope = [ref.component("server")]
    statement = "After an upstream notifications/tools/list_changed event is observed, the corresponding route's external tool index cache is absent or stale before the next tool_search or tools/list fetch. Other upstream entries remain usable."
}

impl.Bind(ref.invariant("external_mcp_list_changed_invalidates")) {
    verified_by = [
        impl.file("apps/server/src/mcp/McpGateway.test.ts", "Notification invalidates one upstream and the next listing observes the replacement tools"),
    ]
}

ael.Invariant("external_mcp_token_generation_cache") {
    title = "Credential generations never share index or call cache"
    category = "security"
    scope = [ref.component("server")]
    statement = "The cache identity includes the existing credential generation or version identifier, falling back to the token hash when no generation identifier exists, and adds no persistent field. A token rotation, logout or revocation cannot reuse an index or call result produced under an older generation in either listing or invocation resolution."
}

impl.Bind(ref.invariant("external_mcp_token_generation_cache")) {
    verified_by = [
        impl.file("apps/server/src/mcp/McpGateway.test.ts", "Listing and invocation after token generation change do not reuse the prior entry"),
    ]
}

ael.Invariant("external_mcp_fetch_bounds") {
    title = "Bounded isolated upstream fetches"
    category = "liveness"
    scope = [ref.component("server")]
    statement = "Each upstream initialize and listTools operation is covered by the same 10-second timeout. Multi-upstream indexing uses a fixed concurrency limit of 4. A timeout or failure records that upstream as unavailable while remaining upstreams complete and remain exposed."
}

impl.Bind(ref.invariant("external_mcp_fetch_bounds")) {
    verified_by = [
        impl.file("apps/server/src/mcp/McpGateway.test.ts", "Initialize and listTools timeout cases, concurrency cap, and failure isolation across multiple upstreams"),
    ]
}

# Type 2, reversible and outside the three mandatory Done Means.
ael.Decision("dd949_deferred_scope") {
    title = "DD-949 deferred verifier items remain Type 2"
    statement = "Copilot non-HTTP exposure metadata, Pi deferred-proxy metadata, deterministic collision behavior under partial loads, and directory truncation or more-count polish are excluded from this MMF unless the parent coordinator explicitly promotes them."
    rationale = "They are listed as non-blocking DD-947 verifier follow-ups and do not change the three mandatory cache, credential-generation, timeout, concurrency, and isolation guarantees."
    governs = [ref.component("server"), ref.component("contracts"), ref.component("web")]
}
