import type { BotMention } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { part, plural, useGT, useMessages } from "gt-react";
import { use, useState } from "react";
import { BotAvatar } from "../../bots/BotAvatar";
import { botEnvironment, useOpenBotConversation } from "../../bots/state";
import { useEnvironmentConnection } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
import { ContextChip, ContextChipLabel } from "../ContextChip";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { TimelineRowCtx } from "./timelineRowContext";

const LONG_REPLY_CHARS = 1_200;
const LONG_REPLY_LINES = 14;

const isLongReply = (text: string) =>
  text.length > LONG_REPLY_CHARS || text.split("\n").length > LONG_REPLY_LINES;

export function BotMentionTimelineRow({ mention }: { mention: BotMention }) {
  return (
    <div className="flex min-w-0 flex-col gap-3 pb-4" data-bot-mention-status={mention.status}>
      <div className="flex flex-col items-end">
        <div
          className="relative min-w-0 max-w-[80%] whitespace-pre-wrap rounded-2xl bg-message px-3 py-2 text-sm text-message-foreground [overflow-wrap:anywhere] [&_[data-slot=context-chip]]:[--context-chip-message-ink:var(--context-chip-message)]"
          data-user-message-bubble=""
        >
          <ContextChip kind="mention">
            <BotAvatar avatar={mention.botAvatar} small />
            <ContextChipLabel>{mention.botName}</ContextChipLabel>
          </ContextChip>{" "}
          {mention.instruction}
        </div>
      </div>
      <BotMentionReply mention={mention} />
    </div>
  );
}

function BotMentionReply({ mention }: { mention: BotMention }) {
  const ctx = use(TimelineRowCtx);
  const m = useMessages();
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4">
      <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <BotAvatar avatar={mention.botAvatar} small />
        <span className="truncate">{mention.botName}</span>
        {mention.status === "completed" && mention.completedAt !== null ? (
          <SharedTooltipTrigger
            render={<time className="shrink-0 tabular-nums" dateTime={mention.completedAt} />}
            label={formatChatTimestampTooltip(mention.completedAt, ctx.timestampFormat, m)}
          >
            {formatDayAwareTimestamp(
              mention.completedAt,
              ctx.timestampFormat,
              undefined,
              undefined,
              m,
            )}
          </SharedTooltipTrigger>
        ) : null}
      </div>
      {mention.status === "completed" ? (
        <CompletedReply mention={mention} />
      ) : mention.status === "failed" ? (
        <FailedReply mention={mention} />
      ) : (
        <PendingReply mention={mention} />
      )}
    </div>
  );
}

function PendingReply({ mention }: { mention: BotMention }) {
  const gt = useGT();
  const ctx = use(TimelineRowCtx);
  const { isReady, connection } = useEnvironmentConnection(ctx.activeThreadEnvironmentId);
  const offline = isReady && connection !== null && connection.phase !== "connected";
  const name = mention.botName;
  return (
    <div className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground" role="status">
      {!offline && mention.status === "running" ? <Spinner className="size-3.5 shrink-0" /> : null}
      <span className="min-w-0">
        {offline
          ? gt`Connection lost. The reply will appear here when you're back online.`
          : mention.status === "queued"
            ? gt`${{ name }} is finishing another task. Yours is next.`
            : gt`${{ name }} is working on it…`}
      </span>
    </div>
  );
}

function CompletedReply({ mention }: { mention: BotMention }) {
  const gt = useGT();
  const ctx = use(TimelineRowCtx);
  const { openThread } = useOpenBotConversation(ctx.activeThreadEnvironmentId);
  const [expanded, setExpanded] = useState(false);
  const [contextShown, setContextShown] = useState(false);
  const text = mention.replyText ?? "";
  const long = isLongReply(text);
  const count = mention.contextMessageCount;
  const name = mention.botName;
  const dmThreadId = mention.dmThreadId;
  return (
    <>
      <div className={long && !expanded ? "max-h-52 overflow-hidden" : undefined}>
        <ChatMarkdown
          text={text}
          cwd={ctx.markdownCwd}
          threadRef={ctx.threadRef ?? undefined}
          environmentId={ctx.activeThreadEnvironmentId}
        />
      </div>
      {long ? (
        <div className="flex">
          <Button
            size="xs"
            variant="ghost-muted"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? gt`Show less` : gt`Show more`}
          </Button>
        </div>
      ) : null}
      {contextShown ? (
        <p className="text-xs text-muted-foreground">
          {count === 0
            ? gt`Only your message. This thread had no earlier messages.`
            : mention.contextTruncated
              ? gt`${plural({ count }, { one: "The last message in this thread. Long messages were shortened.", other: part`The last ${{ count }} messages in this thread. Long messages were shortened.` })}`
              : gt`${plural({ count }, { one: "The last message in this thread.", other: part`The last ${{ count }} messages in this thread.` })}`}
        </p>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        <Button
          size="xs"
          variant="ghost-muted"
          aria-expanded={contextShown}
          onClick={() => setContextShown(!contextShown)}
        >
          {gt`What the bot saw`}
        </Button>
        {dmThreadId === null ? null : (
          <Button
            size="xs"
            variant="ghost-muted"
            onClick={() => void openThread(mention.botId, dmThreadId)}
          >
            {gt`Open chat with ${{ name }}`}
          </Button>
        )}
      </div>
    </>
  );
}

function FailedReply({ mention }: { mention: BotMention }) {
  const gt = useGT();
  const ctx = use(TimelineRowCtx);
  const retry = useAtomCommand(botEnvironment.mentions.retry);
  const [retrying, setRetrying] = useState(false);
  const name = mention.botName;
  const code = mention.errorCode ?? "unknown";
  const retryMention = async () => {
    setRetrying(true);
    await retry({
      environmentId: ctx.activeThreadEnvironmentId,
      input: { mentionId: mention.id, attempt: mention.attempt + 1 },
    });
    setRetrying(false);
  };
  return (
    <>
      <p role="alert" className="text-sm text-foreground">
        {code === "usage_limit"
          ? gt`${{ name }} has reached its usage limit. Try again later, or ask another bot.`
          : code === "bot_disabled"
            ? gt`${{ name }} is turned off. Turn it on in Settings, then try again.`
            : code === "bot_deleted"
              ? gt`${{ name }} was deleted, so it can't reply. You can ask another bot instead.`
              : code === "interrupted"
                ? gt`${{ name }} was stopped before it finished. Try again.`
                : gt`${{ name }} couldn't reply. Try again.`}
      </p>
      {code === "bot_deleted" ? null : (
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          {code === "bot_disabled" ? (
            <Button size="xs" variant="outline" render={<Link to="/settings/bots" />}>
              {gt`Open settings`}
            </Button>
          ) : null}
          <Button
            size="xs"
            variant={code === "bot_disabled" ? "ghost-muted" : "outline"}
            disabled={retrying || !ctx.canOperateThread}
            onClick={() => void retryMention()}
          >
            {gt`Try again`}
          </Button>
        </div>
      )}
    </>
  );
}
