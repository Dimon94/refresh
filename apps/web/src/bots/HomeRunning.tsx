import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, HomePulseCardActions } from "@t3tools/contracts";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { AsyncResult } from "effect/reactivity";
import { useMessages, useLocale } from "gt-react";

import { activeDeskThreads, botEnvironment, primaryBotsAtom } from "./state";
import { RelativeTime } from "../components/RelativeTime";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { BotAvatar } from "./BotAvatar";
import { HomePulseContainer } from "./HomePulseCardShell";
import { botsMessages } from "./messages";

export function HomeRunning({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
  const locale = useLocale();
  const navigate = useNavigate();
  const result = useAtomValue(botEnvironment.runningRuns({ environmentId, input: {} }));
  const primary = useAtomValue(primaryEnvironmentIdAtom);
  const bots = useAtomValue(
    primary === environmentId ? primaryBotsAtom : botEnvironment.list({ environmentId, input: {} }),
  );
  const threads = useAtomValue(activeDeskThreads(environmentId));
  const runs = AsyncResult.getOrElse(result, () => []);
  const botThreads = new Set(runs.map((run) => run.threadId));
  const ordinary = threads.filter(
    (thread) =>
      !botThreads.has(thread.id) &&
      (isThreadWorking(thread) || threadRuntimeIsActive(thread.runtime)),
  );
  const byId = new Map(
    (bots ? AsyncResult.getOrElse(bots, () => []) : []).map((bot) => [bot.id, bot]),
  );
  const count = runs.length + ordinary.length;
  const actions: HomePulseCardActions = {
    openThread: async (threadId) => {
      await navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
      return true;
    },
  };
  const format = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
  return (
    <HomePulseContainer
      cards={[
        {
          id: "running",
          title: m(botsMessages.runRunning),
          summary: m(botsMessages.runningSummary),
          badgeCount: count,
          tone: "neutral",
          defaultCollapsed: true,
        },
      ]}
      actions={actions}
      renderCard={(_, { openThread }) => (
        <>
          {AsyncResult.isFailure(result) && <p role="alert">{m(botsMessages.loadRunsFailed)}</p>}
          {AsyncResult.isInitial(result) && <p role="status">{m(botsMessages.loading)}</p>}
          {AsyncResult.isSuccess(result) && count === 0 && (
            <p className="text-sm text-muted-foreground">{m(botsMessages.noRunning)}</p>
          )}
          <ul className="divide-y divide-border">
            {runs.map((run) => {
              const bot = byId.get(run.botId);
              const threadId = run.threadState === "deleted" ? null : run.threadId;
              const trigger = {
                schedule: botsMessages.schedule,
                manual: botsMessages.manual,
                plugin: botsMessages.activitySourcePlugin,
                agent: botsMessages.agent,
              }[run.trigger.kind];
              return (
                <li key={run.id}>
                  <button
                    type="button"
                    disabled={!threadId}
                    onClick={() => threadId && void openThread(threadId)}
                    className="flex w-full items-center gap-3 py-2 text-start text-sm enabled:hover:underline"
                  >
                    {bot && <BotAvatar avatar={bot.avatar} />}
                    <span className="min-w-0 grow wrap-anywhere">{bot?.name ?? run.botId}</span>
                    <span className="text-muted-foreground">{m(trigger)}</span>
                    <time dateTime={run.startedAt} className="text-end tabular-nums">
                      {format.format(new Date(run.startedAt))}
                      <span className="block text-xs text-muted-foreground">
                        <RelativeTime timestamp={run.startedAt} />
                      </span>
                    </time>
                  </button>
                </li>
              );
            })}
            {ordinary.map((thread) => (
              <li key={thread.id}>
                <button
                  type="button"
                  className="w-full py-2 text-start text-sm hover:underline"
                  onClick={() => void openThread(thread.id)}
                >
                  {thread.title}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    />
  );
}
