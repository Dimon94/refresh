import { toastManager } from "../components/ui/toast";
import { useAtomValue } from "@effect/atom-react";
import type { Bot, BotGroup, EnvironmentId, UpdateBotGroupInput } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useMessages } from "gt-react";
import { useState } from "react";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogPopup,
  DialogTitle,
  DialogHeader,
  DialogPanel,
  DialogFooter,
  DialogDescription,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Switch } from "../components/ui/switch";
import { useAtomCommand } from "../state/use-atom-command";
import { botsMessages as t } from "./messages";
import { botEnvironment, openBotGroupDialog } from "./state";
import { BotAvatar } from "./BotAvatar";
import { ChevronRightIcon, ShieldCheckIcon, ArrowRightLeftIcon } from "lucide-react";

export function CoordinatorPermission({
  bot,
  environmentId,
  compact = false,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  compact?: boolean;
}) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const canEdit = useAtomValue(botEnvironment.update.permissionAtom(environmentId));
  const update = useAtomCommand(botEnvironment.update);
  const groups = useAtomValue(botEnvironment.groups.list({ environmentId, input: {} }));
  const rooms = AsyncResult.isSuccess(groups)
    ? groups.value.filter((g) => g.coordinatorBotId === bot.id).map((g) => g.name)
    : [];
  async function save() {
    setBusy(true);
    const result = await update({
      environmentId,
      input: { botId: bot.id, patch: { canManageBots: enabled } },
    });
    setBusy(false);
    if (AsyncResult.isSuccess(result)) setOpen(false);
    else toastManager.add({ type: "error", title: m(t.saveFailed) });
  }
  return (
    <>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        onClick={() => {
          setEnabled(bot.canManageBots ?? false);
          setOpen(true);
        }}
      >
        {compact ? (
          <>
            <ShieldCheckIcon />
            {m(t.managePermissions)} · {m(bot.canManageBots ? t.enabledControl : t.needsControl)}
          </>
        ) : (
          m(t.managePermissions)
        )}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {m(t.permissions)} · {bot.name}
            </DialogTitle>
            <DialogDescription>{m(t.scopeHint)}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <label className="flex items-center justify-between gap-3 text-sm">
              {m(t.controlBots)}
              <Switch checked={enabled} onCheckedChange={setEnabled} disabled={!canEdit || busy} />
            </label>
            <p className="mt-4 text-xs text-muted-foreground">{m(t.relayMembers)}</p>
            <p className="text-sm">{rooms.join(", ") || m(t.noCoordinator)}</p>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
              {m(t.cancel)}
            </Button>
            <Button
              type="button"
              onClick={() => void save()}
              disabled={!canEdit || busy || !AsyncResult.isSuccess(groups)}
            >
              {m(t.groupSaveAction)}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}

export function GroupRelay({
  group,
  environmentId,
  bot,
}: {
  group: BotGroup;
  environmentId: EnvironmentId;
  bot: Bot | undefined;
}) {
  const m = useMessages();
  const canEdit = useAtomValue(botEnvironment.groups.update.permissionAtom(environmentId));
  const update = useAtomCommand(botEnvironment.groups.update);
  const [panel, setPanel] = useState<"reset" | "raise" | null>(null);
  const [busy, setBusy] = useState(false);
  const limit = group.maxAutoRounds ?? 0,
    used = group.usedAutoRounds ?? 0;
  const [higher, setHigher] = useState("");
  const full = used >= limit;
  const allowed = bot?.canManageBots && bot.status === "enabled";
  const state = !limit
    ? t.relayOff
    : group.relayTripped
      ? t.relayTripped
      : !allowed
        ? t.needsControl
        : group.relayPaused
          ? t.relayPaused
          : full
            ? t.relayFull
            : t.relayOn;
  async function change(patch: Omit<UpdateBotGroupInput, "groupId">) {
    setBusy(true);
    const result = await update({ environmentId, input: { groupId: group.id, ...patch } });
    setBusy(false);
    if (AsyncResult.isSuccess(result)) setPanel(null);
    else toastManager.add({ type: "error", title: m(t.groupUpdateFailed) });
  }
  const disabled = busy || !canEdit;
  const configure = () =>
    openBotGroupDialog({ mode: "manage", ownerOnly: true, groupId: group.id, environmentId });
  return (
    <div className="space-y-1 py-3">
      <div className="flex items-center justify-between pl-2 text-xs text-muted-foreground">
        {m(t.coordinator)}
        <Button size="xs" variant="ghost" disabled={disabled} onClick={configure}>
          {m(t.settings)}
        </Button>
      </div>
      <button
        className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 hover:bg-accent"
        onClick={configure}
      >
        {bot && <BotAvatar avatar={bot.avatar} small />}
        <span className="truncate">{bot?.name ?? m(t.noCoordinator)}</span>
        <ChevronRightIcon className="ml-auto size-4 text-muted-foreground" />
      </button>
      {bot && (
        <button
          className="flex min-h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left hover:bg-accent"
          onClick={configure}
        >
          <ArrowRightLeftIcon className="size-4 shrink-0 text-muted-foreground" />
          {m(t.relayOn)}
          <span className="ml-auto text-xs text-muted-foreground tabular-nums">
            {limit ? used + " / " + limit + " " + m(t.rounds) : m(t.disabled)}
          </span>
        </button>
      )}
      {!!limit && bot && <CoordinatorPermission environmentId={environmentId} bot={bot} compact />}
      {state !== t.relayOn && (
        <p className="px-2.5 py-1 text-xs text-muted-foreground">
          {m(!limit ? t.manualMentions : state)}
        </p>
      )}
      {group.pendingReturn && <p className="px-2.5 text-xs">{m(t.relayPending)}</p>}
      {limit > 0 && allowed && (
        <div className="flex flex-wrap gap-1">
          {!group.relayTripped && allowed && (
            <Button
              size="xs"
              variant="ghost"
              disabled={disabled}
              onClick={() => void change({ relayAction: group.relayPaused ? "resume" : "pause" })}
            >
              {m(group.relayPaused ? t.relayResume : t.relayPause)}
            </Button>
          )}
          <Button size="xs" variant="ghost" disabled={disabled} onClick={() => setPanel("reset")}>
            {m(t.relayReset)}
          </Button>
          {full && limit < 20 && !group.relayTripped && (
            <Button
              size="xs"
              disabled={disabled}
              onClick={() => {
                setHigher(String(Math.min(20, limit + 5)));
                setPanel("raise");
              }}
            >
              {m(t.relayRaise)}
            </Button>
          )}
        </div>
      )}
      <Dialog
        open={panel !== null}
        onOpenChange={(open) => {
          if (!open) setPanel(null);
        }}
      >
        <DialogPopup className="max-w-md">
          <form
            className="contents"
            onSubmit={(event) => {
              event.preventDefault();
              void change(
                panel === "reset" ? { relayAction: "reset" } : { maxAutoRounds: Number(higher) },
              );
            }}
          >
            <DialogHeader>
              <DialogTitle>{m(panel === "reset" ? t.relayReset : t.relayRaise)}</DialogTitle>
              <DialogDescription>
                {m(panel === "reset" ? t.relayResetHint : t.raiseHint)}
              </DialogDescription>
            </DialogHeader>
            {panel === "raise" && (
              <DialogPanel>
                <label>
                  {m(t.roundLimit)}
                  <Input
                    type="number"
                    min={limit + 1}
                    max={20}
                    required
                    step={1}
                    value={higher}
                    onChange={(event) => setHigher(event.target.value)}
                  />
                </label>
              </DialogPanel>
            )}
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => setPanel(null)}>
                {m(t.cancel)}
              </Button>
              <Button type="submit" disabled={disabled}>
                {m(panel === "reset" ? t.relayReset : t.groupSaveAction)}
              </Button>
            </DialogFooter>
          </form>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
