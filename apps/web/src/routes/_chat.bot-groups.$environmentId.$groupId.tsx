import { BotGroupId, EnvironmentId } from "@t3tools/contracts";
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
