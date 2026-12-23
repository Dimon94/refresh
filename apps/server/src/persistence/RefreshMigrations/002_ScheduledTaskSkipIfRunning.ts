import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// NULL means the kind's default: Bot schedules skip, ordinary tasks do not.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN skip_if_running INTEGER`;
});
