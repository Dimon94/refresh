import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN bot_id TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN checks_json TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN gate_delay INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN gate_remaining INTEGER NOT NULL DEFAULT 0`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_bot
    ON scheduled_tasks(bot_id)
    WHERE bot_id IS NOT NULL
  `;
});
