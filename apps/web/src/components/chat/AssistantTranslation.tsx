import { useAtomValue } from "@effect/atom-react";
import {
  MESSAGE_TRANSLATION_MAX_TEXT,
  resolveMessageTranslationLang,
} from "@t3tools/contracts/translation";
import { shouldPreserveAssistantLineBreaks } from "@t3tools/shared/assistantInsights";
import * as Cause from "effect/Cause";
import { T, useGT, Var } from "gt-react";
import { LanguagesIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { use, useSyncExternalStore } from "react";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "~/lib/utils";
import { readThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { ChatMessage } from "../../types";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { MessageCopyButton } from "./MessageCopyButton";
import {
  messageTranslationCacheKey,
  messageTranslationStore,
  type MessageTranslationEntry,
} from "./messageTranslationStore";
import { TimelineRowCtx } from "./timelineRowContext";
import { MESSAGE_HEADING_LEVEL } from "./TimelineRowParts";

function useMessageTranslationEntry(messageKey: string): MessageTranslationEntry | undefined {
  return useSyncExternalStore(
    (listener) => messageTranslationStore.subscribe(messageKey, listener),
    () => messageTranslationStore.getSnapshot(messageKey),
  );
}

function useRunMessageTranslation(messageKey: string, sourceText: string) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const settings = useClientSettings((value) => value.messageTranslation);
  const translateMessage = useAtomCommand(serverEnvironment.translateMessage);
  const threadRef = ctx.threadRef;

  return async () => {
    if (!threadRef) return;
    const cacheKey = messageTranslationCacheKey(sourceText, settings);
    if (sourceText.length > MESSAGE_TRANSLATION_MAX_TEXT) {
      const requestId = messageTranslationStore.begin(
        messageKey,
        cacheKey,
        settings.targetLanguage,
      );
      messageTranslationStore.reject(
        messageKey,
        requestId,
        cacheKey,
        settings.targetLanguage,
        gt`This message is too long to translate.`,
      );
      return;
    }
    const requestId = messageTranslationStore.begin(messageKey, cacheKey, settings.targetLanguage);
    const projectId = readThreadShell(threadRef)?.projectId;
    const exit = await translateMessage({
      environmentId: threadRef.environmentId,
      input: {
        text: sourceText,
        targetLanguage: settings.targetLanguage,
        preserveCodeAndTerms: settings.preserveCodeAndTerms,
        style: settings.style,
        customRules: settings.customRules,
        ...(projectId !== undefined ? { projectId } : {}),
      },
    });
    if (exit._tag === "Success") {
      messageTranslationStore.resolve(
        messageKey,
        requestId,
        cacheKey,
        settings.targetLanguage,
        exit.value.translatedText,
      );
      return;
    }
    const failure = Cause.squash(exit.cause);
    const detail = failure instanceof Error ? failure.message : String(failure);
    messageTranslationStore.reject(
      messageKey,
      requestId,
      cacheKey,
      settings.targetLanguage,
      detail.trim().length > 0 ? detail : gt`Could not translate message.`,
    );
  };
}

export function AssistantTranslateButton({ message }: { readonly message: ChatMessage }) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const settings = useClientSettings((value) => value.messageTranslation);
  const canTranslate = useAtomValue(
    serverEnvironment.translateMessage.permissionAtom(ctx.threadRef?.environmentId ?? null),
  );
  const messageKey = `${ctx.routeThreadKey}:${message.id}`;
  const entry = useMessageTranslationEntry(messageKey);
  const runTranslation = useRunMessageTranslation(messageKey, message.text);

  if (!settings.enabled || !ctx.threadRef || !canTranslate || !message.text.trim()) return null;

  const cacheKey = messageTranslationCacheKey(message.text, settings);
  const hasCurrentTranslation = entry?.status === "ready" && entry.cacheKey === cacheKey;
  const expanded = hasCurrentTranslation && entry.visible;
  const loading = entry?.status === "loading";
  const label = loading
    ? gt`Translating…`
    : expanded
      ? gt`Hide translation`
      : hasCurrentTranslation
        ? gt`Show translation`
        : gt`Translate message`;

  const handleClick = () => {
    if (loading) return;
    if (hasCurrentTranslation) {
      messageTranslationStore.setVisible(messageKey, !entry.visible);
      return;
    }
    void runTranslation();
  };

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="xs"
          variant={expanded ? "ghost" : "ghost-muted"}
          disabled={loading}
          aria-label={label}
          aria-pressed={expanded}
          onClick={handleClick}
        />
      }
      label={label}
    >
      <LanguagesIcon className={cn("size-3", loading && "motion-safe:animate-pulse")} />
    </SharedTooltipTrigger>
  );
}

export function AssistantTranslationPanel({ message }: { readonly message: ChatMessage }) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const settings = useClientSettings((value) => value.messageTranslation);
  const messageKey = `${ctx.routeThreadKey}:${message.id}`;
  const entry = useMessageTranslationEntry(messageKey);
  const runTranslation = useRunMessageTranslation(messageKey, message.text);

  if (!settings.enabled || !entry || !entry.visible) return null;

  const translatedLang = resolveMessageTranslationLang(entry.targetLanguage);

  return (
    <div
      data-assistant-translation={message.id}
      className="mt-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-sm"
    >
      <div className="mb-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <LanguagesIcon className="size-3 shrink-0" />
          <span className="truncate">
            {entry.status === "loading" ? (
              <T>
                Translating to <Var>{entry.targetLanguage}</Var>…
              </T>
            ) : entry.status === "error" ? (
              <T>Translation failed</T>
            ) : (
              <T>
                Translated · <Var>{entry.targetLanguage}</Var>
              </T>
            )}
          </span>
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {entry.status === "ready" ? (
            <>
              <MessageCopyButton
                text={entry.translatedText}
                label={gt`Copy translation`}
                variant="ghost"
              />
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-muted"
                    aria-label={gt`Retranslate`}
                    onClick={() => void runTranslation()}
                  />
                }
                label={gt`Retranslate`}
              >
                <RefreshCwIcon className="size-3" />
              </SharedTooltipTrigger>
            </>
          ) : entry.status === "error" ? (
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              onClick={() => void runTranslation()}
            >
              <RefreshCwIcon className="size-3" />
              <T>Retry</T>
            </Button>
          ) : null}
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="xs"
                variant="ghost-muted"
                aria-label={gt`Hide translation`}
                onClick={() => messageTranslationStore.dismiss(messageKey)}
              />
            }
            label={gt`Hide translation`}
          >
            <XIcon className="size-3" />
          </SharedTooltipTrigger>
        </div>
      </div>

      {entry.status === "error" ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {entry.error}
        </p>
      ) : entry.status === "ready" ? (
        <div lang={translatedLang}>
          <ChatMarkdown
            text={entry.translatedText}
            cwd={ctx.markdownCwd}
            threadRef={ctx.threadRef ?? undefined}
            lineBreaks={shouldPreserveAssistantLineBreaks(entry.translatedText)}
            headingLevelOffset={MESSAGE_HEADING_LEVEL}
          />
        </div>
      ) : null}
    </div>
  );
}
