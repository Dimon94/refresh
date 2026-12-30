import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { presenceToAvatarProps, projectBotPresence } from "@t3tools/client-runtime/state/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { Bot } from "@t3tools/contracts/bots";
import { useMessages } from "gt-react";
import { botsMessages } from "./messages";
import { resolveThreadLastVisitedAt } from "../components/Sidebar.logic";
import { useQuietThreadShells } from "../state/entities";
import { useUiStateStore } from "../uiStateStore";
import { BotAvatar3DCanvas } from "./avatar3d/BotAvatar3DCanvas";
import { botEnvironment } from "./state";

export function useBotPresenceShells(
  botEnvironmentId: EnvironmentId | null,
  allThreads: ReturnType<typeof useQuietThreadShells>,
) {
  const threadLastVisitedAtById = useUiStateStore((store) => store.threadLastVisitedAtById);
  return botEnvironmentId === null
    ? []
    : allThreads
        .filter((thread) => thread.environmentId === botEnvironmentId)
        .map((thread) => {
          const mergedLastVisitedAt = resolveThreadLastVisitedAt(
            thread.lastVisitedAt,
            threadLastVisitedAtById[
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
            ],
          );
          return mergedLastVisitedAt === thread.lastVisitedAt
            ? thread
            : { ...thread, lastVisitedAt: mergedLastVisitedAt };
        });
}

export function BotHeaderAvatar({
  bot,
  environmentId,
  size = 24,
}: {
  bot: Bot;
  size?: number;
  environmentId: EnvironmentId;
}) {
  const m = useMessages();
  const shells = useBotPresenceShells(environmentId, useQuietThreadShells());
  const runs = useAtomValue(botEnvironment.runningRuns({ environmentId, input: {} }));
  const presence = projectBotPresence({
    bots: [bot],
    shells,
    runningRuns: runs._tag === "Success" ? runs.value : [],
  });
  return (
    <BotAvatar3DCanvas
      {...bot.avatar}
      seed={bot.id}
      size={size}
      interactionLabel={`${bot.name} · ${m(botsMessages.avatar)}`}
      motion="active"
      {...presenceToAvatarProps(presence.byBotId.get(bot.id))}
    />
  );
}
