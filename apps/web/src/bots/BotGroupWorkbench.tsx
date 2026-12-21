import ChatView from "../components/ChatView";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import {
  Dialog,
  DialogPopup,
  DialogTitle,
  DialogHeader,
  DialogFooter,
  DialogDescription,
} from "../components/ui/dialog";
import { isClearComposerCommand } from "@t3tools/shared/composerTrigger";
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
  type ThreadId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { useGT, useLocale, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  BotIcon,
  ChevronDownIcon,
  PanelRightIcon,
  PlusIcon,
  RefreshCwIcon,
  XIcon,
  AtSignIcon,
  CircleAlertIcon,
  SendIcon,
  ShieldAlertIcon,
  SquareIcon,
  TerminalIcon,
} from "lucide-react";
import { useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";

import { RecoveryState } from "../components/RecoveryState";
import { Button } from "../components/ui/button";
import { SidebarInset } from "../components/ui/sidebar";
import { toastManager } from "../components/ui/toast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useQuietThreadShells } from "../state/entities";
import { useAtomCommand } from "../state/use-atom-command";
import { cn } from "~/lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";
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
        <RecoveryState
          tone="destructive"
          title={m(botsMessages.groupLoadFailed)}
          description={m(botsMessages.groupLoadFailedDescription)}
          primaryAction={
            <Button
              size="sm"
              onClick={() => {
                if (roomResult._tag === "Failure") {
                  appAtomRegistry.refresh(
                    botEnvironment.groups.room({ environmentId, input: { groupId } }),
                  );
                }
                if (botsResult._tag === "Failure") {
                  appAtomRegistry.refresh(botEnvironment.list({ environmentId, input: {} }));
                }
              }}
            >
              <RefreshCwIcon />
              {m(botsMessages.retry)}
            </Button>
          }
          secondaryAction={
            <Button size="sm" variant="outline" render={<Link to="/" />}>
              {m(botsMessages.backToHome)}
            </Button>
          }
        />
      </SidebarInset>
    );
  }
  const snapshot = roomResult.value;
  if (snapshot === null) {
    return (
      <SidebarInset className="flex min-h-0 flex-1 items-center justify-center">
        <RecoveryState
          tone="neutral"
          icon={<BotIcon />}
          title={m(botsMessages.groupNotFound)}
          description={m(botsMessages.groupNotFoundDescription)}
          primaryAction={
            <Button size="sm" render={<Link to="/settings/bots" />}>
              {m(botsMessages.botSettings)}
            </Button>
          }
          secondaryAction={
            <Button size="sm" variant="outline" render={<Link to="/" />}>
              {m(botsMessages.backToHome)}
            </Button>
          }
        />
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
      key={JSON.stringify([environmentId, groupId])}
      environmentId={environmentId}
      group={snapshot.group}
      messages={snapshot.messages}
      bots={bots}
      shells={envShells}
      presenceByBotId={presence.byBotId}
    />
  );
}

function BotGroupWorkbenchView({
  environmentId,
  group,
  messages,
  bots,
  shells,
  presenceByBotId,
}: {
  environmentId: EnvironmentId;
  group: BotGroup;
  messages: ReadonlyArray<BotGroupMessage>;
  bots: ReadonlyArray<Bot>;
  shells: ReturnType<typeof useQuietThreadShells>;
  presenceByBotId: ReadonlyMap<BotId, BotPresenceEntry>;
}) {
  const m = useMessages();
  const gt = useGT();
  const locale = useLocale();

  const sendMessage = useAtomCommand(botEnvironment.groups.sendMessage);
  const cancelQueue = useAtomCommand(botEnvironment.groups.cancelQueue);
  const clearContext = useAtomCommand(botEnvironment.groups.clearContext);
  const revokeLegacyRelay = useAtomCommand(botEnvironment.groups.revokeLegacyRelay);
  const [showDetails, setShowDetails] = useState(false);
  const [mentionMember, setMentionMember] = useState<BotId | null>(null);
  const [clearOpen, setClearOpen] = useState(false);
  const [revokeOpen, setRevokeOpen] = useState(false);
  const canClear = useAtomValue(botEnvironment.groups.clearContext.permissionAtom(environmentId));
  const canRevokeRelay = useAtomValue(
    botEnvironment.groups.revokeLegacyRelay.permissionAtom(environmentId),
  );
  const [source, setSource] = useState<{
    threadId: ThreadId;
    name: string;
    approval?: boolean;
  } | null>(null);

  const unarchiveGroup = useAtomCommand(botEnvironment.groups.unarchive);

  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState("");
  const [mentionIndex, setMentionIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const detailsToggleRef = useRef<HTMLButtonElement | null>(null);
  const mentionListboxId = useId();
  const detailsPanelId = useId();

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
  const isMentionListOpen = mentionOpen && mentionOptions.length > 0;
  const activeMentionOptionId = isMentionListOpen
    ? `${mentionListboxId}-option-${safeMentionIndex}`
    : undefined;

  const closeDetails = (restoreFocus = false) => {
    setShowDetails(false);
    if (restoreFocus) {
      detailsToggleRef.current?.focus();
    }
  };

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
    if (isClearComposerCommand(trimmed)) {
      if (canClear) setClearOpen(true);
      return;
    }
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
    setClearOpen(false);
    const result = await clearContext({ environmentId, input: { groupId: group.id } });
    if (!AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "error",
        title: m(botsMessages.groupResetContextFailed),
        description: thrownErrorMessage(squashAtomCommandFailure(result), m),
      });
      return;
    }
    if (isClearComposerCommand(draft)) setDraft("");
    toastManager.add({
      type: "success",
      title: m(botsMessages.groupResetContextSuccess),
    });
  };

  const handleRevokeLegacyRelay = async () => {
    setRevokeOpen(false);
    const result = await revokeLegacyRelay({ environmentId, input: { groupId: group.id } });
    if (!AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "error",
        title: m(botsMessages.groupRevokeRelayFailed),
        description: thrownErrorMessage(squashAtomCommandFailure(result), m),
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: m(botsMessages.groupRevokeRelaySuccess),
    });
  };

  const handleRestore = async () => {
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

  const member = mentionMember ? memberBots.find((bot) => bot.id === mentionMember) : null;
  if (source) {
    const available = shells.some(
      (shell) => shell.id === source.threadId && shell.deletedAt === null,
    );
    return (
      <SidebarInset className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <header
          className={cn(
            "flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center gap-3 border-b px-4 [[data-panel-animations=true]_&]:motion-safe:transition-[padding-left] [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:ease-out",
            COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
          )}
        >
          <Button size="sm" variant="ghost" onClick={() => setSource(null)}>
            <ArrowLeftIcon />
            {m(botsMessages.backToGroup)}
          </Button>
          <h2 className="truncate text-sm font-medium">
            {source.name} · {group.name}
          </h2>
        </header>
        {available ? (
          <ChatView
            environmentId={environmentId}
            threadId={source.threadId}
            routeKind="server"
            hideHeader
            hideComposer={!source.approval}
          />
        ) : (
          <p className="m-auto text-sm text-muted-foreground">
            {m(botsMessages.sourceUnavailable)}
          </p>
        )}
      </SidebarInset>
    );
  }
  const hasQueue = group.activeTurn !== null || group.pendingQueue.length > 0;

  return (
    <SidebarInset
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      data-bot-group-workbench={group.id}
    >
      {/* Room Header */}
      <header
        className={cn(
          "flex min-h-[var(--workspace-topbar-height)] shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border/70 px-4 py-2.5 [[data-panel-animations=true]_&]:motion-safe:transition-[padding-left] [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:ease-out",
          COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
        )}
      >
        <Menu>
          <MenuTrigger
            render={
              <button
                type="button"
                className="flex min-w-0 items-center gap-1 rounded-md px-1.5 py-1 text-sm font-medium hover:bg-accent"
              />
            }
          >
            <span className="truncate">{group.name}</span>
            <ChevronDownIcon className="size-3.5 text-muted-foreground" />
          </MenuTrigger>
          <MenuPopup align="start" className="w-64">
            <MenuItem
              disabled={!canClear || group.status === "archived"}
              onClick={() => setClearOpen(true)}
            >
              <PlusIcon />
              <span className="flex-1">{m(botsMessages.newChat)}</span>
              <kbd>/clear</kbd>
            </MenuItem>
          </MenuPopup>
        </Menu>
        {group.status === "active" && (
          <Button
            ref={detailsToggleRef}
            size="sm"
            variant="ghost"
            aria-expanded={showDetails}
            aria-controls={showDetails ? detailsPanelId : undefined}
            onClick={() => setShowDetails(!showDetails)}
          >
            <PanelRightIcon />
            {m(botsMessages.groupDetails)}
          </Button>
        )}
      </header>
      <Dialog open={clearOpen} onOpenChange={setClearOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{m(botsMessages.newChat)}</DialogTitle>
            <DialogDescription>{m(botsMessages.clearGroupHint)}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setClearOpen(false)}>
              {m(botsMessages.cancel)}
            </Button>
            <Button disabled={!canClear} onClick={() => void handleClearContext()}>
              {m(botsMessages.newChat)}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      <Dialog open={revokeOpen} onOpenChange={setRevokeOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{m(botsMessages.groupRevokeRelayAction)}</DialogTitle>
            <DialogDescription>{m(botsMessages.groupRevokeRelayHint)}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRevokeOpen(false)}>
              {m(botsMessages.cancel)}
            </Button>
            <Button disabled={!canRevokeRelay} onClick={() => void handleRevokeLegacyRelay()}>
              {m(botsMessages.groupRevokeRelayAction)}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      {/* Archived Banner */}
      {group.status === "archived" && (
        <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/40 px-4 py-2 text-xs text-muted-foreground">
          <span>{m(botsMessages.groupArchivedBanner)}</span>
          <Button type="button" size="xs" variant="outline" onClick={() => void handleRestore()}>
            {m(botsMessages.groupRestoreAction)}
          </Button>
        </div>
      )}

      {/* Live Ordered @mention Turn Queue Banner */}
      {hasQueue && (
        <div
          role="status"
          aria-live="polite"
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
        <div
          role="alert"
          className="space-y-1.5 border-b border-warning/30 bg-warning/10 px-4 py-2"
        >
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
                onClick={() => setSource({ threadId, name: bot.name, approval: true })}
              >
                {m(botsMessages.groupReviewApproval)}
              </Button>
            </div>
          ))}
        </div>
      )}

      <div className="relative flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          {/* Shared Room Timeline */}
          <section className="scrollbar-gutter-both min-w-0 flex-1 overflow-y-auto px-4 py-4">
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
                      className={cn(
                        "group/message flex gap-2.5",
                        isUser ? "justify-end" : "justify-start",
                      )}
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
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <button
                                    type="button"
                                    aria-label={
                                      m(botsMessages.groupInspectSession) +
                                      " · " +
                                      (senderBot?.name ?? m(botsMessages.groupSenderBot))
                                    }
                                    className="ml-auto -my-1 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground [@media(hover:hover)]:opacity-0 group-hover/message:opacity-100 focus-visible:opacity-100"
                                    onClick={() => {
                                      if (message.sender.kind === "bot" && message.sender.threadId)
                                        setSource({
                                          threadId: message.sender.threadId,
                                          name: senderBot?.name ?? m(botsMessages.groupSenderBot),
                                        });
                                    }}
                                  />
                                }
                              >
                                <ArrowUpRightIcon className="size-4" />
                              </TooltipTrigger>
                              <TooltipPopup side="right">
                                {m(botsMessages.groupInspectSession)} · {senderBot?.name}
                              </TooltipPopup>
                            </Tooltip>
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
            {isMentionListOpen && (
              <div
                id={mentionListboxId}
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
                      id={`${mentionListboxId}-option-${idx}`}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      aria-selected={idx === safeMentionIndex}
                      onMouseDown={(event) => {
                        event.preventDefault();
                      }}
                      onClick={() => {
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

            <form onSubmit={(event) => void handleSend(event)} className="flex items-end gap-2">
              <textarea
                ref={textareaRef}
                rows={2}
                value={draft}
                disabled={group.status === "archived" || sending}
                aria-label={m(botsMessages.groupComposerLabel)}
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={isMentionListOpen}
                aria-controls={isMentionListOpen ? mentionListboxId : undefined}
                aria-activedescendant={activeMentionOptionId}
                onChange={(event) =>
                  handleDraftChange(event.target.value, event.target.selectionStart)
                }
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
        </div>
        {showDetails && group.status === "active" && (
          <aside
            id={detailsPanelId}
            aria-label={m(botsMessages.groupDetails)}
            onKeyDown={(event) => {
              if (
                event.key === "Escape" &&
                !event.defaultPrevented &&
                !member &&
                event.target instanceof Node &&
                event.currentTarget.contains(event.target)
              ) {
                event.preventDefault();
                event.stopPropagation();
                closeDetails(true);
              }
            }}
            className="w-76 shrink-0 overflow-y-auto border-l bg-background p-3 text-sm max-md:absolute max-md:inset-y-0 max-md:right-0 max-md:z-30 max-md:max-w-full max-md:shadow-lg"
          >
            <div className="flex items-center justify-between px-2">
              <strong className="text-sm font-medium">{m(botsMessages.groupDetails)}</strong>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={m(botsMessages.groupDetailsClose)}
                onClick={() => closeDetails(true)}
              >
                <XIcon />
              </Button>
            </div>
            {group.legacyRelay ? (
              <div className="flex items-start justify-between gap-2 border-b pb-3 pl-2">
                <p className="text-xs text-muted-foreground">
                  {gt`This group used to relay through ${{ name: botById.get(group.legacyRelay.coordinatorBotId)?.name ?? group.legacyRelay.coordinatorBotId }} (${{ used: group.legacyRelay.usedRounds }} / ${{ max: group.legacyRelay.maxRounds }} rounds). Set BotMail on the Bot itself to relay again.`}
                </p>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={!canRevokeRelay}
                  onClick={() => setRevokeOpen(true)}
                >
                  {m(botsMessages.groupRevokeRelayAction)}
                </Button>
              </div>
            ) : null}
            <div className="flex items-center justify-between border-t pt-3 pl-2 text-xs text-muted-foreground">
              {m(botsMessages.groupMembersLabel)} · {memberBots.length}
              <Button
                size="xs"
                variant="ghost"
                onClick={() =>
                  openBotGroupDialog({ mode: "manage", groupId: group.id, environmentId })
                }
              >
                {m(botsMessages.manageGroupTitle)}
              </Button>
            </div>
            {memberBots.map((bot) => {
              const entry = presenceByBotId.get(bot.id);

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
                  disabled={bot.status !== "enabled"}
                  onClick={() => setMentionMember(bot.id)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-xs transition-colors hover:bg-accent/60",
                    isWaiting
                      ? "border-warning/50 bg-warning/10 text-foreground"
                      : isError
                        ? "border-destructive/50 bg-destructive/10 text-foreground"
                        : isRunning
                          ? "border-primary/40 bg-primary/10 text-foreground"
                          : " text-muted-foreground",
                  )}
                >
                  <BotAvatar avatar={bot.avatar} small />
                  <span className="max-w-24 truncate font-medium text-foreground">{bot.name}</span>
                  {isRunning && entry.activityPhase === "tool" && (
                    <TerminalIcon className="size-3 shrink-0 text-primary" />
                  )}
                  {isWaiting && <ShieldAlertIcon className="size-3 shrink-0 text-warning" />}
                  {isError && <CircleAlertIcon className="size-3 shrink-0 text-destructive" />}
                  <span className="ml-auto max-w-28 truncate text-2xs opacity-80">{phaseText}</span>
                </button>
              );
            })}
            <Dialog
              open={!!member}
              onOpenChange={(open) => {
                if (!open) setMentionMember(null);
              }}
            >
              <DialogPopup>
                <DialogHeader>
                  <DialogTitle>{member?.name}</DialogTitle>
                  <DialogDescription>
                    {group.name} · {m(botsMessages.groupMembersLabel)}
                  </DialogDescription>
                </DialogHeader>
                <DialogFooter>
                  <Button variant="ghost" onClick={() => setMentionMember(null)}>
                    {m(botsMessages.cancel)}
                  </Button>
                  <Button
                    onClick={() => {
                      if (member) {
                        setMentionMember(null);
                        setShowDetails(false);
                        insertMentionToken("@" + member.name);
                      }
                    }}
                  >
                    @{member?.name}
                  </Button>
                </DialogFooter>
              </DialogPopup>
            </Dialog>
          </aside>
        )}
      </div>
    </SidebarInset>
  );
}
