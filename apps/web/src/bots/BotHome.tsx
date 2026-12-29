import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { Bot, BotMemoryFact } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages } from "gt-react";
import { useState } from "react";

import { SettingsRow, SettingsSection } from "../components/settings/settingsLayout";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { useProject } from "../state/entities";
import { useAtomCommand } from "../state/use-atom-command";
import { botsMessages } from "./messages";
import { botEnvironment, closeBotDialog } from "./state";

const homeEntries = ["AGENTS.md", "HEARTBEAT.md", ".agents/skills/", "MEMORY.md", "memory/"];

const originMessage = (origin: BotMemoryFact["origin"]) => {
  switch (origin) {
    case "explicit":
      return botsMessages.memoryOriginExplicit;
    case "inferred":
      return botsMessages.memoryOriginInferred;
    case "execution":
      return botsMessages.memoryOriginExecution;
    case "legacy":
      return botsMessages.memoryOriginLegacy;
  }
};

function formatFactDate(at: number) {
  try {
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(
      new Date(at),
    );
  } catch {
    return "";
  }
}

function BotMemorySection({ bot, environmentId }: { bot: Bot; environmentId: EnvironmentId }) {
  const m = useMessages();
  const result = useAtomValue(botEnvironment.memory({ environmentId, input: { botId: bot.id } }));
  const canLock = useAtomValue(botEnvironment.setMemoryLocked.permissionAtom(environmentId));
  const setMemoryLocked = useAtomCommand(botEnvironment.setMemoryLocked, { reportFailure: false });
  const [busyFactId, setBusyFactId] = useState<string | null>(null);
  const [confirmUnlock, setConfirmUnlock] = useState<BotMemoryFact | null>(null);

  const toggleLock = async (fact: BotMemoryFact, locked: boolean) => {
    setBusyFactId(fact.id);
    const outcome = await setMemoryLocked({
      environmentId,
      input: { botId: bot.id, factId: fact.id, locked },
    });
    setBusyFactId(null);
    if (outcome._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(botsMessages.memoryLockFailed),
        description: thrownErrorMessage(outcome.cause),
      });
    }
  };

  return (
    <>
      <div className="space-y-2">
        <SettingsSection
          title={m(botsMessages.memory)}
          headerAction={
            AsyncResult.isSuccess(result) ? (
              <span className="text-xs text-muted-foreground">
                {`${result.value.residentChars.toLocaleString()} / ${result.value.residentBudget.toLocaleString()}`}
              </span>
            ) : null
          }
        >
          {AsyncResult.isSuccess(result) ? (
            result.value.facts.length === 0 ? (
              <SettingsRow title={m(botsMessages.memoryEmpty)} />
            ) : (
              result.value.facts.map((fact) => {
                const dateLabel = formatFactDate(fact.at);
                const meta = dateLabel
                  ? `${m(originMessage(fact.origin))} · ${dateLabel}`
                  : m(originMessage(fact.origin));
                return (
                  <SettingsRow
                    key={fact.id}
                    data-bot-memory-fact={fact.id}
                    title={
                      <span className="inline-flex flex-wrap items-center gap-2">
                        <span>{fact.text}</span>
                        {fact.locked ? (
                          <Badge variant="info" size="sm">
                            {m(botsMessages.memoryLocked)}
                          </Badge>
                        ) : null}
                      </span>
                    }
                    description={meta}
                    control={
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!canLock || busyFactId === fact.id}
                        onClick={() => {
                          if (fact.locked) setConfirmUnlock(fact);
                          else void toggleLock(fact, true);
                        }}
                      >
                        {m(fact.locked ? botsMessages.memoryUnlock : botsMessages.memoryLock)}
                      </Button>
                    }
                  />
                );
              })
            )
          ) : (
            <SettingsRow
              title={m(
                result._tag === "Failure" ? botsMessages.memoryLoadFailed : botsMessages.loading,
              )}
            />
          )}
        </SettingsSection>
        <p className="px-3 text-xs text-muted-foreground sm:px-4">{m(botsMessages.memoryHint)}</p>
      </div>
      <AlertDialog
        open={confirmUnlock !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmUnlock(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{m(botsMessages.memoryUnlockTitle)}</AlertDialogTitle>
            <AlertDialogDescription>
              {confirmUnlock
                ? `“${confirmUnlock.text}”. ${m(botsMessages.memoryUnlockDescription)}`
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={<Button variant="outline">{m(botsMessages.cancel)}</Button>}
            />
            <Button
              disabled={confirmUnlock === null || busyFactId === confirmUnlock.id}
              onClick={() => {
                if (!confirmUnlock) return;
                const target = confirmUnlock;
                setConfirmUnlock(null);
                void toggleLock(target, false);
              }}
            >
              {m(botsMessages.memoryUnlock)}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

export function BotConversationMemory({
  bot,
  environmentId,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
}) {
  const m = useMessages();
  return (
    <details className="grid min-w-0 text-sm">
      <summary className="cursor-pointer rounded-xl bg-foreground/5 px-3 py-2.5 text-xs font-medium">
        {m(botsMessages.memory)} · {m(botsMessages.userProfile)}
      </summary>
      <div className="mt-3 grid min-w-0 gap-4">
        <BotMemorySection bot={bot} environmentId={environmentId} />
        <SettingsSection title={m(botsMessages.userProfile)}>
          <SettingsRow
            title={m(botsMessages.userProfileGlobalTitle)}
            description={m(botsMessages.userProfileBotReadOnly)}
            control={
              <Button
                size="xs"
                variant="outline"
                render={<Link to="/settings/bots" hash="user-profile" onClick={closeBotDialog} />}
              >
                {m(botsMessages.userProfileManageInSettings)}
              </Button>
            }
          />
        </SettingsSection>
      </div>
    </details>
  );
}

export function BotHome({ bot, environmentId }: { bot: Bot; environmentId: EnvironmentId }) {
  const m = useMessages();
  const project = useProject(scopeProjectRef(environmentId, bot.homeProjectId));
  return (
    <div className="grid min-w-0 gap-5 text-sm">
      <SettingsSection title={m(botsMessages.home)}>
        <SettingsRow
          title={m(botsMessages.templateDirectory)}
          description={
            <code className="break-all font-mono text-xs text-muted-foreground">
              {project?.workspaceRoot ?? m(botsMessages.none)}
            </code>
          }
        />
        <SettingsRow
          title={m(botsMessages.homeDetails)}
          control={
            <div className="flex flex-wrap gap-1.5">
              {homeEntries.map((entry) => (
                <Badge key={entry} variant="secondary" size="sm">
                  <span className="font-mono">{entry}</span>
                </Badge>
              ))}
            </div>
          }
        />
      </SettingsSection>
      {bot.source.kind === "template" ? (
        <BotTemplateDefinition environmentId={environmentId} templateId={bot.source.templateId} />
      ) : null}
    </div>
  );
}

function BotTemplateDefinition({
  environmentId,
  templateId,
}: {
  environmentId: EnvironmentId;
  templateId: string;
}) {
  const m = useMessages();
  const result = useAtomValue(botEnvironment.template({ environmentId, input: { templateId } }));
  return (
    <SettingsSection title={m(botsMessages.templateDefinition)}>
      {AsyncResult.isSuccess(result) ? (
        <>
          <div className="px-3 py-3 sm:px-4">
            <pre className="max-h-48 overflow-auto rounded-lg bg-muted/60 p-3 font-mono text-xs">
              {JSON.stringify(result.value.manifest, null, 2)}
            </pre>
          </div>
          {(
            [
              [botsMessages.soul, result.value.soul],
              [botsMessages.prompt, result.value.prompt],
            ] as const
          ).map(([label, value]) =>
            value === undefined ? null : (
              <details key={label} className="min-w-0 px-3 py-2.5 sm:px-4">
                <summary className="cursor-pointer text-sm font-medium text-foreground">
                  {m(label)}
                </summary>
                <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted/60 p-3 text-xs">
                  {value}
                </pre>
              </details>
            ),
          )}
        </>
      ) : (
        <SettingsRow
          title={m(result._tag === "Failure" ? botsMessages.templateFailed : botsMessages.loading)}
        />
      )}
    </SettingsSection>
  );
}
