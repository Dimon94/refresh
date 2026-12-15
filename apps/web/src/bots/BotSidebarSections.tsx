import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useGT, useMessages } from "gt-react";
import { CheckIcon, ChevronRightIcon, EllipsisIcon, HomeIcon, PlusIcon } from "lucide-react";

import { Button } from "../components/ui/button";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubItem,
  useSidebarMobile,
} from "../components/ui/sidebar";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { BotAvatar } from "./BotAvatar";
import { isThreadRoutePathname } from "../threadRoutes";
import {
  parseBotConversationThreadId,
  type Bot,
  type ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { type EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { sortThreads } from "@t3tools/client-runtime/state/thread-sort";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  botEnvironment,
  openBotDialog,
  primaryBotsAtom,
  primaryPendingBadgeCountAtom,
  useOpenBotConversation,
} from "./state";
import { botsMessages } from "./messages";

export function SidebarBotInbox() {
  const m = useMessages();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const selected = useLocation({ select: ({ pathname }) => pathname === "/" });
  const pendingCount = useAtomValue(primaryPendingBadgeCountAtom);
  return (
    <SidebarMenu className="mt-2" data-sidebar-inbox>
      <SidebarMenuItem>
        <SidebarMenuButton
          aria-current={selected ? "page" : undefined}
          isActive={selected}
          onClick={() => {
            if (isMobile) setOpenMobile(false);
            void navigate({ to: "/" });
          }}
        >
          <HomeIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
          <span>{m(botsMessages.homeDesk)}</span>
          {pendingCount > 0 && (
            <span className="ml-auto rounded-md bg-accent px-1.5 text-xs tabular-nums">
              {" "}
              {pendingCount}
            </span>
          )}
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

const canCreateBotAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  return environmentId ? get(botEnvironment.create.permissionAtom(environmentId)) : false;
});

export function SidebarBotsSection({
  threadsByProject,
  onSettle,
  onOpenThread,
  onReset,
}: {
  threadsByProject: ReadonlyMap<ProjectId, readonly EnvironmentThreadShell[]>;
  onSettle: (thread: ScopedThreadRef) => void;
  onOpenThread: (thread: ScopedThreadRef) => void;
  onReset: () => void;
}) {
  const m = useMessages();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const result = useAtomValue(primaryBotsAtom);
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const canCreateBot = useAtomValue(canCreateBotAtom);
  const bots = result ? AsyncResult.getOrElse(result, () => []) : [];
  return (
    <section
      aria-label={m(botsMessages.name)}
      data-sidebar-bots
      className="mt-2 border-t border-sidebar-border pt-2"
    >
      <div className="flex items-center justify-between gap-1 px-2">
        <h3 className="text-xs font-medium text-sidebar-muted-foreground/80">
          {m(botsMessages.name)}
        </h3>
        <Button
          variant="ghost"
          size="xs"
          disabled={!canCreateBot}
          onClick={() => {
            if (isMobile) setOpenMobile(false);
            openBotDialog("new");
          }}
        >
          {m(botsMessages.newBot)}
        </Button>
      </div>
      <SidebarMenu>
        {environmentId !== null &&
          bots.map((bot) => (
            <SidebarBotRow
              key={bot.id}
              bot={bot}
              environmentId={environmentId}
              threads={threadsByProject.get(bot.homeProjectId) ?? []}
              onSettle={onSettle}
              onOpenThread={onOpenThread}
              onReset={onReset}
            />
          ))}
      </SidebarMenu>
    </section>
  );
}

function SidebarBotRow({
  bot,
  environmentId,
  threads,
  onSettle,
  onOpenThread,
  onReset,
}: {
  bot: Bot;
  environmentId: EnvironmentThreadShell["environmentId"];
  threads: readonly EnvironmentThreadShell[];
  onSettle: (thread: ScopedThreadRef) => void;
  onOpenThread: (thread: ScopedThreadRef) => void;
  onReset: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const conversation = useOpenBotConversation(environmentId);
  const pathname = useLocation({ select: (location) => location.pathname });
  const [expanded, setExpanded] = useState(true);
  const [resetting, setResetting] = useState(false);
  const current = threads.find((thread) => thread.id === bot.conversationThreadId);
  const otherThreads = sortThreads(
    threads.filter((thread) => thread !== current),
    "updated_at",
  );
  const active = current ? [current, ...otherThreads] : otherThreads;
  const closeMobile = () => {
    if (isMobile) setOpenMobile(false);
  };

  return (
    <SidebarMenuItem>
      <div className="flex items-center">
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={m(botsMessages.toggleConversations)}
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <ChevronRightIcon className={expanded ? "rotate-90" : undefined} />
        </Button>
        <SidebarMenuButton
          disabled={!conversation.canOpen || resetting}
          onClick={() => {
            setExpanded(true);
            void conversation.open(bot.id, closeMobile);
          }}
        >
          <BotAvatar avatar={bot.avatar} />
          <span className="truncate">{bot.name}</span>
          <span
            className={
              bot.status === "enabled"
                ? "ms-auto size-1.5 rounded-full bg-success"
                : "ms-auto size-1.5 rounded-full bg-muted-foreground/45"
            }
            aria-hidden="true"
          />
          <span className="sr-only">
            {m(bot.status === "enabled" ? botsMessages.enabled : botsMessages.disabled)}
          </span>
        </SidebarMenuButton>
        <Button
          size="icon-xs"
          variant="ghost"
          disabled={!conversation.canReset || resetting}
          aria-label={m(botsMessages.newConversation)}
          onClick={() => {
            setResetting(true);
            void conversation
              .reset(bot.id, bot.conversationThreadId, () => {
                setExpanded(true);
                closeMobile();
                onReset();
              })
              .finally(() => setResetting(false));
          }}
        >
          <PlusIcon />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={m(botsMessages.manageBot)}
          onClick={() => {
            closeMobile();
            openBotDialog("manage", { botId: bot.id });
          }}
        >
          <EllipsisIcon />
        </Button>
      </div>
      {expanded && active.length > 0 && (
        <SidebarMenuSub>
          {active.map((thread) => {
            const ref = scopeThreadRef(environmentId, thread.id);
            const selected = isThreadRoutePathname(pathname, ref);
            const address = thread === current ? parseBotConversationThreadId(thread.id) : null;
            const title = address
              ? `${m(botsMessages.currentConversation)} #${address.ordinal}`
              : thread.title;
            return (
              <SidebarMenuSubItem key={thread.id} className="group/bot-thread flex items-center">
                <SidebarMenuButton
                  size="sm"
                  aria-current={selected ? "page" : undefined}
                  isActive={selected}
                  onClick={() => {
                    closeMobile();
                    onOpenThread(ref);
                  }}
                >
                  <span className="truncate">{title}</span>
                </SidebarMenuButton>
                <div
                  className={
                    isMobile
                      ? undefined
                      : "opacity-0 group-focus-within/bot-thread:opacity-100 group-hover/bot-thread:opacity-100"
                  }
                >
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    disabled={!conversation.canReset}
                    aria-label={gt`Settle thread`}
                    onClick={() => onSettle(ref)}
                  >
                    <CheckIcon />
                  </Button>
                </div>
              </SidebarMenuSubItem>
            );
          })}
        </SidebarMenuSub>
      )}
    </SidebarMenuItem>
  );
}
