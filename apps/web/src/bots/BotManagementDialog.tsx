import { useAtomValue } from "@effect/atom-react";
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
  ChevronRightIcon,
  CpuIcon,
  InfoIcon,
  BookOpenIcon,
  BrainIcon,
  UserIcon,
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
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { useAtomCommand } from "../state/use-atom-command";
import { BotActivityView } from "./BotActivityView";
import { BotAvatar } from "./BotAvatar";
import { BotHome, BotConversationMemory } from "./BotHome";
import { DelegatedTaskStrip } from "./DelegatedTaskStrip";
import { BotWakeBreakerStrip } from "./BotWakeBreakerStrip";
import { BotModelSummary } from "./BotModelField";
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
  useOpenBotConversation,
  type BotDialogTab,
} from "./state";

export { openBotDialog } from "./state";

const emptyBots: readonly Bot[] = [];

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
    view === "manage" || view === "conversation"
      ? "sm:max-w-[480px]"
      : view === "activity"
        ? "sm:max-w-3xl"
        : view === "new"
          ? "sm:max-w-2xl"
          : undefined;
  return (
    <Dialog
      open={state !== null}
      onOpenChange={(open) => {
        if (!open) closeBotDialog();
      }}
    >
      <DialogPopup className={popupClassName}>
        <DialogHeader>
          <DialogTitle>{m(title)}</DialogTitle>
          {view === "activity" ? (
            <DialogDescription>{m(botsMessages.activityDescription)}</DialogDescription>
          ) : null}
        </DialogHeader>
        {environmentId && state && (state.view === "manage" || state.view === "conversation") ? (
          <DialogPanel className="min-h-0">
            <ManageBots
              key={`${state.botId}:${state.tab}:${environmentId}`}
              environmentId={environmentId}
              initialBotId={state.botId}
              initialTab={state.tab}
            />
          </DialogPanel>
        ) : null}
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
}: {
  environmentId: EnvironmentId;
  initialBotId: BotId | undefined;
  initialTab: BotDialogTab | undefined;
}) {
  const m = useMessages();
  const query = useAtomValue(botEnvironment.list({ environmentId, input: {} }));
  const bots = AsyncResult.getOrElse(query, () => emptyBots);
  const [botId, setBotId] = useState(initialBotId);
  const selected = bots.find((bot) => bot.id === botId) ?? bots[0];
  const canCreate = useAtomValue(botEnvironment.create.permissionAtom(environmentId));
  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex min-w-0 items-center gap-1">
        <div
          role="group"
          aria-label={m(botsMessages.manageBot)}
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        >
          {bots.length > 1 &&
            bots.map((bot) => (
              <button
                type="button"
                key={bot.id}
                onClick={() => setBotId(bot.id)}
                aria-pressed={selected?.id === bot.id}
                className="flex max-w-36 shrink-0 cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent aria-pressed:bg-foreground/10 aria-pressed:text-foreground"
              >
                <BotAvatar avatar={bot.avatar} small />
                <bdi className="truncate">{bot.name}</bdi>
              </button>
            ))}
        </div>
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
    </div>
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
  const canToggle = useAtomValue(botEnvironment.setEnabled.permissionAtom(environmentId));
  const canRemove = useAtomValue(botEnvironment.remove.permissionAtom(environmentId));
  const setEnabled = useAtomCommand(botEnvironment.setEnabled, { reportFailure: false });
  const remove = useAtomCommand(botEnvironment.remove, { reportFailure: false });
  const canRun = useAtomValue(botEnvironment.runNow.permissionAtom(environmentId));
  const runNow = useAtomCommand(botEnvironment.runNow, { reportFailure: false });
  const gt = useGT();
  const pin = useBotPin(bot, environmentId);
  const project = useProject(scopeProjectRef(environmentId, bot.homeProjectId));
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
      onClick={() => setTab(id)}
      className="flex min-h-9 w-full cursor-pointer items-center gap-2.5 first:rounded-t-2xl last:rounded-b-2xl px-3 py-2 text-start text-sm hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&>svg]:size-4 [&>svg]:shrink-0"
    >
      {icon}
      <span className="shrink-0 font-medium">{titles[id]}</span>
      <span className="min-w-0 flex-1 truncate text-end text-xs text-muted-foreground">
        {detail}
      </span>
      <ChevronRightIcon className="text-muted-foreground/70" />
    </button>
  );
  return (
    <section className="grid min-w-0 content-start gap-3" data-bot-management-tabs>
      {tab === "settings" ? (
        <>
          <div className="grid justify-items-center">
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
          </div>
          <div className="mx-auto grid w-full max-w-[360px] grid-cols-5 gap-1 pb-1">
            <Shortcut
              icon={<PaletteIcon />}
              label={titles.appearance}
              action={() => setTab("appearance")}
            />
            <Shortcut icon={<CpuIcon />} label={titles.models} action={() => setTab("models")} />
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
          <SettingsGroup className="rounded-2xl border-transparent bg-foreground/[0.065]">
            {row("identity", <UserIcon />, bot.name)}
            {row("about", <InfoIcon />)}
            {row("instructions", <BookOpenIcon />)}
            {row(
              "home",
              <FolderIcon />,
              <bdi dir="ltr">{project?.workspaceRoot ?? m(botsMessages.none)}</bdi>,
            )}
          </SettingsGroup>
          <SettingsGroup className="rounded-2xl border-transparent bg-foreground/[0.065]">
            {row("memory", <BrainIcon />)}
            {row(
              "models",
              <CpuIcon />,
              <BotModelSummary bot={bot} environmentId={environmentId} />,
            )}
            {row("schedule", <CalendarClockIcon />, bot.schedules.length)}
            {row("runs", <HistoryIcon />)}
            {row("advanced", <Settings2Icon />)}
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
              aria-label={gt`Back`}
              onClick={() => {
                setTab("settings");
                setRunError(null);
                setError(null);
              }}
            >
              <ArrowLeftIcon />
            </Button>
            <h3 className="text-sm font-semibold">{titles[tab]}</h3>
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
  action,
  checked,
  disabled,
}: {
  icon: ReactNode;
  label: string;
  action: () => void;
  checked?: boolean;
  disabled?: boolean;
}) {
  return (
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
}
