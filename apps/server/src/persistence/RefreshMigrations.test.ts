import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { checkMigrations, migrationManifest, runMigrations } from "./Migrations.ts";
import {
  LEGACY_REFRESH_UPSTREAM_MIGRATIONS,
  REFRESH_MIGRATION_HEAD,
  refreshMigrationManifest,
  runRefreshMigrations,
} from "./RefreshMigrations.ts";
import ScheduledTaskBotSchedules from "./RefreshMigrations/001_ScheduledTaskBotSchedules.ts";

const upstreamHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const refreshHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM refresh_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

describe("RefreshMigrations", () => {
  it.effect(
    "registers every Refresh migration file and keeps them out of upstream Migrations.ts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = path.join(import.meta.dirname, "RefreshMigrations");
        const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
          const match = /^(\d+)_(\w+)\.ts$/.exec(name);
          return match ? [[Number(match[1]), match[2]] as const] : [];
        });
        assert.deepStrictEqual(
          files.toSorted(([a], [b]) => a - b),
          refreshMigrationManifest,
        );

        const refreshNames = new Set([
          ...refreshMigrationManifest.map(([, name]) => name),
          ...LEGACY_REFRESH_UPSTREAM_MIGRATIONS.map(([, name]) => name),
        ]);
        const leakedIntoUpstream = migrationManifest.filter(([, name]) => refreshNames.has(name));
        assert.deepStrictEqual(
          leakedIntoUpstream,
          [],
          "Refresh-owned migrations must live in RefreshMigrations.ts (refresh_sql_migrations), not upstream Migrations.ts.",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "applies Refresh migrations onto an already-current upstream database without write locks after completion",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: migrationManifest.at(-1)![0] });
        assert.isTrue((yield* checkMigrations()).needsMigration);

        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* upstreamHistory, migrationManifest);
        assert.deepStrictEqual(yield* refreshHistory, refreshMigrationManifest);
        assert.isFalse((yield* checkMigrations()).needsMigration);

        yield* sql`PRAGMA query_only = ON`;
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* runRefreshMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each(LEGACY_REFRESH_UPSTREAM_MIGRATIONS)(
    "upgrades released Refresh history %j into refresh_sql_migrations without losing bot data",
    ([legacyId, legacyName]) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({
          toMigrationInclusive: Math.min(legacyId - 1, migrationManifest.at(-1)![0]),
        });
        yield* Migrator.make({})({
          loader: Migrator.fromRecord({
            [`${legacyId}_${legacyName}`]: ScheduledTaskBotSchedules,
          }),
        });
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
            workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
            created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
            last_run_status, last_run_error, run_count, bot_id, checks_json, gate_delay,
            gate_remaining
          )
          VALUES (
            'bot-task-1', 'Bot Task', 'Run check', 1, '{}', 'proj-1', NULL,
            '{}', '{}', 'auto', 'default', 'user', 'user', '2026-12-18T00:00:00.000Z',
            '2026-12-18T00:00:00.000Z', NULL, NULL, 'idle', NULL, 0, 'bot-1', '[]', 5, 2
          )
        `;

        assert.isTrue((yield* checkMigrations()).needsMigration);
        assert.deepStrictEqual(
          yield* runMigrations(),
          migrationManifest.filter(([id]) => id >= legacyId),
        );
        assert.deepStrictEqual(yield* upstreamHistory, migrationManifest);
        assert.deepStrictEqual(yield* refreshHistory, refreshMigrationManifest);
        const [task] = yield* sql<{
          readonly bot_id: string | null;
          readonly checks_json: string | null;
          readonly gate_delay: number;
          readonly gate_remaining: number;
        }>`
          SELECT bot_id, checks_json, gate_delay, gate_remaining
          FROM scheduled_tasks
          WHERE task_id = 'bot-task-1'
        `;
        assert.deepStrictEqual(task, {
          bot_id: "bot-1",
          checks_json: "[]",
          gate_delay: 5,
          gate_remaining: 2,
        });

        yield* sql`PRAGMA query_only = ON`;
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects databases with a newer unknown Refresh migration", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const newerRefreshId = REFRESH_MIGRATION_HEAD + 1;
      yield* sql`
        INSERT INTO refresh_sql_migrations (migration_id, name)
        VALUES (${newerRefreshId}, 'FutureRefreshMigration')
      `;

      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerRefreshId}_FutureRefreshMigration`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
