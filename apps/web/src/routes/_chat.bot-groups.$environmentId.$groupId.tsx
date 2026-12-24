import { BotGroupId } from "@t3tools/contracts/bots";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createFileRoute } from "@tanstack/react-router";

import { BotGroupWorkbench } from "../bots/BotGroupWorkbench";

function BotGroupWorkbenchRoute() {
  const { environmentId, groupId } = Route.useParams();
  return (
    <BotGroupWorkbench
      key={`${environmentId}:${groupId}`}
      environmentId={EnvironmentId.make(environmentId)}
      groupId={BotGroupId.make(groupId)}
    />
  );
}

export const Route = createFileRoute("/_chat/bot-groups/$environmentId/$groupId")({
  component: BotGroupWorkbenchRoute,
});
