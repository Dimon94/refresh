import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  projectBotPresence,
  type BotPresenceEntry,
  type BotPresenceThreadShell,
} from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  BotGroupId,
  BotId,
  EnvironmentId,
  type Bot,
  type BotGroup,
  type BotGroupMessage,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { useLocale, useMessages } from "gt-react";
import {
  ArchiveIcon,
  AtSignIcon,
  CircleAlertIcon,
  RotateCcwIcon,
  SendIcon,
  ShieldAlertIcon,
  SquareIcon,
  TerminalIcon,
  UsersIcon,
} from "lucide-react";
import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";

import { Button } from "../components/ui/button";
import { SidebarInset } from "../components/ui/sidebar";
import { toastManager } from "../components/ui/toast";
import { useQuietThreadShells } from "../state/entities";
import { useAtomCommand } from "../state/use-atom-command";
import { cn } from "~/lib/utils";
import { BotAvatar } from "./BotAvatar";
import { botsMessages } from "./messages";
import { botEnvironment, openBotGroupDialog } from "./state";

function formatShortTime(iso: string, locale: string): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "";
  return new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(parsed));
}

export function BotGroupWorkbench({
  environmentId,
  groupId,
}: {
  environmentId: EnvironmentId;
  groupId: BotGroupId;
}) {
  const m = useMessages();
  const roomResult = useAtomValue(
    botEnvironment.groups.room({ environmentId, input: { groupId } }),
  );
  const botsResult = useAtomValue(botEnvironment.list({ environmentId, input: {} }));
  const runningRunsResult = useAtomValue(botEnvironment.runningRuns({ environmentId, input: {} }));
  const allShells = useQuietThreadShells();
  const envShells = allShells.filter((shell) => shell.environmentId === environmentId);

  if (roomResult._tag === "Initial" || botsResult._tag === "Initial") {
    return (
      <SidebarInset className="flex min-h-0 flex-1 items-center justify-center">
        <p className="text-sm text-muted-foreground">{m(botsMessages.groupLoading)}</p>
      </SidebarInset>
    );
  }
  if (roomResult._tag === "Failure" || botsResult._tag === "Failure") {
    return (
      <SidebarInset className="flex min-h-0 flex-1 items-center justify-center">
        <p className="text-sm text-destructive">{m(botsMessages.groupLoadFailed)}</p>
      </SidebarInset>
    );
  }
  const snapshot = roomResult.value;
  if (snapshot === null) {
    return (
      <SidebarInset className="flex min-h-0 flex-1 items-center justify-center">
        <p className="text-sm text-muted-foreground">{m(botsMessages.groupNotFound)}</p>
      </SidebarInset>
    );
  }

  const bots = botsResult.value;
  const runningRuns = runningRunsResult._tag === "Success" ? runningRunsResult.value : undefined;
  const presence = projectBotPresence({
    bots,
    shells: envShells as unknown as ReadonlyArray<BotPresenceThreadShell>,
    ...(runningRuns ? { runningRuns } : {}),
  });

  return (
    <BotGroupWorkbenchView
      environmentId={environmentId}
      group={snapshot.group}
      messages={snapshot.messages}
      bots={bots}
      presenceByBotId={presence.byBotId}
    />
  );
}

function BotGroupWorkbenchView({
  environmentId,
  group,
  messages,
  bots,
  presenceByBotId,
}: {
  environmentId: EnvironmentId;
  group: BotGroup;
  messages: ReadonlyArray<BotGroupMessage>;
  bots: ReadonlyArray<Bot>;
  presenceByBotId: ReadonlyMap<BotId, BotPresenceEntry>;
}) {
  const m = useMessages();
  const locale = useLocale();
  const navigate = useNavigate();

  const sendMessage = useAtomCommand(botEnvironment.groups.sendMessage);
  const cancelQueue = useAtomCommand(botEnvironment.groups.cancelQueue);
  const clearContext = useAtomCommand(botEnvironment.groups.clearContext);
  const archiveGroup = useAtomCommand(botEnvironment.groups.archive);
  const unarchiveGroup = useAtomCommand(botEnvironment.groups.unarchive);

  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState("");
  const [mentionIndex, setMentionIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const botById = new Map(bots.map((bot) => [bot.id, bot]));
  const memberBots = group.memberBotIds
    .map((id) => botById.get(id))
    .filter((bot): bot is Bot => bot !== undefined);
  const enabledMemberBots = memberBots.filter((bot) => bot.status === "enabled");

  const mentionOptions: ReadonlyArray<
    | { readonly kind: "bot"; readonly bot: Bot; readonly token: string }
    | { readonly kind: "all"; readonly token: string }
  > = [
    ...enabledMemberBots
      .filter((bot) => bot.name.toLowerCase().includes(mentionQuery.trim().toLowerCase()))
      .map((bot) => ({ kind: "bot" as const, bot, token: `@${bot.name}` })),
    ...("all".includes(mentionQuery.trim().toLowerCase())
      ? [{ kind: "all" as const, token: "@all" }]
      : []),
  ];

  const safeMentionIndex =
    mentionOptions.length === 0 ? 0 : Math.min(mentionIndex, mentionOptions.length - 1);

  const insertMentionToken = (token: string) => {
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? draft.length;
    const before = draft.slice(0, cursor);
    const after = draft.slice(cursor);
    const match = /(^|\s)@([^\s]*)$/.exec(before);
    const nextText = match
      ? `${before.slice(0, match.index + match[1]!.length)}${token} ${after}`
      : `${before}${before.length > 0 && !before.endsWith(" ") ? " " : ""}${token} ${after}`;
    setDraft(nextText);
    setMentionOpen(false);
    setMentionQuery("");
    setMentionIndex(0);
    el?.focus();
  };

  const handleDraftChange = (value: string, cursorPos: number) => {
    setDraft(value);
    const before = value.slice(0, cursorPos);
    const match = /(?:^|\s)@([^\s]*)$/.exec(before);
    if (match) {
      setMentionOpen(true);
      setMentionQuery(match[1] ?? "");
      setMentionIndex(0);
    } else {
      setMentionOpen(false);
      setMentionQuery("");
    }
  };

  const handleSend = async (event?: FormEvent) => {
    event?.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed || sending || group.status === "archived") return;
    setSending(true);
    const result = await sendMessage({
      environmentId,
      input: { groupId: group.id, text: trimmed },
    });
    setSending(false);
    if (!AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "error",
        title: m(botsMessages.groupSendFailed),
        description: thrownErrorMessage(squashAtomCommandFailure(result), m),
      });
      return;
    }
    setDraft("");
    setMentionOpen(false);
    setMentionQuery("");
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionOpen && mentionOptions.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setMentionIndex((prev) => (prev + 1) % mentionOptions.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setMentionIndex((prev) => (prev - 1 + mentionOptions.length) % mentionOptions.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const picked = mentionOptions[safeMentionIndex];
        if (picked) insertMentionToken(picked.token);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setMentionOpen(false);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void handleSend();
    }
  };

  const handleCancelQueue = async () => {
    const result = await cancelQueue({ environmentId, input: { groupId: group.id } });
    if (!AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "error",
        title: m(botsMessages.groupQueueCancelFailed),
        description: thrownErrorMessage(squashAtomCommandFailure(result), m),
      });
    }
  };

  const handleClearContext = async () => {
    const result = await clearContext({ environmentId, input: { groupId: group.id } });
    if (!AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "error",
        title: m(botsMessages.groupResetContextFailed),
        description: thrownErrorMessage(squashAtomCommandFailure(result), m),
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: m(botsMessages.groupResetContextSuccess),
    });
  };

  const handleArchiveToggle = async () => {
    if (group.status === "archived") {
      const result = await unarchiveGroup({ environmentId, input: { groupId: group.id } });
      if (!AsyncResult.isSuccess(result)) {
        toastManager.add({
          type: "error",
          title: m(botsMessages.groupRestoreFailed),
          description: thrownErrorMessage(squashAtomCommandFailure(result), m),
        });
      }
      return;
    }
    const result = await archiveGroup({ environmentId, input: { groupId: group.id } });
    if (!AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "error",
        title: m(botsMessages.groupArchiveFailed),
        description: thrownErrorMessage(squashAtomCommandFailure(result), m),
      });
    }
  };

  const waitingMembers = group.members
    .map((member) => {
      const bot = botById.get(member.botId);
      const entry = presenceByBotId.get(member.botId);
      if (
        bot &&
        entry?.bucket === "todo" &&
        entry.todoKind === "waiting" &&
        member.threadId !== null &&
        entry.threadId === member.threadId
      ) {
        return { bot, threadId: member.threadId };
      }
      return null;
    })
    .filter(
      (
        item,
      ): item is { bot: Bot; threadId: NonNullable<BotGroup["members"][number]["threadId"]> } =>
        item !== null,
    );

  const hasQueue = group.activeTurn !== null || group.pendingQueue.length > 0;

  return (
    <SidebarInset
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      data-bot-group-workbench={group.id}
    >
      {/* Room Header */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border/70 px-4 py-2.5">
        <div className="min-w-0">
          <h1 className="truncate text-sm font-semibold text-foreground">{group.name}</h1>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {memberBots.map((bot) => {
            const entry = presenceByBotId.get(bot.id);
            const member = group.members.find((candidate) => candidate.botId === bot.id);
            const isRunning = entry?.bucket === "running";
            const isWaiting = entry?.bucket === "todo" && entry.todoKind === "waiting";
            const isError = entry?.bucket === "todo" && entry.todoKind === "error";
            const phaseText = isWaiting
              ? m(botsMessages.triageWaitingLabel)
              : isError
                ? entry.activityLabel || m(botsMessages.triageErrorLabel)
                : isRunning
                  ? entry.activityLabel ||
                    (entry.activityPhase === "tool"
                      ? m(botsMessages.dockRunningPhaseTool)
                      : m(botsMessages.dockRunningPhaseThinking))
                  : m(botsMessages.dockIdleLabel);
            return (
              <button
                key={bot.id}
                type="button"
                onClick={() =>
                  void navigate({
                    to: "/bots/$environmentId/$botId",
                    params: { environmentId, botId: bot.id },
                    search: member?.threadId ? { threadId: member.threadId } : {},
                  })
                }
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs transition-colors hover:bg-accent/60",
                  isWaiting
                    ? "border-warning/50 bg-warning/10 text-foreground"
                    : isError
                      ? "border-destructive/50 bg-destructive/10 text-foreground"
                      : isRunning
                        ? "border-primary/40 bg-primary/10 text-foreground"
                        : "border-border/60 bg-muted/30 text-muted-foreground",
                )}
              >
                <BotAvatar avatar={bot.avatar} small />
                <span className="max-w-24 truncate font-medium text-foreground">{bot.name}</span>
                {isRunning && entry.activityPhase === "tool" && (
                  <TerminalIcon className="size-3 shrink-0 text-primary" />
                )}
                {isWaiting && <ShieldAlertIcon className="size-3 shrink-0 text-warning" />}
                {isError && <CircleAlertIcon className="size-3 shrink-0 text-destructive" />}
                <span className="max-w-28 truncate text-2xs opacity-80">{phaseText}</span>
              </button>
            );
          })}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => openBotGroupDialog({ mode: "manage", groupId: group.id, environmentId })}
          >
            <UsersIcon className="size-3.5" />
            <span>{m(botsMessages.groupMembersLabel)}</span>
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => void handleClearContext()}
          >
            <RotateCcwIcon className="size-3.5" />
            <span>{m(botsMessages.groupResetContext)}</span>
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => void handleArchiveToggle()}
          >
            <ArchiveIcon className="size-3.5" />
            <span>
              {group.status === "archived"
                ? m(botsMessages.groupRestoreAction)
                : m(botsMessages.groupArchiveAction)}
            </span>
          </Button>
        </div>
      </header>

      {/* Archived Banner */}
      {group.status === "archived" && (
        <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/40 px-4 py-2 text-xs text-muted-foreground">
          <span>{m(botsMessages.groupArchivedBanner)}</span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => void handleArchiveToggle()}
          >
            {m(botsMessages.groupRestoreAction)}
          </Button>
        </div>
      )}

      {/* Live Ordered @mention Turn Queue Banner */}
      {hasQueue && (
        <div
          className="flex flex-wrap items-center gap-2 border-b border-primary/25 bg-primary/5 px-4 py-2 text-xs"
          data-group-turn-queue
        >
          <span className="font-medium text-foreground">{m(botsMessages.groupQueueLabel)}:</span>
          {group.activeTurn && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/40 bg-primary/10 px-2.5 py-0.5 text-foreground">
              <span>1. {botById.get(group.activeTurn.botId)?.name ?? group.activeTurn.botId}</span>
              <span className="text-muted-foreground">· {m(botsMessages.groupQueueRunning)}</span>
            </span>
          )}
          {group.pendingQueue.map((turn, idx) => (
            <span
              key={turn.id}
              className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-muted/40 px-2.5 py-0.5 text-muted-foreground"
            >
              <span>
                {(group.activeTurn ? 2 : 1) + idx}. {botById.get(turn.botId)?.name ?? turn.botId}
              </span>
              <span>· {m(botsMessages.groupQueueQueued)}</span>
            </span>
          ))}
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="ml-auto"
            onClick={() => void handleCancelQueue()}
          >
            <SquareIcon className="size-3" />
            <span>{m(botsMessages.groupQueueStop)}</span>
          </Button>
        </div>
      )}

      {/* Inline Approval Alert when any Member Bot is Waiting on its Group Session */}
      {waitingMembers.length > 0 && (
        <div className="space-y-1.5 border-b border-warning/30 bg-warning/10 px-4 py-2">
          {waitingMembers.map(({ bot, threadId }) => (
            <div key={bot.id} className="flex items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 text-foreground">
                <ShieldAlertIcon className="size-3.5 shrink-0 text-warning" />
                <span className="font-medium">{bot.name}</span>
                <span className="text-muted-foreground">
                  {m(botsMessages.groupApprovalRequired)}
                </span>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() =>
                  void navigate({
                    to: "/bots/$environmentId/$botId",
                    params: { environmentId, botId: bot.id },
                    search: { threadId },
                  })
                }
              >
                {m(botsMessages.groupReviewApproval)}
              </Button>
            </div>
          ))}
        </div>
      )}

      {/* Shared Room Timeline */}
      <section className="scrollbar-gutter-both flex-1 overflow-y-auto px-4 py-4">
        {messages.length === 0 ? (
          <div className="mx-auto flex max-w-md flex-col items-center justify-center py-16 text-center">
            <div className="mb-3 flex items-center -space-x-2">
              {memberBots.slice(0, 4).map((bot) => (
                <BotAvatar key={bot.id} avatar={bot.avatar} />
              ))}
            </div>
            <h2 className="text-sm font-medium text-foreground">
              {m(botsMessages.groupEmptyTitle)}
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">
              {m(botsMessages.groupEmptyDescription)}
            </p>
          </div>
        ) : (
          <div className="mx-auto flex max-w-3xl flex-col gap-3">
            {messages.map((message) => {
              const isUser = message.sender.kind === "user";
              const senderBot =
                message.sender.kind === "bot" ? botById.get(message.sender.botId) : undefined;
              return (
                <article
                  key={message.id}
                  className={cn("flex gap-2.5", isUser ? "justify-end" : "justify-start")}
                >
                  {!isUser && senderBot && (
                    <div className="mt-0.5 shrink-0">
                      <BotAvatar avatar={senderBot.avatar} small />
                    </div>
                  )}
                  <div
                    className={cn(
                      "max-w-[82%] rounded-xl border px-3.5 py-2.5 text-sm",
                      isUser
                        ? "border-primary/30 bg-primary/10 text-foreground"
                        : "border-border/70 bg-card text-foreground",
                    )}
                  >
                    <div className="mb-1 flex items-center gap-2 text-2xs text-muted-foreground">
                      <span className="font-medium text-foreground">
                        {isUser
                          ? m(botsMessages.groupSenderYou)
                          : (senderBot?.name ??
                            (message.sender.kind === "bot"
                              ? message.sender.botId
                              : m(botsMessages.groupSenderBot)))}
                      </span>
                      <span>{formatShortTime(message.createdAt, locale)}</span>
                      {message.sender.kind === "bot" && message.sender.threadId && (
                        <button
                          type="button"
                          className="ml-auto text-2xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                          onClick={() => {
                            if (message.sender.kind !== "bot" || !message.sender.threadId) return;
                            void navigate({
                              to: "/bots/$environmentId/$botId",
                              params: { environmentId, botId: message.sender.botId },
                              search: { threadId: message.sender.threadId },
                            });
                          }}
                        >
                          {m(botsMessages.groupInspectSession)}
                        </button>
                      )}
                    </div>
                    <div className="whitespace-pre-wrap break-words leading-relaxed">
                      {message.text}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Composer with @mention Autocomplete */}
      <footer className="relative border-t border-border/70 px-4 py-3">
        {mentionOpen && mentionOptions.length > 0 && (
          <div
            role="listbox"
            aria-label={m(botsMessages.groupMentionPickerTitle)}
            className="absolute bottom-full left-4 z-20 mb-2 w-72 rounded-lg border border-border bg-popover p-1.5 shadow-lg"
          >
            <div className="border-b border-border/60 px-2 pb-1.5 pt-0.5 text-2xs text-muted-foreground">
              {m(botsMessages.groupMentionPickerTitle)}
            </div>
            <div className="mt-1 space-y-0.5">
              {mentionOptions.map((option, idx) => (
                <button
                  key={option.kind === "all" ? "@all" : option.bot.id}
                  type="button"
                  role="option"
                  aria-selected={idx === safeMentionIndex}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    insertMentionToken(option.token);
                  }}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs",
                    idx === safeMentionIndex
                      ? "bg-accent text-accent-foreground"
                      : "hover:bg-accent/50",
                  )}
                >
                  {option.kind === "bot" ? (
                    <>
                      <BotAvatar avatar={option.bot.avatar} small />
                      <span className="truncate font-medium">@{option.bot.name}</span>
                    </>
                  ) : (
                    <>
                      <AtSignIcon className="size-4 shrink-0 text-primary" />
                      <div className="min-w-0">
                        <div className="font-medium">@all</div>
                        <div className="truncate text-2xs text-muted-foreground">
                          {m(botsMessages.groupMentionAllLabel)}
                        </div>
                      </div>
                    </>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="mb-2 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
          <span>{m(botsMessages.groupMentionHint)}</span>
          {enabledMemberBots.map((bot) => (
            <button
              key={bot.id}
              type="button"
              disabled={group.status === "archived"}
              onClick={() => insertMentionToken(`@${bot.name}`)}
              className="rounded-full border border-border/70 bg-muted/40 px-2 py-0.5 text-2xs text-foreground hover:bg-accent disabled:opacity-50"
            >
              @{bot.name}
            </button>
          ))}
          {enabledMemberBots.length > 1 && (
            <button
              type="button"
              disabled={group.status === "archived"}
              onClick={() => insertMentionToken("@all")}
              className="rounded-full border border-border/70 bg-muted/40 px-2 py-0.5 text-2xs text-foreground hover:bg-accent disabled:opacity-50"
            >
              @all
            </button>
          )}
        </div>

        <form onSubmit={(event) => void handleSend(event)} className="flex items-end gap-2">
          <textarea
            ref={textareaRef}
            rows={2}
            value={draft}
            disabled={group.status === "archived" || sending}
            onChange={(event) => handleDraftChange(event.target.value, event.target.selectionStart)}
            onKeyDown={handleComposerKeyDown}
            placeholder={m(botsMessages.groupComposerPlaceholder)}
            className="min-h-[42px] flex-1 resize-none rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus:border-ring disabled:opacity-50"
          />
          <Button
            type="submit"
            disabled={sending || group.status === "archived" || draft.trim().length === 0}
          >
            <SendIcon className="size-3.5" />
            <span>{m(botsMessages.send)}</span>
          </Button>
        </form>
      </footer>
    </SidebarInset>
  );
}
