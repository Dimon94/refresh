import {
  BotNotFoundError,
  BotValidationError,
  type BotId,
  type BotMemorySnapshot,
  type BotUserProfile,
} from "@t3tools/contracts/bots";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import { botHomeDirectory } from "../../project/ManagedProjectFolders.ts";
import * as BotDatabase from "../BotDatabase.ts";
import { isMemoryFactNotFoundError, listMemory, setMemoryLocked } from "./BotMemory.ts";
import { readUserProfile, writeUserProfile } from "./BotUserProfile.ts";

const make = Effect.gen(function* () {
  const sql = yield* BotDatabase.BotDatabase;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;

  const resolveBotHome = Effect.fn("BotMemoryService.resolveBotHome")(function* (botId: BotId) {
    const [row] = yield* sql<{ readonly id: string }>`
      SELECT id FROM bots WHERE id = ${botId} AND status <> 'deleted'
    `.pipe(Effect.orDie);
    if (row === undefined) return yield* new BotNotFoundError({ botId });
    return botHomeDirectory(baseDir, botId, path);
  });

  const list = Effect.fn("BotMemoryService.list")(function* (
    botId: BotId,
  ): Effect.fn.Return<BotMemorySnapshot, BotNotFoundError | BotValidationError> {
    const home = yield* resolveBotHome(botId);
    return yield* listMemory(home).pipe(
      Effect.mapError(
        (error) =>
          new BotValidationError({
            message:
              error.cause instanceof Error ? error.cause.message : "Could not read Bot memory.",
          }),
      ),
    );
  });

  const setLocked = Effect.fn("BotMemoryService.setLocked")(function* (
    botId: BotId,
    factId: string,
    locked: boolean,
  ): Effect.fn.Return<BotMemorySnapshot, BotNotFoundError | BotValidationError> {
    const home = yield* resolveBotHome(botId);
    return yield* setMemoryLocked(home, factId, locked).pipe(
      Effect.mapError(
        (error) =>
          new BotValidationError({
            message: isMemoryFactNotFoundError(error.cause)
              ? error.cause.message
              : error.cause instanceof Error
                ? error.cause.message
                : "Could not update Bot memory lock.",
          }),
      ),
    );
  });

  const getUserProfile = Effect.fn("BotMemoryService.getUserProfile")(
    function* (): Effect.fn.Return<BotUserProfile> {
      return yield* readUserProfile(sql);
    },
  );

  const setUserProfile = Effect.fn("BotMemoryService.setUserProfile")(function* (
    content: string,
  ): Effect.fn.Return<BotUserProfile, BotValidationError> {
    return yield* writeUserProfile(sql, content);
  });

  return {
    list,
    setLocked,
    getUserProfile,
    setUserProfile,
  };
});

export class BotMemoryService extends Context.Service<
  BotMemoryService,
  Effect.Success<typeof make>
>()("t3/bots/memory/BotMemoryService") {}

export const layer = Layer.effect(BotMemoryService, make).pipe(Layer.provide(BotDatabase.layer));
