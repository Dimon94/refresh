import type * as Atom from "effect/reactivity/Atom";
import { useAtomValue } from "@effect/atom-react";
import type { Bot, BotRun, BotRunOutcome, BotRunPage } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { Link } from "@tanstack/react-router";
import { useGT, useLocale, useMessages } from "gt-react";
import { ChevronRightIcon, HistoryIcon } from "lucide-react";
import { useState } from "react";

import { SettingsGroup } from "../components/settings/SettingsGroup";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../components/ui/empty";
import { Switch } from "../components/ui/switch";
import { botRunDetails, botRunSchedule, groupBotRuns } from "@t3tools/client-runtime/state/bots";
import {
  hasUnseenCompletion,
  resolveThreadRequest,
} from "@t3tools/client-runtime/state/thread-status";
import { ThreadDetailsSection } from "../components/chat/ThreadDetailsSection";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useQuietThreadShell } from "../state/entities";
import { botRunTriggerMessage, botsMessages, runStatusMessages } from "./messages";
import { botDialog, botEnvironment, closeBotDialog, openBotDialog } from "./state";

function outcomeBadgeVariant(status: BotRunOutcome["status"]) {
  if (status === "succeeded") return "success" as const;
  if (status === "running") return "info" as const;
  if (status === "errored" || status === "timed_out") return "error" as const;
  if (status === "silent_failure") return "warning" as const;
  return "secondary" as const;
}

type Props = {
  bot: Pick<Bot, "id"> & Partial<Pick<Bot, "schedules">>;
  environmentId: EnvironmentId;
};

const pageSize = 50;

export function BotRunList({ bot, environmentId }: Props) {
  const m = useMessages();
  const gt = useGT();
  const locale = useLocale();
  const dialog = useAtomValue(botDialog);
  const current =
    dialog?.botId === bot.id && dialog.environmentId === environmentId ? dialog : null;
  const focus = current?.runId;
  const filter = current?.runFilter;
  const scheduleId = current?.scheduleId;
  const [hideQuiet, setHideQuiet] = useState(false);
  const [pages, setPages] = useState<Pick<BotRunPage, "before" | "beforeId">[]>([]);
  const source = focus
    ? botEnvironment.run({ environmentId, input: { runId: focus } })
    : botEnvironment.runs({
        environmentId,
        input: {
          botId: bot.id,
          page: {
            limit: pageSize + 1,
            ...pages.at(-1),
            ...(filter && { filter }),
            ...(scheduleId && { scheduleId }),
            ...(hideQuiet && { hideQuiet: true }),
          },
        },
      });
  const runs = useAtomValue<Atom.Type<typeof source>>(source);
  const rows =
    runs._tag !== "Success"
      ? []
      : "botId" in runs.value
        ? runs.value.botId === bot.id && runs.value.id === focus
          ? [runs.value]
          : []
        : runs.value;
  const formatter = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const groups = groupBotRuns(rows.slice(0, pageSize));
  const open = (runId: BotRun["id"]) =>
    openBotDialog("manage", {
      environmentId,
      botId: bot.id,
      tab: "runs",
      runId,
      runFilter: filter,
      scheduleId,
    });
  const changeFilter = (next?: BotRunPage["filter"]) => {
    setPages([]);
    openBotDialog("manage", {
      environmentId,
      botId: bot.id,
      tab: "runs",
      runFilter: next,
      scheduleId,
    });
  };
  const schedule = bot.schedules?.find((s) => s.id === scheduleId);
  const last = rows[pageSize - 1];
  return (
    <div className="grid min-w-0 gap-3">
      {!focus && (
        <>
          {scheduleId && (
            <div className="flex min-w-0 items-center gap-2">
              <span dir="auto" className="min-w-0 flex-1 truncate text-sm">
                {schedule?.prompt ?? m(botsMessages.schedule)}
              </span>
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  setPages([]);
                  openBotDialog("manage", { environmentId, botId: bot.id, tab: "runs" });
                }}
              >{gt`All schedules`}</Button>
            </div>
          )}
          <div
            role="group"
            aria-label={m(botsMessages.runStatus)}
            className="flex flex-wrap items-center gap-1"
          >
            {([undefined, "pending", "failed", "precheck"] as const).map((value) => (
              <Button
                key={value ?? "all"}
                size="xs"
                variant={filter === value ? "secondary" : "ghost"}
                aria-pressed={filter === value}
                onClick={() => changeFilter(value)}
              >
                {value === "pending"
                  ? m(botsMessages.homeTabTriage)
                  : value === "failed"
                    ? m(botsMessages.runErrored)
                    : value === "precheck"
                      ? m(runStatusMessages.skipped_precheck)
                      : gt`All`}
              </Button>
            ))}
            <label className="ms-auto inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              {m(botsMessages.hideQuietRuns)}
              <Switch
                checked={hideQuiet}
                onCheckedChange={(v) => {
                  setHideQuiet(v);
                  setPages([]);
                }}
                aria-label={m(botsMessages.hideQuietRuns)}
              />
            </label>
          </div>
        </>
      )}
      {rows.length === 0 ? (
        <Empty size="compact">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <HistoryIcon />
            </EmptyMedia>
            <EmptyTitle>
              {m(
                runs._tag === "Initial"
                  ? botsMessages.loading
                  : runs._tag === "Failure" || focus
                    ? botsMessages.loadRunsFailed
                    : botsMessages.noRuns,
              )}
            </EmptyTitle>
          </EmptyHeader>
          {runs._tag === "Failure" && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => appAtomRegistry.refresh<Atom.Type<typeof source>>(source)}
            >
              {m(botsMessages.avatarRetry)}
            </Button>
          )}
        </Empty>
      ) : focus ? (
        <RunDetails run={rows[0]!} bot={bot} environmentId={environmentId} formatter={formatter} />
      ) : (
        <SettingsGroup className="min-w-0 overflow-hidden">
          {groups.map((group) => {
            const first = group[0]!;
            const items = group.map((run) => (
              <RunRow
                key={run.id}
                run={run}
                bot={bot}
                environmentId={environmentId}
                formatter={formatter}
                onClick={() => open(run.id)}
              />
            ));
            if (group.length === 1 || filter || hideQuiet || scheduleId) return items;
            return (
              <details key={first.id}>
                <summary className="cursor-pointer px-3 py-3 text-sm">
                  {m(runStatusMessages.skipped_precheck)} ×{group.length.toLocaleString(locale)}
                  <span className="ms-2 text-xs text-muted-foreground">
                    {formatter.formatRange(
                      new Date(group.at(-1)!.startedAt),
                      new Date(first.startedAt),
                    )}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {botRunSchedule(first, bot.schedules ?? [])?.prompt || m(botsMessages.schedule)}{" "}
                    · {botRunDetails(first, m)}
                  </span>
                </summary>
                {items}
              </details>
            );
          })}
        </SettingsGroup>
      )}
      {!focus && (pages.length > 0 || rows.length > pageSize) && (
        <div className="flex justify-between">
          <Button
            size="sm"
            variant="outline"
            disabled={!pages.length}
            onClick={() => setPages(pages.slice(0, -1))}
          >{gt`Newer`}</Button>
          <Button
            size="sm"
            variant="outline"
            disabled={rows.length <= pageSize}
            onClick={() =>
              last && setPages([...pages, { before: last.startedAt, beforeId: last.id }])
            }
          >{gt`Older`}</Button>
        </div>
      )}
    </div>
  );
}

type RowProps = Props & { run: BotRun; formatter: Intl.DateTimeFormat };

function useRunPresentation({ run, bot, environmentId }: RowProps) {
  const m = useMessages();
  const gt = useGT();
  const thread =
    run.threadState === "opened" && run.threadId ? { environmentId, threadId: run.threadId } : null;
  const shell = useQuietThreadShell(thread);
  const schedule = botRunSchedule(run, bot.schedules ?? []);
  const trigger = m(botRunTriggerMessage(run.trigger));
  const quiet =
    run.outcome.status === "succeeded" && (run.quiet || run.notificationDisposition === "quiet");
  const notification = quiet
    ? m(botsMessages.runNotificationQuiet)
    : run.notificationDisposition === "notified"
      ? m(botsMessages.runNotificationNotified)
      : run.notificationDisposition === "unread_only"
        ? m(botsMessages.runNotificationUnreadOnly)
        : null;
  const title = shell?.title?.trim() || schedule?.prompt.trim() || trigger;
  const attention =
    shell && resolveThreadRequest(shell)
      ? m(botsMessages.homeTabTriage)
      : !quiet && shell && hasUnseenCompletion(shell)
        ? gt`Unread`
        : null;
  const duration = run.endedAt
    ? formatDuration(Date.parse(run.endedAt) - Date.parse(run.startedAt), m)
    : null;
  return {
    thread,
    schedule,
    title,
    trigger,
    quiet,
    notification,
    attention,
    duration,
    details: botRunDetails(run, m),
  };
}

function RunRow(props: RowProps & { onClick: () => void }) {
  const m = useMessages();
  const { run, formatter, onClick } = props;
  const { title, trigger, quiet, attention, details, duration } = useRunPresentation(props);
  return (
    <button
      type="button"
      className="flex min-h-11 w-full min-w-0 cursor-pointer items-center gap-3 px-3 py-2.5 text-start hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      data-bot-run={run.id}
      onClick={onClick}
    >
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Badge size="sm" variant={outcomeBadgeVariant(run.outcome.status)}>
            {m(runStatusMessages[run.outcome.status])}
          </Badge>
          {attention && (
            <Badge size="sm" variant="info">
              {attention}
            </Badge>
          )}
          {quiet && (
            <span className="text-xs text-muted-foreground">
              {m(botsMessages.runNotificationQuiet)}
            </span>
          )}
          <span dir="auto" className="min-w-0 flex-1 truncate text-sm font-medium">
            {title}
          </span>
        </span>
        {details && (
          <span dir="auto" className="truncate text-sm">
            {details}
          </span>
        )}
        <span className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
          <time dateTime={run.startedAt}>{formatter.format(new Date(run.startedAt))}</time>
          {trigger !== title && <span>{trigger}</span>}
          {duration && <span>{duration}</span>}
          {run.outputCount > 0 && (
            <span>
              {m(botsMessages.runOutputs)} · {run.outputCount}
            </span>
          )}
        </span>
      </span>
      <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    </button>
  );
}

function RunDetails(props: RowProps) {
  const m = useMessages();
  const gt = useGT();
  const { run, bot, environmentId, formatter } = props;
  const { title, trigger, schedule, thread, notification, details, attention, duration } =
    useRunPresentation(props);
  const time = (value: string) => <time dateTime={value}>{formatter.format(new Date(value))}</time>;
  return (
    <SettingsGroup data-bot-run={run.id}>
      <ThreadDetailsSection
        headingId="bot-run-detail"
        title={trigger}
        actions={
          <Badge variant={outcomeBadgeVariant(run.outcome.status)}>
            {m(runStatusMessages[run.outcome.status])}
          </Badge>
        }
      >
        <div className="grid gap-3 px-2.5 pb-1 text-sm">
          {title !== trigger && (
            <p dir="auto" className="font-medium wrap-anywhere">
              {title}
            </p>
          )}
          {details && (
            <p dir="auto" className="whitespace-pre-wrap wrap-anywhere">
              {details}
            </p>
          )}
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs wrap-anywhere [&>dt]:text-muted-foreground">
            {run.trigger.kind === "schedule" && (
              <>
                <dt>{gt`Due at`}</dt>
                <dd>{time(run.trigger.dueAt)}</dd>
              </>
            )}
            <dt>{m(botsMessages.runStartedAt)}</dt>
            <dd>{time(run.startedAt)}</dd>
            {run.endedAt && (
              <>
                <dt>{gt`Finished`}</dt>
                <dd>{time(run.endedAt)}</dd>
                <dt>{m(botsMessages.runDuration)}</dt>
                <dd>{duration}</dd>
              </>
            )}
            <dt>{m(botsMessages.runOutputs)}</dt>
            <dd>{run.outputCount}</dd>
            {notification && (
              <>
                <dt>{m(botsMessages.runNotification)}</dt>
                <dd>{notification}</dd>
              </>
            )}
            {!thread && (
              <>
                <dt>{m(botsMessages.runThread)}</dt>
                <dd>
                  {m(
                    run.threadState === "deleted"
                      ? botsMessages.runThreadDeleted
                      : botsMessages.runThreadNotStarted,
                  )}
                </dd>
              </>
            )}
          </dl>
          <div className="flex flex-wrap items-center gap-2">
            {thread && (
              <Button
                size="sm"
                variant="outline"
                render={
                  <Link
                    to="/bots/$environmentId/$botId"
                    params={{ environmentId, botId: bot.id }}
                    search={{ threadId: thread.threadId }}
                    onClick={closeBotDialog}
                  />
                }
              >
                {m(botsMessages.openRunThread)}
              </Button>
            )}
            {attention && (
              <Badge size="sm" variant="info">
                {attention}
              </Badge>
            )}
            {schedule && (
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  openBotDialog("manage", {
                    environmentId,
                    botId: bot.id,
                    tab: "schedule",
                    scheduleId: schedule.id,
                  })
                }
              >
                {m(botsMessages.schedule)}
              </Button>
            )}
          </div>
        </div>
      </ThreadDetailsSection>
    </SettingsGroup>
  );
}
