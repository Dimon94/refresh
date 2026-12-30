import { useAtomValue } from "@effect/atom-react";
import { botAutonomyModeConfig, resolveBotAutonomyMode } from "@t3tools/client-runtime/state/bots";
import type { Bot, BotId } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  BotIcon,
  CalendarClockIcon,
  ArrowLeftIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CpuIcon,
  InfoIcon,
  BookOpenIcon,
  BrainIcon,
  UserIcon,
  UsersIcon,
  PinIcon,
  PinOffIcon,
  PaletteIcon,
  PowerIcon,
  Trash2Icon,
  FolderIcon,
  HistoryIcon,
  LayoutTemplateIcon,
  MessageSquareIcon,
  PlayIcon,
  PlusIcon,
  Settings2Icon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import { SettingsGroup } from "../components/settings/SettingsGroup";
import { useBotPin } from "./BotSidebarSections";
import { BotAvatar3DCanvas } from "./avatar3d/BotAvatar3DCanvas";
import { LiveBotAvatarCustomizer } from "./BotAvatarCustomizer";
import { BotStructuredMemory } from "./BotStructuredMemory";
import { useProject } from "../state/entities";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../components/ui/empty";
import {
  Menu,
  MenuGroup,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../components/ui/menu";
import { MiddleTruncate } from "../components/ui/middle-truncate";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { BotActivityView } from "./BotActivityView";
import { BotAvatar } from "./BotAvatar";
import { BotHome, BotConversationMemory } from "./BotHome";
import { DelegatedTaskStrip } from "./DelegatedTaskStrip";
import { BotWakeBreakerStrip } from "./BotWakeBreakerStrip";
import { BotModelSummary, useBotModelDisplay } from "./BotModelField";
import { BotRunList } from "./BotRunList";
import { BotSchedules } from "./BotSchedules";
import { BotSettingsForm } from "./BotSettingsForm";
import { NewBotForm } from "./NewBotForm";
import { botsMessages } from "./messages";
import {
  botDialog,
  botEnvironment,
  closeBotDialog,
  openBotDialog,
  openBotGroupDialog,
  useOpenBotConversation,
  type BotDialogTab,
} from "./state";

export { openBotDialog } from "./state";

const emptyBots: readonly Bot[] = [];

function compactWorkspacePath(path: string, homeDirectory?: string): string {
  const normalizedHome = homeDirectory?.replace(/[\\/]+$/, "");
  if (
    normalizedHome &&
    (path === normalizedHome ||
      path.startsWith(`${normalizedHome}/`) ||
      path.startsWith(`${normalizedHome}\\`))
  ) {
    return `~${path.slice(normalizedHome.length)}`;
  }
  const unixHome = /^\/(?:Users|home)\/[^/]+(?=\/|$)/.exec(path);
  if (unixHome) {
    return `~${path.slice(unixHome[0].length)}`;
  }
  return path;
}

export function BotManagementDialog() {
  const m = useMessages();
  const state = useAtomValue(botDialog);
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const environmentId = state?.environmentId ?? primaryEnvironmentId;
  const view = state?.view;
  const title =
    view === "activity"
      ? botsMessages.activity
      : view === "conversation"
        ? botsMessages.conversation
        : view === "new"
          ? botsMessages.newBot
          : botsMessages.botSettings;
  const popupClassName =
    (view === "manage" && state?.tab === "runs") || view === "activity"
      ? "sm:max-w-3xl"
      : view === "manage" || view === "conversation"
        ? "sm:max-w-[480px]"
        : view === "new"
          ? "sm:max-w-2xl"
          : undefined;
  const isManageView =
    environmentId !== null &&
    state !== null &&
    (state.view === "manage" || state.view === "conversation");
  return (
    <Dialog
      open={state !== null}
      onOpenChange={(open) => {
        if (!open) closeBotDialog();
      }}
    >
      <DialogPopup className={popupClassName}>
        {isManageView ? (
          <ManageBots
            key={`${state.botId}:${state.tab}:${environmentId}`}
            environmentId={environmentId}
            initialBotId={state.botId}
            initialTab={state.tab}
            title={m(title)}
          />
        ) : (
          <DialogHeader>
            <DialogTitle>{m(title)}</DialogTitle>
            {view === "activity" ? (
              <DialogDescription>{m(botsMessages.activityDescription)}</DialogDescription>
            ) : null}
          </DialogHeader>
        )}
        {environmentId && state?.view === "new" ? (
          <NewBotForm
            key={state.templateId}
            environmentId={environmentId}
            initialTemplateId={state.templateId}
            onCancel={closeBotDialog}
            onCreate={(bot) =>
              openBotDialog("manage", { environmentId, botId: bot.id, tab: "settings" })
            }
          />
        ) : null}
        {environmentId && view === "activity" ? (
          <DialogPanel>
            <BotActivityView key={environmentId} environmentId={environmentId} />
          </DialogPanel>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function ManageBots({
  environmentId,
  initialBotId,
  initialTab,
  title,
}: {
  environmentId: EnvironmentId;
  initialBotId: BotId | undefined;
  initialTab: BotDialogTab | undefined;
  title: string;
}) {
  const m = useMessages();
  const query = useAtomValue(botEnvironment.list({ environmentId, input: {} }));
  const bots = AsyncResult.getOrElse(query, () => emptyBots);
  const [botId, setBotId] = useState(initialBotId);
  const selected = bots.find((bot) => bot.id === botId) ?? bots[0];
  const canCreate = useAtomValue(botEnvironment.create.permissionAtom(environmentId));
  return (
    <>
      <DialogHeader>
        <div className="flex min-w-0 items-center gap-2.5 pe-8">
          <DialogTitle className="shrink-0">{title}</DialogTitle>
          {selected ? (
            <Menu>
              <MenuTrigger
                render={
                  <button
                    type="button"
                    data-bot-switcher-trigger
                    aria-label={`${selected.name} · ${m(botsMessages.manageBot)}`}
                    className="group inline-flex h-7 min-w-0 max-w-52 cursor-pointer items-center gap-1.5 rounded-full border border-foreground/12 bg-foreground/[0.05] px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-foreground/10 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                }
              >
                <BotAvatar avatar={selected.avatar} small />
                <bdi className="min-w-0 truncate">{selected.name}</bdi>
                <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground opacity-70 transition-opacity group-hover:opacity-100" />
              </MenuTrigger>
              <MenuPopup align="start" className="w-64">
                <MenuGroup>
                  <MenuRadioGroup
                    value={selected.id}
                    onValueChange={(value) => {
                      if (typeof value === "string") setBotId(value as BotId);
                    }}
                  >
                    {bots.map((bot) => (
                      <MenuRadioItem key={bot.id} value={bot.id} closeOnClick>
                        <span className="flex min-w-0 items-center gap-2">
                          <BotAvatar avatar={bot.avatar} small />
                          <bdi className="min-w-0 flex-1 truncate">{bot.name}</bdi>
                          {bot.status === "disabled" ? (
                            <span className="shrink-0 text-2xs text-muted-foreground">
                              {m(botsMessages.disabled)}
                            </span>
                          ) : null}
                          <MenuRadioItemIndicator />
                        </span>
                      </MenuRadioItem>
                    ))}
                  </MenuRadioGroup>
                </MenuGroup>
                <MenuSeparator />
                <MenuItem
                  disabled={!canCreate}
                  onClick={() => openBotDialog("new", { environmentId })}
                >
                  <PlusIcon />
                  <MenuItemLabel>{m(botsMessages.newBot)}</MenuItemLabel>
                </MenuItem>
                <MenuItem
                  onClick={() => {
                    closeBotDialog();
                    openBotGroupDialog({ mode: "create", environmentId });
                  }}
                >
                  <UsersIcon />
                  <MenuItemLabel>{m(botsMessages.newGroup)}</MenuItemLabel>
                </MenuItem>
                <MenuItem render={<Link to="/settings/bots" onClick={closeBotDialog} />}>
                  <LayoutTemplateIcon />
                  <MenuItemLabel>{m(botsMessages.templates)}</MenuItemLabel>
                </MenuItem>
                <MenuItem onClick={() => openBotDialog("activity", { environmentId })}>
                  <ActivityIcon />
                  <MenuItemLabel>{m(botsMessages.activity)}</MenuItemLabel>
                </MenuItem>
              </MenuPopup>
            </Menu>
          ) : (
            <div className="ms-auto flex shrink-0 items-center gap-1">
              <Button
                size="icon-xs"
                variant="ghost"
                title={m(botsMessages.newBot)}
                aria-label={m(botsMessages.newBot)}
                disabled={!canCreate}
                onClick={() => openBotDialog("new", { environmentId })}
              >
                <PlusIcon />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                title={m(botsMessages.templates)}
                aria-label={m(botsMessages.templates)}
                render={<Link to="/settings/bots" onClick={closeBotDialog} />}
              >
                <LayoutTemplateIcon />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                title={m(botsMessages.activity)}
                aria-label={m(botsMessages.activity)}
                onClick={() => openBotDialog("activity", { environmentId })}
              >
                <ActivityIcon />
              </Button>
            </div>
          )}
        </div>
      </DialogHeader>
      <DialogPanel className="min-h-0 w-full min-w-0 max-w-full overflow-x-hidden">
        {selected ? (
          <BotDetails
            key={selected.id}
            bot={selected}
            environmentId={environmentId}
            initialTab={initialTab}
          />
        ) : (
          <Empty size="compact">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <BotIcon />
              </EmptyMedia>
              <EmptyTitle>
                {m(
                  query._tag === "Failure"
                    ? botsMessages.loadFailed
                    : query._tag === "Initial"
                      ? botsMessages.loading
                      : botsMessages.empty,
                )}
              </EmptyTitle>
            </EmptyHeader>
          </Empty>
        )}
      </DialogPanel>
    </>
  );
}

function BotDetails({
  bot,
  environmentId,
  initialTab,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  initialTab: BotDialogTab | undefined;
}) {
  const m = useMessages();
  const dialog = useAtomValue(botDialog);
  const focused =
    dialog?.botId === bot.id && dialog.environmentId === environmentId ? dialog : null;
  const canToggle = useAtomValue(botEnvironment.setEnabled.permissionAtom(environmentId));
  const canRemove = useAtomValue(botEnvironment.remove.permissionAtom(environmentId));
  const setEnabled = useAtomCommand(botEnvironment.setEnabled, { reportFailure: false });
  const remove = useAtomCommand(botEnvironment.remove, { reportFailure: false });
  const canRun = useAtomValue(botEnvironment.runNow.permissionAtom(environmentId));
  const runNow = useAtomCommand(botEnvironment.runNow, { reportFailure: false });
  const gt = useGT();
  const pin = useBotPin(bot, environmentId);
  const project = useProject(scopeProjectRef(environmentId, bot.homeProjectId));
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const modelDisplay = useBotModelDisplay(bot, environmentId);
  const [tab, setTab] = useState<
    BotDialogTab | "identity" | "models" | "advanced" | "memory" | "about" | "instructions"
  >(initialTab ?? "settings");
  const titles = {
    settings: m(botsMessages.botSettings),
    appearance: gt`Avatar studio`,
    identity: m(botsMessages.botName),
    about: gt`Bot bio`,
    instructions: gt`Work instructions`,
    home: gt`Working directory`,
    memory: gt`Memory and preferences`,
    models: gt`Models`,
    schedule: gt`Scheduled tasks`,
    runs: gt`Run history`,
    advanced: gt`Advanced and permissions`,
  };
  const [runPending, setRunPending] = useState(false);
  const [runError, setRunError] = useState<"busy" | "failed" | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const conversation = useOpenBotConversation(environmentId);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<"enabled" | "failed" | null>(null);
  const enabled = bot.status === "enabled";
  const workspaceRoot = project?.workspaceRoot;
  const compactPath = workspaceRoot
    ? compactWorkspacePath(workspaceRoot, serverConfig?.homeDirectory)
    : null;
  const modelShortcutTitle = modelDisplay.fullLabel
    ? `${titles.models} · ${modelDisplay.fullLabel}`
    : titles.models;

  const toggle = async (next: boolean) => {
    setBusy(true);
    setError(null);
    const result = await setEnabled({ environmentId, input: { botId: bot.id, enabled: next } });
    setBusy(false);
    if (result._tag === "Failure") setError("failed");
  };

  const run = async () => {
    setRunPending(true);
    setRunError(null);
    const result = await runNow({ environmentId, input: { botId: bot.id } });
    setRunPending(false);
    if (result._tag === "Success") {
      openBotDialog("manage", {
        environmentId,
        botId: bot.id,
        tab: "runs",
        runId: result.value.id,
      });
      return;
    }
    setTab("runs");
    if (result._tag === "Failure") {
      const failure = Cause.findErrorOption(result.cause);
      setRunError(
        Option.isSome(failure) && failure.value._tag === "BotBusyError" ? "busy" : "failed",
      );
    }
  };
  const row = (id: typeof tab, icon: ReactNode, detail?: ReactNode) => (
    <button
      type="button"
      data-bot-tab={id}
      onClick={() =>
        id === "runs" || id === "schedule"
          ? openBotDialog("manage", { environmentId, botId: bot.id, tab: id })
          : setTab(id)
      }
      className="flex min-h-9 w-full min-w-0 max-w-full cursor-pointer items-center gap-2.5 overflow-hidden px-3 py-2 text-start text-sm hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring first:rounded-t-2xl last:rounded-b-2xl [&>svg]:size-4 [&>svg]:shrink-0"
    >
      {icon}
      <span className="shrink-0 font-medium">{titles[id]}</span>
      <span className="flex min-w-0 flex-1 items-center justify-end overflow-hidden text-end text-xs text-muted-foreground">
        {detail}
      </span>
      <ChevronRightIcon className="text-muted-foreground/70" />
    </button>
  );
  return (
    <section className="flex w-full min-w-0 max-w-full flex-col gap-3" data-bot-management-tabs>
      {tab === "settings" ? (
        <>
          <div className="flex w-full min-w-0 flex-col items-center">
            <BotAvatar3DCanvas
              {...bot.avatar}
              seed={bot.id}
              size={128}
              interactive
              className="z-10"
            />
            <button
              type="button"
              onClick={() => setTab("identity")}
              className="-mt-6 max-w-[80%] min-w-24 cursor-pointer truncate rounded-full border border-foreground/10 bg-linear-to-b from-foreground/10 to-foreground/[0.03] px-5 pt-3 pb-1.5 text-xs font-medium shadow-md inset-shadow-sm inset-shadow-white/15"
            >
              {bot.name}
            </button>
            <div
              data-bot-model-subtitle
              className="mt-1.5 flex max-w-[85%] min-w-0 items-center justify-center text-xs text-muted-foreground"
            >
              <BotModelSummary bot={bot} environmentId={environmentId} />
            </div>
          </div>
          <div className="mx-auto grid w-full max-w-[360px] min-w-0 grid-cols-5 gap-1 pb-1">
            <Shortcut
              icon={<PaletteIcon />}
              label={titles.appearance}
              action={() => setTab("appearance")}
            />
            <Shortcut
              icon={<CpuIcon />}
              label={titles.models}
              tooltip={modelShortcutTitle}
              action={() => setTab("models")}
            />
            <Shortcut
              icon={<PlayIcon />}
              label={m(botsMessages.runNow)}
              disabled={!enabled || !canRun || runPending}
              action={() => void run()}
            />
            <Shortcut
              icon={pin.pinned ? <PinOffIcon /> : <PinIcon />}
              label={pin.pinned ? gt`Unpin` : gt`Pin`}
              disabled={pin.disabled}
              action={() => void pin.toggle()}
            />
            <Shortcut
              icon={<PowerIcon />}
              label={m(enabled ? botsMessages.enabled : botsMessages.disabled)}
              checked={enabled}
              disabled={!canToggle || busy}
              action={() => void toggle(!enabled)}
            />
          </div>

          <BotWakeBreakerStrip environmentId={environmentId} bot={bot} />
          <SettingsGroup className="w-full min-w-0 max-w-full overflow-hidden rounded-2xl border-transparent bg-foreground/[0.065]">
            {row(
              "identity",
              <UserIcon />,
              <span className="min-w-0 max-w-full truncate" dir="auto">
                {bot.name}
              </span>,
            )}
            {row("about", <InfoIcon />)}
            {row("instructions", <BookOpenIcon />)}
            {row(
              "home",
              <FolderIcon />,
              compactPath && workspaceRoot ? (
                <SharedTooltipTrigger
                  label={workspaceRoot}
                  render={
                    <span className="inline-flex min-w-0 max-w-full items-center overflow-hidden" />
                  }
                >
                  <MiddleTruncate
                    value={compactPath}
                    showTitle={false}
                    dir="ltr"
                    className="max-w-full"
                  />
                </SharedTooltipTrigger>
              ) : (
                <span className="min-w-0 max-w-full truncate">{m(botsMessages.none)}</span>
              ),
            )}
          </SettingsGroup>
          <SettingsGroup className="w-full min-w-0 max-w-full overflow-hidden rounded-2xl border-transparent bg-foreground/[0.065]">
            {row("memory", <BrainIcon />)}
            {row(
              "schedule",
              <CalendarClockIcon />,
              <span className="tabular-nums">{bot.schedules.length}</span>,
            )}
            {row("runs", <HistoryIcon />)}
            {row(
              "advanced",
              <Settings2Icon />,
              <span className="truncate">
                {m(botAutonomyModeConfig[resolveBotAutonomyMode(bot)].label)}
              </span>,
            )}
          </SettingsGroup>
          <Button
            variant="ghost"
            size="sm"
            disabled={!conversation.canOpen || opening}
            onClick={async () => {
              setOpening(true);
              await conversation.open(bot.id, closeBotDialog);
              setOpening(false);
            }}
          >
            <MessageSquareIcon />
            {m(botsMessages.openConversationButton)}
          </Button>
        </>
      ) : (
        <>
          <div className="flex items-center gap-2">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={tab === "runs" && focused?.runId ? titles.runs : gt`Back`}
              onClick={() => {
                if (tab === "runs" && focused?.runId) {
                  openBotDialog("manage", {
                    environmentId,
                    botId: bot.id,
                    tab,
                    runFilter: focused.runFilter,
                    scheduleId: focused.scheduleId,
                  });
                } else if (tab === "schedule" && focused?.scheduleId) {
                  openBotDialog("manage", { environmentId, botId: bot.id, tab });
                } else if (initialTab === "runs" || initialTab === "schedule")
                  openBotDialog("manage", { environmentId, botId: bot.id, tab: "settings" });
                else setTab("settings");
                setRunError(null);
                setError(null);
              }}
            >
              <ArrowLeftIcon />
            </Button>
            <h3 className="text-sm font-semibold">
              {tab === "runs" && focused?.runId
                ? m(botsMessages.runDetails)
                : tab === "schedule" && focused?.scheduleId
                  ? m(botsMessages.schedule)
                  : titles[tab]}
            </h3>
          </div>
          {runError && (
            <p role="alert" className="text-sm text-destructive">
              {m(runError === "busy" ? botsMessages.runBusy : botsMessages.runFailed)}
            </p>
          )}
          {tab === "appearance" ? (
            <LiveBotAvatarCustomizer bot={bot} environmentId={environmentId} />
          ) : tab === "runs" ? (
            <BotRunList bot={bot} environmentId={environmentId} />
          ) : tab === "schedule" ? (
            <BotSchedules bot={bot} environmentId={environmentId} />
          ) : tab === "home" ? (
            <BotHome bot={bot} environmentId={environmentId} />
          ) : tab === "memory" ? (
            <>
              <BotStructuredMemory bot={bot} environmentId={environmentId} />
              <BotConversationMemory bot={bot} environmentId={environmentId} />
            </>
          ) : tab === "about" || tab === "instructions" ? (
            <>
              <p className="text-xs text-muted-foreground">{gt`Saved as a memory for this Bot.`}</p>
              <BotStructuredMemory bot={bot} environmentId={environmentId} field={tab} />
            </>
          ) : (
            <BotSettingsForm
              key={tab}
              section={tab}
              bot={bot}
              environmentId={environmentId}
              onNavigate={closeBotDialog}
            />
          )}
          {tab === "advanced" && <DelegatedTaskStrip environmentId={environmentId} bot={bot} />}
          {tab === "advanced" && (
            <Button
              variant="destructive"
              size="sm"
              disabled={!canRemove || busy}
              onClick={() => {
                setError(enabled ? "enabled" : null);
                if (!enabled) setConfirm(true);
              }}
            >
              <Trash2Icon />
              {m(botsMessages.deleteBot)}
            </Button>
          )}
        </>
      )}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {m(error === "enabled" ? botsMessages.disableBeforeDelete : botsMessages.saveFailed)}
        </p>
      ) : null}

      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {m(botsMessages.deleteBot)} · {bot.name}
            </AlertDialogTitle>
            <AlertDialogDescription>{m(botsMessages.deleteConfirmation)}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              {m(botsMessages.cancel)}
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={!canRemove || busy}
              onClick={async () => {
                setBusy(true);
                const result = await remove({ environmentId, input: { botId: bot.id } });
                setBusy(false);
                setConfirm(false);
                if (result._tag === "Failure") {
                  setError("failed");
                }
              }}
            >
              {m(botsMessages.deleteBot)}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </section>
  );
}

function Shortcut({
  icon,
  label,
  tooltip,
  action,
  checked,
  disabled,
}: {
  icon: ReactNode;
  label: string;
  tooltip?: string;
  action: () => void;
  checked?: boolean;
  disabled?: boolean;
}) {
  const button = (
    <button
      type="button"
      role={checked === undefined ? undefined : "switch"}
      aria-checked={checked}
      disabled={disabled}
      onClick={action}
      className="group grid min-w-0 cursor-pointer justify-items-center gap-1 rounded-xl text-xs disabled:cursor-default disabled:opacity-45"
    >
      <span className="grid size-10 place-items-center rounded-full border border-foreground/15 bg-linear-to-b from-foreground/10 to-foreground/[0.025] shadow-md inset-shadow-sm inset-shadow-white/15 group-hover:bg-foreground/10 group-active:scale-95 [&>svg]:size-[17px]">
        {icon}
      </span>
      <span className="max-w-full truncate">{label}</span>
    </button>
  );
  return tooltip ? <SharedTooltipTrigger label={tooltip} render={button} /> : button;
}
