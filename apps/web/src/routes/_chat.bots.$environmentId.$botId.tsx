import { BotId } from "@t3tools/contracts/bots";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { createFileRoute } from "@tanstack/react-router";

import { BotWorkbench } from "../bots/BotWorkbench";

type BotWorkbenchSearch = {
  threadId?: string | undefined;
};

function BotWorkbenchRoute() {
  const { environmentId, botId } = Route.useParams();
  const { threadId } = Route.useSearch();
  return (
    <BotWorkbench
      key={`${environmentId}:${botId}`}
      environmentId={EnvironmentId.make(environmentId)}
      botId={BotId.make(botId)}
      selectedThreadId={threadId ? ThreadId.make(threadId) : null}
    />
  );
}

export const Route = createFileRoute("/_chat/bots/$environmentId/$botId")({
  validateSearch: (search: Record<string, unknown>): BotWorkbenchSearch => ({
    threadId:
      typeof search.threadId === "string" && search.threadId.length > 0
        ? search.threadId
        : undefined,
  }),
  component: BotWorkbenchRoute,
});
