import type * as Atom from "effect/reactivity/Atom";
import { useAtomValue } from "@effect/atom-react";
import type { Bot, BotRun, BotRunOutcome } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { Link } from "@tanstack/react-router";
import { useGT, useLocale, useMessages } from "gt-react";
import { ChevronLeftIcon, HistoryIcon } from "lucide-react";
import { useState } from "react";

import { SettingsGroup } from "../components/settings/SettingsGroup";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../components/ui/empty";
import { Switch } from "../components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table";
import { useQuietThreadShell } from "../state/entities";
import { botsMessages, runStatusMessages } from "./messages";
import { botDialog, botEnvironment, closeBotDialog, openBotDialog } from "./state";

function outcomeBadgeVariant(status: BotRunOutcome["status"]) {
  if (status === "succeeded") return "success" as const;
  if (status === "running") return "info" as const;
  if (status === "errored" || status === "timed_out") return "error" as const;
  if (status === "silent_failure") return "warning" as const;
  return "secondary" as const;
}

export function BotRunList({
  bot,
  environmentId,
}: {
  bot: Pick<Bot, "id">;
  environmentId: EnvironmentId;
}) {
  const m = useMessages();
  const locale = useLocale();
  const gt = useGT();
  const [hideQuiet, setHideQuiet] = useState(false);
  const dialog = useAtomValue(botDialog);
  const focus =
    dialog?.botId === bot.id && dialog.environmentId === environmentId ? dialog.runId : undefined;
  const source = focus
    ? botEnvironment.run({ environmentId, input: { runId: focus } })
    : botEnvironment.runs({ environmentId, input: { botId: bot.id, page: { limit: 50 } } });
  const runs = useAtomValue<Atom.Type<typeof source>>(source);
  const rows =
    runs._tag !== "Success"
      ? []
      : "botId" in runs.value
        ? runs.value.botId === bot.id
          ? [runs.value]
          : []
        : runs.value;
  if (rows.length === 0) {
    return (
      <Empty size="compact">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <HistoryIcon />
          </EmptyMedia>
          <EmptyTitle>
            {m(
              runs._tag === "Failure"
                ? botsMessages.loadRunsFailed
                : runs._tag === "Initial"
                  ? botsMessages.loading
                  : botsMessages.noRuns,
            )}
          </EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  }
  const formatter = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const quietCount = rows.filter(
    (run) => run.quiet === true || run.notificationDisposition === "quiet",
  ).length;
  const visibleRuns =
    !focus && hideQuiet
      ? rows.filter((run) => run.quiet !== true && run.notificationDisposition !== "quiet")
      : rows;
  return (
    <div className="grid gap-2">
      {focus ? (
        <Button
          className="justify-self-start"
          variant="ghost"
          size="sm"
          onClick={() => openBotDialog("manage", { environmentId, botId: bot.id, tab: "runs" })}
        >
          <ChevronLeftIcon />
          {gt`Run history`}
        </Button>
      ) : quietCount > 0 ? (
        <div className="flex items-center justify-end gap-2 px-1">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-muted-foreground">
            <span>{m(botsMessages.hideQuietRuns)}</span>
            <Switch
              checked={hideQuiet}
              onCheckedChange={setHideQuiet}
              aria-label={m(botsMessages.hideQuietRuns)}
            />
          </label>
        </div>
      ) : null}
      <SettingsGroup divided={false} className="overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              {[
                botsMessages.runStartedAt,
                botsMessages.runStatus,
                botsMessages.runNotification,
                botsMessages.runDuration,
                botsMessages.runOutputs,
                botsMessages.runThread,
                botsMessages.runDetails,
              ].map((heading) => (
                <TableHead key={heading}>{m(heading)}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {visibleRuns.map((run) => (
              <RunRow key={run.id} run={run} environmentId={environmentId} formatter={formatter} />
            ))}
          </TableBody>
        </Table>
      </SettingsGroup>
    </div>
  );
}

function RunRow({
  run,
  environmentId,
  formatter,
}: {
  run: BotRun;
  environmentId: EnvironmentId;
  formatter: Intl.DateTimeFormat;
}) {
  const m = useMessages();
  const thread =
    run.threadState === "opened" && run.threadId ? { environmentId, threadId: run.threadId } : null;
  const shell = useQuietThreadShell(thread);
  const { outcome } = run;
  const details =
    "reason" in outcome ? outcome.reason : outcome.status === "succeeded" ? outcome.summary : null;
  return (
    <TableRow data-bot-run={run.id}>
      <TableCell className="whitespace-nowrap">
        <time dateTime={run.startedAt}>{formatter.format(new Date(run.startedAt))}</time>
      </TableCell>
      <TableCell>
        <Badge variant={outcomeBadgeVariant(outcome.status)} size="sm">
          {m(runStatusMessages[outcome.status])}
        </Badge>
      </TableCell>
      <TableCell className="whitespace-nowrap">
        {run.notificationDisposition === "quiet" || run.quiet === true ? (
          <Badge variant="secondary" size="sm">
            {m(botsMessages.runNotificationQuiet)}
          </Badge>
        ) : run.notificationDisposition === "notified" ? (
          <span className="text-muted-foreground">{m(botsMessages.runNotificationNotified)}</span>
        ) : run.notificationDisposition === "unread_only" ? (
          <span className="text-muted-foreground">{m(botsMessages.runNotificationUnreadOnly)}</span>
        ) : (
          <span className="text-muted-foreground">-</span>
        )}
      </TableCell>
      <TableCell className="whitespace-nowrap">
        <span className="tabular-nums">
          {run.endedAt === null
            ? null
            : formatDuration(Date.parse(run.endedAt) - Date.parse(run.startedAt), m)}
        </span>
      </TableCell>
      <TableCell>
        <span className="tabular-nums">{run.outputCount}</span>
      </TableCell>
      <TableCell>
        {thread ? (
          <div className="grid gap-1">
            {shell?.title ? <p className="wrap-anywhere">{shell.title}</p> : null}
            <div>
              <Button
                size="xs"
                variant="outline"
                render={
                  <Link to="/$environmentId/$threadId" params={thread} onClick={closeBotDialog} />
                }
              >
                {m(botsMessages.openRunThread)}
              </Button>
            </div>
          </div>
        ) : (
          <span className="text-muted-foreground">
            {m(
              run.threadState === "deleted"
                ? botsMessages.runThreadDeleted
                : botsMessages.runThreadNotStarted,
            )}
          </span>
        )}
      </TableCell>
      <TableCell className="max-w-48 wrap-anywhere">
        <span className="text-muted-foreground">{details}</span>
      </TableCell>
    </TableRow>
  );
}
