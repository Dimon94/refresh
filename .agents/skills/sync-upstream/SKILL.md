---
name: sync-upstream
description: Sync upstream T3 Code (pingdotgg/t3code) into Refresh, resolve fork merge conflicts, and enforce Refresh/upstream isolation boundaries. Use when merging upstream commits, updating refresh/upstream-baseline.json or refresh/patches/, or deciding where Refresh migrations, settings, i18n, and RPC/WS seams belong.
---

# Sync upstream T3 Code

Run weekly (small batches beat giant merges). Canonical fork vocabulary lives in
[docs/internals/00_glossary.md](../../../docs/internals/00_glossary.md) (`Long-lived Soft Fork`,
`Extension Host`, `Contribution Point`, `Extension Seam`, `Patch Stack`, `Patch Justification`,
`Base / Overlay`, `Stateful Namespace Isolation`, `Silent Semantic Drift`).

## Workflow

### 1. Prepare drivers and fetch upstream

Run in a dedicated task worktree:

```bash
vp run refresh:setup-sync-drivers
git fetch upstream main
```

`refresh:setup-sync-drivers` idempotently registers `scripts/refresh/merge-i18n-json.ts` in
`.git/info/attributes` and enables `git rerere` without touching upstream `.gitattributes`.

Done when: `git config --get merge.refresh-i18n-json.driver` and `git config --get rerere.enabled`
return non-empty values and `upstream/main` is updated.

### 2. Merge upstream and resolve conflicts

```bash
git merge --no-ff upstream/main
```

Apply the [Isolation boundaries](#isolation-boundaries) while resolving conflicts. Keep Refresh
code in Refresh-owned modules and thin Extension Seams; accept upstream refactors cleanly in
upstream-owned files.

Done when: `git diff --name-only --diff-filter=U` is empty.

### 3. Reconcile i18n and upstream baseline

1. If any `apps/*/src/i18n/translations/*.json` changed, run `vp run i18n:generate` and
   `vp run i18n:check`.
2. Update `upstreamCommit` and `syncedAt` in `refresh/upstream-baseline.json` to the merged
   `upstream/main` SHA.
3. Run `vp run refresh:check-upstream-baseline`:
   - Add a `refresh/patches/<id>.json` entry with a concrete `exitCondition` for every
     `unregistered` path.
   - Delete every patch file reported in `stale`.
   - Keep `summary.behavior <= maxBehaviorPatches`; lower `maxBehaviorPatches` whenever `behavior`
     drops.

Done when: `vp run refresh:check-upstream-baseline` exits 0 with `"ok": true`.

### 4. Run post-sync verification gates

Run every gate below before committing:

```bash
vp test run \
  apps/server/src/persistence/RefreshMigrations.test.ts \
  apps/server/src/cloud/servicePreflight.test.ts \
  scripts/refresh/merge-i18n-json.test.ts \
  scripts/refresh/namespace-isolation.test.ts \
  scripts/refresh/check-upstream-baseline.test.ts
vp run check:changed
```

If `~/.refresh/userdata/statev2.sqlite` exists locally, run a read-only preflight check against it
(never open it read-write or start a server against it):

```bash
cd apps/server && node -e 'import("./src/cloud/servicePreflight.ts").then(({ runServicePreflight }) => console.log(JSON.stringify(runServicePreflight({ databasePath: `${process.env.HOME}/.refresh/userdata/statev2.sqlite`, launcherProtocol: 4 }))))'
```

Done when: all tests and `vp run check:changed` pass, and read-only preflight returns
`"status":"ready"` (when the local database exists).

### 5. Commit and integrate

Commit with `chore(sync): merge T3 Code through <short-sha>`, listing merged commit count, key
conflict resolutions, and verification output. Integrate verified work locally onto `main`; push
only to `origin` (`github.com/Dimon94/refresh`) when asked—never push or open PRs against
`pingdotgg/t3code`.

## Isolation boundaries

Keep every Refresh-specific addition on its isolated side of the boundary so future syncs stay
conflict-free:

- **SQLite migrations**: put Refresh schema changes in
  `apps/server/src/persistence/RefreshMigrations/` (`refresh_sql_migrations`) and keep them
  idempotent; leave `apps/server/src/persistence/Migrations/` (`effect_sql_migrations`) 1:1 with
  upstream.
- **Settings and browser storage**: nest new Refresh settings under a `refresh` key in
  `packages/contracts/src/settings.ts` and prefix Refresh `localStorage` keys with `refresh.`.
  Enforced by `scripts/refresh/namespace-isolation.test.ts`.
- **RPC and WebSocket handlers**: declare Refresh RPCs in `packages/contracts/src/refreshRpc.ts`
  and implement handlers in Refresh-owned modules (such as `apps/server/src/bots/botWsRpc.ts`),
  leaving only minimal Extension Seams in `rpc.ts` and `ws.ts`.
- **UI and features**: mount new Refresh capabilities through the Extension Host and declarative
  Contribution Points before touching upstream components.
- **Translations**: let the key-level merge driver handle `translations/*.json`, then reconcile
  catalogs with `vp run i18n:generate`.
