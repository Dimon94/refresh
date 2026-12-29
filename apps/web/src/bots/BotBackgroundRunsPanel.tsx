import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { parseBotConversationThreadId, type BotId } from "@t3tools/contracts/bots";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react";
import { BotIcon } from "lucide-react";

import { Button } from "../components/ui/button";
import { ThreadDetailsControl } from "../components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../components/chat/ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "../components/chat/threadDetailsPanelStyles";
import { useQuietThreadShell } from "../state/entities";
import { textDirection } from "../textDirection";
import { botsMessages } from "./messages";
import { botEnvironment, openBotDialog } from "./state";

export function BotBackgroundRunsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const conversation = parseBotConversationThreadId(props.threadId);
  return conversation === null ? null : (
    <BackgroundRunsSection {...props} botId={conversation.botId} />
  );
}

function BackgroundRunsSection({
  environmentId,
  threadId,
  botId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly botId: BotId;
}) {
  const m = useMessages();
  const gt = useGT();
  const result = useAtomValue(botEnvironment.runningRuns({ environmentId, input: {} }));
  const runs = AsyncResult.getOrElse(result, () => []).flatMap((run) =>
    run.botId === botId &&
    run.threadState === "opened" &&
    run.threadId !== null &&
    run.threadId !== threadId
      ? [{ id: run.id, threadId: run.threadId }]
      : [],
  );
  if (runs.length === 0) return null;

  return (
    <ThreadDetailsSection
      headingId="thread-details-bot-runs-heading"
      title={m(botsMessages.backgroundRuns)}
      actions={
        <Button
          size="xs"
          variant="ghost"
          onClick={() => openBotDialog("manage", { botId, environmentId, tab: "runs" })}
        >{gt`Run history`}</Button>
      }
      data-thread-bot-runs-panel
    >
      <ul className="m-0 max-h-40 list-none overflow-y-auto p-0">
        {runs.map((run) => (
          <li key={run.id}>
            <BackgroundRunRow
              environmentId={environmentId}
              botId={botId}
              runThreadId={run.threadId}
            />
          </li>
        ))}
      </ul>
    </ThreadDetailsSection>
  );
}

function BackgroundRunRow({
  environmentId,
  botId,
  runThreadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly runThreadId: ThreadId;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const shell = useQuietThreadShell(scopeThreadRef(environmentId, runThreadId));
  const title = shell?.title ?? m(botsMessages.backgroundRuns);
  return (
    <ThreadDetailsControl
      onClick={() =>
        void navigate({
          to: "/bots/$environmentId/$botId",
          params: { environmentId, botId },
          search: { threadId: runThreadId },
        })
      }
    >
      <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
        <BotIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span aria-hidden className="absolute -top-1 -right-1 size-1.5 rounded-full bg-info" />
      </span>
      <span className="min-w-0 flex-1 truncate" dir={textDirection(title)}>
        {title}
      </span>
      <span className="shrink-0 text-2xs font-normal text-muted-foreground">
        {m(botsMessages.runRunning)}
      </span>
    </ThreadDetailsControl>
  );
}
