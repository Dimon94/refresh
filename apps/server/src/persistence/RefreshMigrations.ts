import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

type RefreshMigrationRow = { readonly id: number; readonly name: string };

const refreshMigrationEntries = [
  [
    1,
    "ScheduledTaskBotSchedules",
    () => import("./RefreshMigrations/001_ScheduledTaskBotSchedules.ts"),
  ],
  [
    2,
    "ScheduledTaskSkipIfRunning",
    () => import("./RefreshMigrations/002_ScheduledTaskSkipIfRunning.ts"),
  ],
  [
    3,
    "LaunchNoticesDeliveryBatchKey",
    () => import("./RefreshMigrations/003_LaunchNoticesDeliveryBatchKey.ts"),
  ],
] as const;

export const refreshMigrationManifest = refreshMigrationEntries.map(
  ([id, name]) => [id, name] as const,
);

const refreshManifestNames = new Map<number, string>(refreshMigrationManifest);

export const REFRESH_MIGRATION_HEAD = Math.max(0, ...refreshMigrationManifest.map(([id]) => id));

export const LEGACY_REFRESH_UPSTREAM_MIGRATIONS: ReadonlyArray<
  readonly [id: number, name: string]
> = [
  [152, "ScheduledTaskBotSchedules"],
  [165, "ScheduledTaskBotSchedules"],
];

function checkRefreshMigrationHistory(recorded: ReadonlyArray<RefreshMigrationRow>) {
  const unknown = recorded.findLast(({ id }) => !refreshManifestNames.has(id));
  if (unknown) {
    return {
      reason: `This Refresh build does not support Refresh migration ${unknown.id}_${unknown.name}. Its latest Refresh migration is ${REFRESH_MIGRATION_HEAD}. Start the build that wrote the database or update to a release that includes this migration.`,
    };
  }
  const latest = recorded.at(-1)?.id ?? 0;
  const names = new Map(recorded.map(({ id, name }) => [id, name]));
  for (const [id, name] of refreshMigrationManifest) {
    if (id > latest) continue;
    const actual = names.get(id);
    if (actual !== name) {
      return {
        reason: `This database's Refresh migration history would skip ${id}_${name} (recorded: ${actual ?? "nothing"}). Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
      };
    }
  }
  return { latest };
}

export const checkRefreshMigrations = Effect.fn("checkRefreshMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'refresh_sql_migrations'
  `;
  if (tables.length === 0) return { latest: 0 };
  const recorded = yield* sql<RefreshMigrationRow>`
    SELECT migration_id AS id, name FROM refresh_sql_migrations ORDER BY migration_id
  `;
  const result = checkRefreshMigrationHistory(recorded);
  if (result.reason !== undefined) {
    return yield* new Migrator.MigrationError({ kind: "BadState", message: result.reason });
  }
  return { latest: result.latest };
});

export const runRefreshMigrations = Effect.fn("runRefreshMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const { latest } = yield* checkRefreshMigrations();
  const pending = refreshMigrationEntries.filter(([id]) => id > latest);
  if (pending.length === 0) return [] as Array<readonly [id: number, name: string]>;

  yield* sql`
    CREATE TABLE IF NOT EXISTS refresh_sql_migrations (
      migration_id INTEGER PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `;

  const executed: Array<readonly [id: number, name: string]> = [];
  for (const [id, name, load] of pending) {
    const migration = yield* Effect.promise(load);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* migration.default;
        yield* sql`
          INSERT INTO refresh_sql_migrations (migration_id, name)
          VALUES (${id}, ${name})
        `;
      }),
    );
    executed.push([id, name]);
  }
  return executed;
});
