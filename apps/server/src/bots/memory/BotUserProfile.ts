import {
  BOT_USER_PROFILE_MAX_CHARS,
  BotValidationError,
  type BotUserProfile,
} from "@t3tools/contracts/bots";
import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { containsMemorySecret } from "./BotMemory.ts";

function formatUserProfilePrompt(content: string): string | undefined {
  const trimmed = content.trim();
  if (!trimmed) return undefined;
  return `## User Profile (Read-Only)\n${trimmed}`;
}

export const readUserProfile = Effect.fn("BotUserProfile.read")(function* (
  sql: SqlClient.SqlClient,
) {
  const [row] = yield* sql<{ readonly content: string; readonly updated_at: string }>`
    SELECT content, updated_at FROM bot_user_profile WHERE id = 1
  `.pipe(Effect.orDie);
  return {
    content: row?.content ?? "",
    updatedAt: row?.updated_at ? IsoDateTime.make(row.updated_at) : null,
  } satisfies BotUserProfile;
});

export const readUserProfilePrompt = (sql: SqlClient.SqlClient) =>
  readUserProfile(sql).pipe(Effect.map((profile) => formatUserProfilePrompt(profile.content)));

export const writeUserProfile = Effect.fn("BotUserProfile.write")(function* (
  sql: SqlClient.SqlClient,
  content: string,
) {
  if (Array.from(content).length > BOT_USER_PROFILE_MAX_CHARS) {
    return yield* new BotValidationError({
      message: `User Profile must be ${BOT_USER_PROFILE_MAX_CHARS.toLocaleString()} characters or fewer.`,
    });
  }
  if (containsMemorySecret(content)) {
    return yield* new BotValidationError({
      message: "User Profile cannot contain passwords, tokens, API keys, or private keys.",
    });
  }
  const updatedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
  yield* sql`
    INSERT INTO bot_user_profile (id, content, updated_at)
    VALUES (1, ${content}, ${updatedAt})
    ON CONFLICT(id) DO UPDATE SET
      content = excluded.content,
      updated_at = excluded.updated_at
  `.pipe(Effect.orDie);
  return { content, updatedAt } satisfies BotUserProfile;
});
