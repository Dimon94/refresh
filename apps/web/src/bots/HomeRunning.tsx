import { useAtomValue, useAtomRefresh } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HomePulseCardActions } from "@t3tools/contracts/bots";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages, useLocale } from "gt-react";

import { activeDeskThreads, botEnvironment, openBotDialog, primaryBotsAtom } from "./state";
import { toastManager } from "../components/ui/toast";
import { RelativeTime } from "../components/RelativeTime";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { BotAvatar } from "./BotAvatar";
import { openPluginThread } from "../plugins/openThread";
import { openPluginMainView } from "../plugins/pluginHostStore";
import type { PluginPulseCardsResult } from "../plugins/PulseWidgetHost";
import { HomePulseContainer, type HomePulseCardItem } from "./HomePulseCardShell";
import { botRunTriggerMessage, botsMessages } from "./messages";

export function useRunningPulseCard(environmentId: EnvironmentId): HomePulseCardItem {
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
    (thread) => !botThreads.has(thread.id) && isThreadWorking(thread),
  );
  const byId = new Map(
    (bots ? AsyncResult.getOrElse(bots, () => []) : []).map((bot) => [bot.id, bot]),
  );
  const count = runs.length + ordinary.length;
  const format = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
  const failed = AsyncResult.isFailure(result);
  return {
    id: "running",
    title: m(botsMessages.runRunning),
    summary: m(botsMessages.runningSummary),
    badgeCount: count,
    sourceLabel: m(botsMessages.builtIn),
    tone: failed ? "attention" : "neutral",
    order: 100,
    defaultCollapsed: !failed,
    render: ({ openThread }) => (
      <>
        {failed && <p role="alert">{m(botsMessages.loadRunsFailed)}</p>}
        {AsyncResult.isInitial(result) && <p role="status">{m(botsMessages.loading)}</p>}
        {AsyncResult.isSuccess(result) && count === 0 && (
          <p className="text-sm text-muted-foreground">{m(botsMessages.noRunning)}</p>
        )}
        <ul className="divide-y divide-border">
          {runs.map((run) => {
            const bot = byId.get(run.botId);
            const threadId = run.threadId;
            return (
              <li key={run.id}>
                <button
                  type="button"
                  onClick={() => {
                    if (run.threadState === "deleted") {
                      toastManager.add({ type: "info", title: m(botsMessages.runThreadDeleted) });
                    } else if (threadId) {
                      void navigate({
                        to: "/bots/$environmentId/$botId",
                        params: { environmentId, botId: run.botId },
                        search: { threadId },
                      });
                    } else {
                      openBotDialog("manage", {
                        environmentId,
                        botId: run.botId,
                        tab: "runs",
                        runId: run.id,
                      });
                    }
                  }}
                  className="flex w-full items-center gap-3 py-2 text-start text-sm enabled:hover:underline"
                >
                  {bot && <BotAvatar avatar={bot.avatar} activityState="working" />}
                  <span className="min-w-0 grow wrap-anywhere">{bot?.name ?? run.botId}</span>
                  <span className="text-muted-foreground">
                    {m(botRunTriggerMessage(run.trigger))}
                  </span>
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
    ),
  };
}

/** @public */
export function HomeRunning({ environmentId }: { environmentId: EnvironmentId }) {
  const running = useRunningPulseCard(environmentId);
  return <HomePulseSection environmentId={environmentId} running={running} />;
}

export function HomePulseSection({
  environmentId,
  running,
  plugins,
}: {
  environmentId: EnvironmentId;
  plugins?: PluginPulseCardsResult;
  running: HomePulseCardItem;
}) {
  const refreshRuns = useAtomRefresh(botEnvironment.runningRuns({ environmentId, input: {} }));
  const navigate = useNavigate();
  const actions: HomePulseCardActions = {
    openThread: (threadId) =>
      openPluginThread(threadId, {
        environmentId,
        navigate: (params) => navigate({ to: "/$environmentId/$threadId", params }),
      }),
    openPluginMain: openPluginMainView,
  };
  return (
    <HomePulseContainer
      cards={[running, ...(plugins?.cards ?? [])]}
      actions={actions}
      refreshing={plugins?.refreshing ?? false}
      refreshAll={() => {
        refreshRuns();
        return plugins?.refreshAll();
      }}
      renderCard={(card, context) => card.render(context)}
    />
  );
}
