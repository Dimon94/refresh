import { useAtomValue } from "@effect/atom-react";
import type { Bot, EnvironmentId } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useState, type ComponentProps } from "react";
import { useMessages } from "gt-react";
import { HomeIcon, MessageSquareIcon, PlusIcon, Settings2Icon } from "lucide-react";

import { MenuItem, MenuSeparator } from "../components/ui/menu";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebarMobile,
} from "../components/ui/sidebar";
import { SidebarThreadGroupFrame } from "../components/sidebar/SidebarThreadGroup";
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

export function SidebarBotGroup({
  bot,
  environmentId,
  outline,
  onToggle,
  onReset,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  outline: ComponentProps<typeof SidebarThreadGroupFrame>["outline"];
  onToggle: () => void;
  onReset: () => void;
}) {
  const m = useMessages();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const conversation = useOpenBotConversation(environmentId);
  const [resetting, setResetting] = useState(false);
  const closeMobile = () => {
    if (isMobile) setOpenMobile(false);
  };
  const open = () => {
    if (conversation.canOpen && !resetting) void conversation.open(bot.id, closeMobile);
  };
  return (
    <SidebarThreadGroupFrame
      outline={outline}
      name={bot.name}
      icon={<BotAvatar avatar={bot.avatar} small />}
      onToggle={outline.members.length > 0 ? onToggle : open}
    >
      <MenuItem disabled={!conversation.canOpen || resetting} onClick={open}>
        <MessageSquareIcon />
        {m(botsMessages.openConversationButton)}
      </MenuItem>
      <MenuItem
        disabled={!conversation.canReset || resetting}
        onClick={() => {
          setResetting(true);
          void conversation
            .reset(bot.id, bot.conversationThreadId, () => {
              closeMobile();
              onReset();
            })
            .finally(() => setResetting(false));
        }}
      >
        <PlusIcon />
        {m(botsMessages.newConversation)}
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        onClick={() => {
          closeMobile();
          openBotDialog("manage", { botId: bot.id });
        }}
      >
        <Settings2Icon />
        {m(botsMessages.manageBot)}
      </MenuItem>
    </SidebarThreadGroupFrame>
  );
}
