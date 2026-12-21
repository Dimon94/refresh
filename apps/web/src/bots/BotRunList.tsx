import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { Bot, BotRun, BotRunOutcome, EnvironmentId } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { Link } from "@tanstack/react-router";
import { useLocale, useMessages } from "gt-react";
import { HistoryIcon } from "lucide-react";

import { SettingsGroup } from "../components/settings/SettingsGroup";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "../components/ui/empty";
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
import { botEnvironment, closeBotDialog } from "./state";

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
  const runsAtom = botEnvironment.runs({
    environmentId,
    input: { botId: bot.id, page: { limit: 50 } },
  });
  const runs = useAtomValue(runsAtom);
  const refreshRuns = useAtomRefresh(runsAtom);
  if (runs._tag !== "Success" || runs.value.length === 0) {
    return (
      <Empty size="compact">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <HistoryIcon />
          </EmptyMedia>
          <EmptyTitle>
            {runs._tag === "Failure" ? (
              <span role="alert" className="text-destructive-foreground">
                {m(botsMessages.loadRunsFailed)}
              </span>
            ) : (
              m(runs._tag === "Initial" ? botsMessages.loading : botsMessages.noRuns)
            )}
          </EmptyTitle>
        </EmptyHeader>
        {runs._tag === "Failure" ? (
          <EmptyContent>
            <Button type="button" size="xs" variant="outline" onClick={refreshRuns}>
              {m(botsMessages.avatarRetry)}
            </Button>
          </EmptyContent>
        ) : null}
      </Empty>
    );
  }
  const formatter = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  return (
    <SettingsGroup divided={false} className="overflow-hidden">
      <Table>
        <TableHeader>
          <TableRow>
            {[
              botsMessages.runStartedAt,
              botsMessages.runStatus,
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
          {runs.value.map((run) => (
            <RunRow key={run.id} run={run} environmentId={environmentId} formatter={formatter} />
          ))}
        </TableBody>
      </Table>
    </SettingsGroup>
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
