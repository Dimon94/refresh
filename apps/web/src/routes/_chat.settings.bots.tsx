import { useAtomValue } from "@effect/atom-react";
import { createFileRoute } from "@tanstack/react-router";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import {
  BOT_USER_PROFILE_MAX_CHARS,
  isBuiltInBotTemplateId,
  type Bot,
} from "@t3tools/contracts/bots";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages } from "gt-react";
import {
  BotIcon,
  FolderInputIcon,
  PaletteIcon,
  PlusIcon,
  Settings2Icon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { BotAvatar } from "../bots/BotAvatar";
import { LiveBotAvatarCustomizer } from "../bots/BotAvatarCustomizer";
import { BotModelSummary } from "../bots/BotModelField";
import { botsMessages } from "../bots/messages";
import { botEnvironment, openBotDialog } from "../bots/state";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../components/settings/settingsLayout";
import { Badge } from "../components/ui/badge";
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
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../components/ui/empty";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Switch } from "../components/ui/switch";
import { Textarea } from "../components/ui/textarea";
import { toastManager } from "../components/ui/toast";
import { usePrimaryEnvironmentId } from "../state/environments";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";

const emptyBots: readonly Bot[] = [];

function TemplateDetails({
  templateId,
  environmentId,
  onClose,
}: {
  templateId: string;
  environmentId: EnvironmentId;
  onClose: () => void;
}) {
  const m = useMessages();
  const result = useAtomValue(botEnvironment.template({ environmentId, input: { templateId } }));
  const bots = useAtomValue(botEnvironment.list({ environmentId, input: {} }));
  const canCreate = useAtomValue(botEnvironment.create.permissionAtom(environmentId));
  const usedBy = AsyncResult.getOrElse(bots, () => emptyBots)
    .filter((bot) => bot.source.kind === "template" && bot.source.templateId === templateId)
    .map(({ name }) => name);

  if (result._tag !== "Success") {
    return (
      <p className="text-sm text-muted-foreground">
        {m(result._tag === "Failure" ? botsMessages.templateFailed : botsMessages.loading)}
      </p>
    );
  }

  const { manifest, version, source } = result.value;
  return (
    <SettingsSection
      title={manifest.displayName}
      headerAction={
        <div className="flex items-center gap-1.5">
          <Button
            size="xs"
            variant="outline"
            disabled={!canCreate}
            onClick={() => openBotDialog("new", { templateId, environmentId })}
          >
            <PlusIcon />
            {m(botsMessages.createFromTemplate)}
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={m(botsMessages.close)}
            onClick={onClose}
          >
            <XIcon />
          </Button>
        </div>
      }
    >
      <SettingsRow
        title={m(botsMessages.templateSource)}
        control={
          <Badge variant="secondary" size="sm">
            {m(source === "built-in" ? botsMessages.builtIn : botsMessages.imported)}
          </Badge>
        }
      />
      <SettingsRow
        title={m(botsMessages.templateVersion)}
        description={
          <code className="break-all font-mono">
            {version.kind === "git" ? version.sha : version.sha256}
          </code>
        }
      />
      <SettingsRow
        title={m(botsMessages.defaultSchedules)}
        description={
          manifest.defaultSchedules.length ? (
            <span className="whitespace-pre-line">
              {manifest.defaultSchedules
                .map(({ cron, prompt }) => `${cron} · ${prompt}`)
                .join("\n")}
            </span>
          ) : (
            m(botsMessages.none)
          )
        }
      />
      <SettingsRow
        title={m(botsMessages.topics)}
        description={manifest.allowedTopics.join(", ") || m(botsMessages.none)}
      />
      <SettingsRow
        title={m(botsMessages.credentials)}
        description={manifest.credentialRefs.join(", ") || m(botsMessages.none)}
      />
      <SettingsRow
        title={m(botsMessages.usedBy)}
        description={usedBy.join(", ") || m(botsMessages.none)}
      />
    </SettingsSection>
  );
}

function ImportTemplateDialog({
  environmentId,
  onClose,
  onImport,
}: {
  environmentId: EnvironmentId;
  onClose: () => void;
  onImport: (templateId: string) => void;
}) {
  const m = useMessages();
  const [dir, setDir] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const importTemplate = useAtomCommand(botEnvironment.importTemplate, { reportFailure: false });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{m(botsMessages.importTemplate)}</DialogTitle>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!dir.trim() || busy) return;
            setBusy(true);
            setFailed(false);
            const result = await importTemplate({ environmentId, input: { dir: dir.trim() } });
            setBusy(false);
            if (result._tag === "Success") onImport(result.value.id);
            else setFailed(true);
          }}
        >
          <DialogPanel>
            <div className="grid gap-1.5">
              <Label htmlFor="bot-template-dir">{m(botsMessages.templateDirectory)}</Label>
              <Input
                id="bot-template-dir"
                required
                value={dir}
                onChange={(event) => setDir(event.target.value)}
              />
            </div>
            {failed ? (
              <p role="alert" className="text-sm text-destructive">
                {m(botsMessages.importFailed)}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {m(botsMessages.cancel)}
            </Button>
            <Button type="submit" disabled={busy || !dir.trim()}>
              {m(botsMessages.importTemplate)}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function TemplateSettings({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
  const canCreate = useAtomValue(botEnvironment.create.permissionAtom(environmentId));
  const canImport = useAtomValue(botEnvironment.importTemplate.permissionAtom(environmentId));
  const canReadDirectory = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const templates = useAtomValue(botEnvironment.templates({ environmentId, input: {} }));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  return (
    <>
      <SettingsSection
        title={m(botsMessages.templates)}
        headerAction={
          <Button
            size="xs"
            variant="outline"
            disabled={!canImport || !canReadDirectory}
            onClick={() => setImportOpen(true)}
          >
            <FolderInputIcon />
            {m(botsMessages.importTemplate)}
          </Button>
        }
      >
        {templates._tag === "Success" ? (
          templates.value.map((template) => {
            const isSelected = selectedId === template.id;
            return (
              <SettingsRow
                key={template.id}
                title={
                  <span className="inline-flex items-center gap-2">
                    <span>{template.displayName}</span>
                    <Badge variant="secondary" size="sm">
                      {m(
                        isBuiltInBotTemplateId(template.id)
                          ? botsMessages.builtIn
                          : botsMessages.imported,
                      )}
                    </Badge>
                  </span>
                }
                description={[
                  template.id,
                  ...template.defaultSchedules.map(({ cron }) => cron),
                ].join(" · ")}
                control={
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      size="xs"
                      variant={isSelected ? "secondary" : "ghost"}
                      onClick={() => setSelectedId(isSelected ? null : template.id)}
                    >
                      {m(botsMessages.viewTemplate)}
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canCreate}
                      onClick={() =>
                        openBotDialog("new", { templateId: template.id, environmentId })
                      }
                    >
                      <PlusIcon />
                      {m(botsMessages.newBot)}
                    </Button>
                  </div>
                }
              />
            );
          })
        ) : (
          <SettingsRow
            title={m(
              templates._tag === "Failure" ? botsMessages.templateFailed : botsMessages.loading,
            )}
          />
        )}
      </SettingsSection>
      {selectedId ? (
        <TemplateDetails
          key={selectedId}
          templateId={selectedId}
          environmentId={environmentId}
          onClose={() => setSelectedId(null)}
        />
      ) : null}
      {importOpen ? (
        <ImportTemplateDialog
          environmentId={environmentId}
          onClose={() => setImportOpen(false)}
          onImport={(id) => {
            setImportOpen(false);
            setSelectedId(id);
          }}
        />
      ) : null}
    </>
  );
}

function BotSettingsRowItem({
  bot,
  environmentId,
  isExpanded,
  onToggleExpand,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  isExpanded: boolean;
  onToggleExpand: () => void;
}) {
  const m = useMessages();
  const canToggle = useAtomValue(botEnvironment.setEnabled.permissionAtom(environmentId));
  const setEnabled = useAtomCommand(botEnvironment.setEnabled, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const enabled = bot.status === "enabled";

  const toggle = async (next: boolean) => {
    setBusy(true);
    const result = await setEnabled({ environmentId, input: { botId: bot.id, enabled: next } });
    setBusy(false);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: m(botsMessages.saveFailed) });
    }
  };

  return (
    <SettingsRow
      data-settings-bot-row={bot.id}
      title={
        <span className="inline-flex min-w-0 items-center gap-2.5">
          <BotAvatar avatar={bot.avatar} />
          <span className="truncate">{bot.name}</span>
          <Badge variant={enabled ? "success" : "secondary"} size="sm">
            {m(enabled ? botsMessages.enabled : botsMessages.disabled)}
          </Badge>
        </span>
      }
      description={<BotModelSummary bot={bot} environmentId={environmentId} />}
      control={
        <div className="flex flex-wrap items-center gap-2">
          <Button size="xs" variant={isExpanded ? "secondary" : "ghost"} onClick={onToggleExpand}>
            <PaletteIcon />
            {m(isExpanded ? botsMessages.avatarHide : botsMessages.avatarCustomize)}
          </Button>
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              openBotDialog("manage", { botId: bot.id, environmentId, tab: "settings" })
            }
          >
            <Settings2Icon />
            {m(botsMessages.settings)}
          </Button>
          <Switch
            aria-label={m(botsMessages.enabled)}
            checked={enabled}
            disabled={!canToggle || busy}
            onCheckedChange={(next) => void toggle(next)}
          />
        </div>
      }
    >
      {isExpanded ? (
        <div className="mt-3 mb-2 rounded-lg border border-border/60 bg-muted/20 p-3">
          <LiveBotAvatarCustomizer bot={bot} environmentId={environmentId} />
        </div>
      ) : null}
    </SettingsRow>
  );
}

function BotsAppearanceSettings({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
  const botsResult = useAtomValue(botEnvironment.list({ environmentId, input: {} }));
  const canCreate = useAtomValue(botEnvironment.create.permissionAtom(environmentId));
  const [expandedBotId, setExpandedBotId] = useState<string | null>(null);
  const bots = AsyncResult.getOrElse(botsResult, () => emptyBots);

  return (
    <SettingsSection
      title={m(botsMessages.name)}
      headerAction={
        <Button
          size="xs"
          variant="outline"
          disabled={!canCreate}
          onClick={() => openBotDialog("new", { environmentId })}
        >
          <PlusIcon />
          {m(botsMessages.newBot)}
        </Button>
      }
    >
      {botsResult._tag !== "Success" ? (
        <SettingsRow
          title={m(botsResult._tag === "Failure" ? botsMessages.loadFailed : botsMessages.loading)}
        />
      ) : bots.length === 0 ? (
        <Empty size="compact">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <BotIcon />
            </EmptyMedia>
            <EmptyTitle>{m(botsMessages.empty)}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      ) : (
        bots.map((bot) => (
          <BotSettingsRowItem
            key={bot.id}
            bot={bot}
            environmentId={environmentId}
            isExpanded={expandedBotId === bot.id}
            onToggleExpand={() => setExpandedBotId(expandedBotId === bot.id ? null : bot.id)}
          />
        ))
      )}
    </SettingsSection>
  );
}

function EditUserProfileDialog({
  environmentId,
  initialContent,
  onClose,
}: {
  environmentId: EnvironmentId;
  initialContent: string;
  onClose: () => void;
}) {
  const m = useMessages();
  const [content, setContent] = useState(initialContent);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const setUserProfile = useAtomCommand(botEnvironment.setUserProfile, { reportFailure: false });
  const charCount = Array.from(content).length;
  const overLimit = charCount > BOT_USER_PROFILE_MAX_CHARS;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{m(botsMessages.userProfileEditTitle)}</DialogTitle>
          <DialogDescription>{m(botsMessages.userProfileEditHint)}</DialogDescription>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={async (event) => {
            event.preventDefault();
            if (busy || overLimit) return;
            setBusy(true);
            setErrorMessage(null);
            const result = await setUserProfile({ environmentId, input: { content } });
            setBusy(false);
            if (result._tag === "Success") {
              toastManager.add({ type: "success", title: m(botsMessages.userProfileSaved) });
              onClose();
            } else {
              setErrorMessage(
                thrownErrorMessage(result.cause) || m(botsMessages.userProfileSaveFailed),
              );
            }
          }}
        >
          <DialogPanel>
            <div className="grid gap-2">
              <Textarea
                aria-label={m(botsMessages.userProfile)}
                rows={6}
                maxLength={BOT_USER_PROFILE_MAX_CHARS}
                placeholder={m(botsMessages.userProfilePlaceholder)}
                value={content}
                onChange={(event) => setContent(event.target.value)}
              />
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>{`${charCount.toLocaleString()} / ${BOT_USER_PROFILE_MAX_CHARS.toLocaleString()}`}</span>
                <span>{m(botsMessages.userProfileReadOnlyBadge)}</span>
              </div>
            </div>
            {errorMessage ? (
              <p role="alert" className="text-sm text-destructive">
                {errorMessage}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {m(botsMessages.cancel)}
            </Button>
            <Button type="submit" disabled={busy || overLimit}>
              {m(botsMessages.save)}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function UserProfileSettings({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
  const profileResult = useAtomValue(botEnvironment.userProfile({ environmentId, input: {} }));
  const canWrite = useAtomValue(botEnvironment.setUserProfile.permissionAtom(environmentId));
  const [editOpen, setEditOpen] = useState(false);
  const content = AsyncResult.isSuccess(profileResult) ? profileResult.value.content : "";
  const charCount = Array.from(content).length;

  return (
    <>
      <SettingsSection
        id="user-profile"
        title={m(botsMessages.userProfile)}
        headerAction={
          <div className="flex items-center gap-2">
            <Badge variant="info" size="sm">
              {m(botsMessages.userProfileReadOnlyBadge)}
            </Badge>
            <Button
              size="xs"
              variant="outline"
              disabled={!canWrite || profileResult._tag !== "Success"}
              onClick={() => setEditOpen(true)}
            >
              {m(botsMessages.userProfileEdit)}
            </Button>
          </div>
        }
      >
        {profileResult._tag !== "Success" ? (
          <SettingsRow
            title={m(
              profileResult._tag === "Failure"
                ? botsMessages.userProfileLoadFailed
                : botsMessages.loading,
            )}
          />
        ) : (
          <SettingsRow
            title={
              content.trim() ? (
                <span className="whitespace-pre-line font-normal">{content}</span>
              ) : (
                <span className="font-normal text-muted-foreground">
                  {m(botsMessages.userProfileEmpty)}
                </span>
              )
            }
            description={`${charCount.toLocaleString()} / ${BOT_USER_PROFILE_MAX_CHARS.toLocaleString()} · ${m(botsMessages.userProfileAppliedHint)}`}
          />
        )}
      </SettingsSection>
      {editOpen ? (
        <EditUserProfileDialog
          environmentId={environmentId}
          initialContent={content}
          onClose={() => setEditOpen(false)}
        />
      ) : null}
    </>
  );
}

function BotSettings() {
  const environmentId = usePrimaryEnvironmentId();
  return (
    <SettingsPageContainer>
      {environmentId ? (
        <>
          <BotsAppearanceSettings key={`bots-${environmentId}`} environmentId={environmentId} />
          <UserProfileSettings key={`profile-${environmentId}`} environmentId={environmentId} />
          <TemplateSettings key={environmentId} environmentId={environmentId} />
        </>
      ) : null}
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/bots")({
  component: BotSettings,
});
