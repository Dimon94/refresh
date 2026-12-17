import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { Bot, BotGroup, BotId, EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { useMessages } from "gt-react";
import { RotateCcwIcon } from "lucide-react";
import { useState, type FormEvent } from "react";

import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { Switch } from "../components/ui/switch";
import { Input } from "../components/ui/input";
import { toastManager } from "../components/ui/toast";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { useAtomCommand } from "../state/use-atom-command";
import { CoordinatorPermission } from "./GroupRelay";
import { BotAvatar } from "./BotAvatar";
import { botsMessages } from "./messages";
import { botEnvironment, botGroupDialog, closeBotGroupDialog } from "./state";

export function BotGroupDialog() {
  const dialog = useAtomValue(botGroupDialog);
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const environmentId = dialog?.environmentId ?? primaryEnvironmentId;

  if (dialog === null || environmentId === null) return null;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeBotGroupDialog();
      }}
    >
      <DialogPopup className="max-w-md">
        <BotGroupDialogContent
          key={`${dialog.mode}:${dialog.mode === "manage" ? dialog.groupId : "none"}`}
          environmentId={environmentId}
          mode={dialog.mode}
          ownerOnly={dialog.mode === "manage" && dialog.ownerOnly === true}
          groupId={dialog.mode === "manage" ? dialog.groupId : null}
        />
      </DialogPopup>
    </Dialog>
  );
}

function BotGroupDialogContent({
  environmentId,
  mode,
  ownerOnly,
  groupId,
}: {
  environmentId: EnvironmentId;
  ownerOnly: boolean;
  mode: "create" | "manage" | "archived";
  groupId: BotGroup["id"] | null;
}) {
  const m = useMessages();
  const botsResult = useAtomValue(botEnvironment.list({ environmentId, input: {} }));
  const groupsResult = useAtomValue(botEnvironment.groups.list({ environmentId, input: {} }));

  const bots: ReadonlyArray<Bot> =
    botsResult._tag === "Success" ? botsResult.value.filter((bot) => bot.status === "enabled") : [];
  const groups: ReadonlyArray<BotGroup> = groupsResult._tag === "Success" ? groupsResult.value : [];
  const editingGroup =
    mode === "manage" && groupId !== null
      ? (groups.find((candidate) => candidate.id === groupId) ?? null)
      : null;

  if (mode === "archived") {
    return (
      <ArchivedBotGroupsPanel
        environmentId={environmentId}
        archivedGroups={groups.filter((group) => group.status === "archived")}
        bots={bots}
      />
    );
  }

  if (mode === "manage" && !editingGroup)
    return (
      <DialogHeader>
        <DialogTitle>{m(botsMessages.groupLoading)}</DialogTitle>
      </DialogHeader>
    );
  return (
    <BotGroupEditorForm
      ownerOnly={ownerOnly}
      key={editingGroup?.id ?? "create"}
      environmentId={environmentId}
      editingGroup={editingGroup}
      enabledBots={bots}
      m={m}
    />
  );
}

function BotGroupEditorForm({
  ownerOnly,
  environmentId,
  editingGroup,
  enabledBots,
  m,
}: {
  environmentId: EnvironmentId;
  ownerOnly: boolean;
  editingGroup: BotGroup | null;
  enabledBots: ReadonlyArray<Bot>;
  m: ReturnType<typeof useMessages>;
}) {
  const navigate = useNavigate();
  const canEdit = useAtomValue(
    (editingGroup ? botEnvironment.groups.update : botEnvironment.groups.create).permissionAtom(
      environmentId,
    ),
  );
  const createGroup = useAtomCommand(botEnvironment.groups.create);
  const updateGroup = useAtomCommand(botEnvironment.groups.update);
  const [name, setName] = useState(editingGroup?.name ?? "");
  const [selectedBotIds, setSelectedBotIds] = useState<ReadonlyArray<BotId>>(
    editingGroup?.memberBotIds ?? enabledBots.slice(0, 2).map((bot) => bot.id),
  );
  const [coordinator, setCoordinator] = useState(editingGroup?.coordinatorBotId ?? "");
  const [relayEnabled, setRelayEnabled] = useState((editingGroup?.maxAutoRounds ?? 0) > 0);
  const [limit, setLimit] = useState(String(editingGroup?.maxAutoRounds || 1));
  const candidates = enabledBots.filter((bot) => selectedBotIds.includes(bot.id));
  const selected = candidates.find((bot) => bot.id === coordinator);
  const items = [
    { label: m(botsMessages.noCoordinator), value: "" },
    ...candidates.map((bot) => ({ label: bot.name, value: bot.id })),
  ];
  const rounds = relayEnabled ? Number(limit) : 0;
  const invalidRelay =
    (ownerOnly || !editingGroup) &&
    relayEnabled &&
    (!selected || !Number.isInteger(rounds) || rounds < 1 || rounds > 20);
  const relay = { coordinatorBotId: selected?.id ?? null, maxAutoRounds: rounds };
  const [submitting, setSubmitting] = useState(false);

  const toggleBot = (botId: BotId) => {
    if (coordinator === botId) {
      setCoordinator("");
      setRelayEnabled(false);
    }
    setSelectedBotIds((prev) =>
      prev.includes(botId) ? prev.filter((id) => id !== botId) : [...prev, botId],
    );
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (invalidRelay || !canEdit || !trimmed || selectedBotIds.length === 0 || submitting) return;
    setSubmitting(true);
    if (editingGroup) {
      const result = await updateGroup({
        environmentId,
        input: {
          groupId: editingGroup.id,
          ...(ownerOnly ? relay : { name: trimmed, memberBotIds: [...selectedBotIds] }),
        },
      });
      setSubmitting(false);
      if (!AsyncResult.isSuccess(result)) {
        toastManager.add({
          type: "error",
          title: m(botsMessages.groupUpdateFailed),
          description: thrownErrorMessage(squashAtomCommandFailure(result), m),
        });
        return;
      }
      closeBotGroupDialog();
      return;
    }

    const result = await createGroup({
      environmentId,
      input: {
        name: trimmed,
        memberBotIds: [...selectedBotIds],
        ...relay,
      },
    });
    setSubmitting(false);
    if (!AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "error",
        title: m(botsMessages.groupCreateFailed),
        description: thrownErrorMessage(squashAtomCommandFailure(result), m),
      });
      return;
    }
    closeBotGroupDialog();
    void navigate({
      to: "/bot-groups/$environmentId/$groupId",
      params: { environmentId, groupId: result.value.id },
    });
  };

  return (
    <form className="contents" onSubmit={handleSubmit}>
      <DialogHeader>
        <DialogTitle>
          {ownerOnly
            ? m(botsMessages.coordinator)
            : editingGroup
              ? m(botsMessages.manageGroupTitle)
              : m(botsMessages.createGroupTitle)}
        </DialogTitle>
        <DialogDescription>
          {ownerOnly
            ? m(botsMessages.ownerHint)
            : editingGroup
              ? m(botsMessages.manageGroupDescription)
              : m(botsMessages.createGroupDescription)}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-4">
          {!ownerOnly && (
            <>
              {" "}
              <div className="space-y-1.5">
                <label
                  className="text-xs font-medium text-muted-foreground"
                  htmlFor="bot-group-name"
                >
                  {m(botsMessages.groupNameLabel)}
                </label>
                <Input
                  id="bot-group-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={m(botsMessages.groupNamePlaceholder)}
                  autoFocus
                  required
                />
              </div>
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-muted-foreground">
                  {m(botsMessages.groupMembersLabel)}
                </div>
                {enabledBots.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {m(botsMessages.groupNoEnabledBots)}
                  </p>
                ) : (
                  <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1">
                    {enabledBots.map((bot) => {
                      const checked = selectedBotIds.includes(bot.id);
                      return (
                        <label
                          key={bot.id}
                          className="flex cursor-pointer items-center gap-2.5 rounded-md border border-border/60 px-2.5 py-2 text-sm hover:bg-accent/40"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={editingGroup?.coordinatorBotId === bot.id}
                            onChange={() => toggleBot(bot.id)}
                            className="size-3.5 accent-primary"
                          />
                          <BotAvatar avatar={bot.avatar} small />
                          <span className="min-w-0 flex-1 truncate">{bot.name}</span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
          {(ownerOnly || !editingGroup) && (
            <>
              <div className="grid gap-3">
                <div className="grid gap-1.5">
                  <label className="text-xs" htmlFor="coordinator">
                    {m(botsMessages.coordinator)}
                  </label>
                  <Select
                    items={items}
                    value={selected?.id ?? ""}
                    onValueChange={(value) => {
                      setCoordinator(value ?? "");
                      if (!value) setRelayEnabled(false);
                    }}
                  >
                    <SelectTrigger id="coordinator">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {items.map((item) => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                {selected && (
                  <label className="flex items-center justify-between text-sm">
                    {m(botsMessages.relayOn)}
                    <Switch checked={relayEnabled} onCheckedChange={setRelayEnabled} />
                  </label>
                )}
                {selected && relayEnabled && (
                  <label className="grid gap-1.5 text-xs">
                    {m(botsMessages.roundLimit)}
                    <Input
                      type="number"
                      min={1}
                      max={20}
                      step={1}
                      required
                      value={limit}
                      onChange={(event) => setLimit(event.target.value)}
                    />
                  </label>
                )}
              </div>
              {selected && relayEnabled && (
                <p className="text-xs text-muted-foreground">{m(botsMessages.limitHint)}</p>
              )}
              {selected && (
                <div className="flex items-center justify-between rounded-lg border p-3 text-xs">
                  <span>
                    {m(
                      selected.canManageBots
                        ? botsMessages.enabledControl
                        : botsMessages.needsControl,
                    )}
                  </span>
                  <CoordinatorPermission
                    key={selected.id}
                    environmentId={environmentId}
                    bot={selected}
                  />
                </div>
              )}
            </>
          )}
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={closeBotGroupDialog}>
          {m(botsMessages.cancel)}
        </Button>
        <Button
          type="submit"
          disabled={
            !canEdit ||
            invalidRelay ||
            submitting ||
            name.trim().length === 0 ||
            selectedBotIds.length === 0
          }
        >
          {editingGroup ? m(botsMessages.groupSaveAction) : m(botsMessages.groupCreateAction)}
        </Button>
      </DialogFooter>
    </form>
  );
}

function ArchivedBotGroupsPanel({
  environmentId,
  archivedGroups,
  bots,
}: {
  environmentId: EnvironmentId;
  archivedGroups: ReadonlyArray<BotGroup>;
  bots: ReadonlyArray<Bot>;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const unarchive = useAtomCommand(botEnvironment.groups.unarchive);
  const [restoringId, setRestoringId] = useState<BotGroup["id"] | null>(null);
  const botById = new Map(bots.map((bot) => [bot.id, bot]));

  const handleRestore = async (groupId: BotGroup["id"]) => {
    setRestoringId(groupId);
    const result = await unarchive({ environmentId, input: { groupId } });
    setRestoringId(null);
    if (!AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "error",
        title: m(botsMessages.groupRestoreFailed),
        description: thrownErrorMessage(squashAtomCommandFailure(result), m),
      });
      return;
    }
    closeBotGroupDialog();
    void navigate({
      to: "/bot-groups/$environmentId/$groupId",
      params: { environmentId, groupId },
    });
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{m(botsMessages.groupArchivedRoomsLabel)}</DialogTitle>
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-2">
          {archivedGroups.length === 0 ? (
            <p className="text-sm text-muted-foreground">{m(botsMessages.noHistory)}</p>
          ) : (
            archivedGroups.map((group) => (
              <div
                key={group.id}
                className="flex items-center justify-between gap-2 rounded-md border border-border/60 px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium">{group.name}</div>
                  <div className="mt-1 flex items-center gap-1">
                    {group.memberBotIds.slice(0, 4).map((botId) => {
                      const bot = botById.get(botId);
                      return bot ? <BotAvatar key={botId} avatar={bot.avatar} small /> : null;
                    })}
                  </div>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={restoringId === group.id}
                  onClick={() => void handleRestore(group.id)}
                >
                  <RotateCcwIcon className="size-3" />
                  <span>{m(botsMessages.groupRestoreAction)}</span>
                </Button>
              </div>
            ))
          )}
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={closeBotGroupDialog}>
          {m(botsMessages.cancel)}
        </Button>
      </DialogFooter>
    </>
  );
}
