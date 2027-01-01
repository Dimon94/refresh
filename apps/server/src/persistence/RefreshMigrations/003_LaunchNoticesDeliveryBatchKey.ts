import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Persists the batch key before dispatch so restart recovery replays the exact same commandId/messageId.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(launch_notices)`;
  if (!columns.some((column) => column.name === "delivery_batch_key")) {
    yield* sql`ALTER TABLE launch_notices ADD COLUMN delivery_batch_key TEXT`;
  }
});
