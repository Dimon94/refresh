import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { Bot, BotGroup, BotId, EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { useMessages } from "gt-react";
import { RotateCcwIcon } from "lucide-react";
import { useState, type FormEvent } from "react";

import { SettingsGroup } from "../components/settings/SettingsGroup";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { toastManager } from "../components/ui/toast";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { useAtomCommand } from "../state/use-atom-command";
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
      <DialogPopup className="sm:max-w-lg">
        <BotGroupDialogContent
          key={`${dialog.mode}:${dialog.mode === "manage" ? dialog.groupId : "none"}`}
          environmentId={environmentId}
          mode={dialog.mode}
          groupId={dialog.mode === "manage" ? dialog.groupId : null}
        />
      </DialogPopup>
    </Dialog>
  );
}

function BotGroupDialogContent({
  environmentId,
  mode,
  groupId,
}: {
  environmentId: EnvironmentId;
  mode: "create" | "manage" | "archived";
  groupId: BotGroup["id"] | null;
}) {
  const m = useMessages();
  const botsResult = useAtomValue(botEnvironment.list({ environmentId, input: {} }));
  const groupsAtom = botEnvironment.groups.list({ environmentId, input: {} });
  const groupsResult = useAtomValue(groupsAtom);
  const refreshGroups = useAtomRefresh(groupsAtom);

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

  if (mode === "manage" && !editingGroup) {
    if (groupsResult._tag === "Initial") {
      return (
        <>
          <DialogHeader>
            <DialogTitle>{m(botsMessages.groupLoading)}</DialogTitle>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={closeBotGroupDialog}>
              {m(botsMessages.cancel)}
            </Button>
          </DialogFooter>
        </>
      );
    }
    if (groupsResult._tag === "Failure") {
      return (
        <>
          <DialogHeader>
            <DialogTitle>{m(botsMessages.manageGroupTitle)}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="flex items-center justify-between gap-2">
              <p role="alert" className="text-sm text-destructive-foreground">
                {m(botsMessages.groupLoadFailed)}
              </p>
              <Button type="button" size="xs" variant="outline" onClick={refreshGroups}>
                {m(botsMessages.avatarRetry)}
              </Button>
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={closeBotGroupDialog}>
              {m(botsMessages.close)}
            </Button>
          </DialogFooter>
        </>
      );
    }
    return (
      <>
        <DialogHeader>
          <DialogTitle>{m(botsMessages.manageGroupTitle)}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <p role="alert" className="text-sm text-destructive-foreground">
            {m(botsMessages.groupNotFound)}
          </p>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={closeBotGroupDialog}>
            {m(botsMessages.close)}
          </Button>
        </DialogFooter>
      </>
    );
  }
  return (
    <BotGroupEditorForm
      key={editingGroup?.id ?? "create"}
      environmentId={environmentId}
      editingGroup={editingGroup}
      enabledBots={bots}
      m={m}
    />
  );
}

function BotGroupEditorForm({
  environmentId,
  editingGroup,
  enabledBots,
  m,
}: {
  environmentId: EnvironmentId;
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
  const [submitting, setSubmitting] = useState(false);

  const toggleBot = (botId: BotId) => {
    setSelectedBotIds((prev) =>
      prev.includes(botId) ? prev.filter((id) => id !== botId) : [...prev, botId],
    );
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!canEdit || !trimmed || selectedBotIds.length === 0 || submitting) return;
    setSubmitting(true);
    if (editingGroup) {
      const result = await updateGroup({
        environmentId,
        input: {
          groupId: editingGroup.id,
          name: trimmed,
          memberBotIds: [...selectedBotIds],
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
          {editingGroup ? m(botsMessages.manageGroupTitle) : m(botsMessages.createGroupTitle)}
        </DialogTitle>
        <DialogDescription>
          {editingGroup
            ? m(botsMessages.manageGroupDescription)
            : m(botsMessages.createGroupDescription)}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-4">
          <div className="grid gap-1.5">
            <Label htmlFor="bot-group-name">{m(botsMessages.groupNameLabel)}</Label>
            <Input
              id="bot-group-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={m(botsMessages.groupNamePlaceholder)}
              autoFocus
              required
            />
          </div>
          <div className="grid gap-1.5">
            <Label>{m(botsMessages.groupMembersLabel)}</Label>
            {enabledBots.length === 0 ? (
              <p className="text-xs text-muted-foreground">{m(botsMessages.groupNoEnabledBots)}</p>
            ) : (
              <SettingsGroup className="max-h-56 overflow-y-auto">
                {enabledBots.map((bot) => {
                  const checked = selectedBotIds.includes(bot.id);
                  return (
                    <label
                      key={bot.id}
                      className="flex cursor-pointer items-center gap-2.5 px-3 py-2 text-sm hover:bg-accent/40"
                    >
                      <Checkbox checked={checked} onCheckedChange={() => toggleBot(bot.id)} />
                      <BotAvatar avatar={bot.avatar} small />
                      <span className="min-w-0 flex-1 truncate">{bot.name}</span>
                    </label>
                  );
                })}
              </SettingsGroup>
            )}
          </div>
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={closeBotGroupDialog}>
          {m(botsMessages.cancel)}
        </Button>
        <Button
          type="submit"
          disabled={
            !canEdit || submitting || name.trim().length === 0 || selectedBotIds.length === 0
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
