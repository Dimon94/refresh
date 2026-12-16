import { useAtomValue } from "@effect/atom-react";
import type { Bot, EnvironmentId } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useMessages } from "gt-react";
import { EllipsisIcon, HomeIcon, PlusIcon, Settings2Icon } from "lucide-react";

import { Button } from "../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../components/ui/menu";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebarMobile,
} from "../components/ui/sidebar";
import { BotAvatar } from "./BotAvatar";
import { openBotDialog, primaryPendingBadgeCountAtom, useOpenBotConversation } from "./state";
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

export function SidebarBotsHeader() {
  const m = useMessages();
  return (
    <li data-sidebar-bots className="mt-2 list-none border-t border-sidebar-border px-2 pt-2">
      <h3 className="text-xs font-medium text-sidebar-muted-foreground/80">
        {m(botsMessages.name)}
      </h3>
    </li>
  );
}

export function SidebarBotItem({
  bot,
  environmentId,
  isActive,
  jumpLabel,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  isActive: boolean;
  jumpLabel?: string | undefined;
}) {
  const m = useMessages();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const conversation = useOpenBotConversation(environmentId);
  const [clearing, setClearing] = useState(false);
  const closeMobile = () => {
    if (isMobile) setOpenMobile(false);
  };
  const open = () => {
    if (conversation.canOpen && !clearing) void conversation.open(bot.id, closeMobile);
  };

  return (
    <SidebarMenuItem data-sidebar-bot={bot.id} className="group/bot-item flex items-center">
      <SidebarMenuButton
        aria-current={isActive ? "page" : undefined}
        isActive={isActive}
        onClick={open}
        className="flex-1"
      >
        <BotAvatar avatar={bot.avatar} small />
        <span className="min-w-0 flex-1 truncate">{bot.name}</span>
        {jumpLabel ? (
          <kbd className="ml-auto shrink-0 rounded bg-accent px-1 font-mono text-3xs text-muted-foreground">
            {jumpLabel}
          </kbd>
        ) : null}
      </SidebarMenuButton>
      <span className="opacity-0 transition-opacity group-hover/bot-item:opacity-100 focus-within:opacity-100">
        <Menu>
          <MenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={m(botsMessages.botActions)}
                onClick={(event) => event.stopPropagation()}
              />
            }
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem
              disabled={!conversation.canClear || clearing}
              onClick={() => {
                setClearing(true);
                void conversation
                  .clear(bot.id, bot.conversationThreadId, closeMobile)
                  .finally(() => setClearing(false));
              }}
            >
              <PlusIcon />
              {m(botsMessages.newChat)}
            </MenuItem>
            <MenuSeparator />
            <MenuItem
              onClick={() => {
                closeMobile();
                openBotDialog("manage", { botId: bot.id, environmentId });
              }}
            >
              <Settings2Icon />
              {m(botsMessages.botSettings)}
            </MenuItem>
          </MenuPopup>
        </Menu>
      </span>
    </SidebarMenuItem>
  );
}
