import { botMentionRetryInput, isLongBotMentionReply } from "@t3tools/client-runtime/bot-mentions";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type BotMention } from "@t3tools/contracts/bots";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { part, plural, useGT } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { type ColorValue, type DimensionValue, View } from "react-native";

import { BotAvatarDot } from "../../components/BotAvatarDot";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { botEnvironment } from "../../state/bots";
import { useEnvironmentConnection } from "../../state/presentation";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOpenThreadLink } from "./useOpenThreadLink";

const COLLAPSED_REPLY_HEIGHT = 208;

export function BotMentionFeedRow(props: {
  readonly mention: BotMention;
  readonly environmentId: EnvironmentId;
  readonly userBubbleColor: ColorValue;
  readonly userBubbleMaxWidth: DimensionValue;
  readonly renderReply: (markdown: string) => ReactNode;
}) {
  const { mention } = props;
  return (
    <View className="gap-3 pb-4">
      <View className="items-end">
        <View
          className="gap-1 rounded-[20px] px-3.5 py-2.5"
          style={{ backgroundColor: props.userBubbleColor, maxWidth: props.userBubbleMaxWidth }}
        >
          <View className="flex-row items-center gap-1.5 self-start">
            <BotAvatarDot avatar={mention.botAvatar} name={mention.botName} size={16} />
            <Text
              numberOfLines={1}
              className="shrink font-t3-medium text-sm text-user-bubble-foreground"
            >
              {mention.botName}
            </Text>
          </View>
          <Text selectable className="text-base text-user-bubble-foreground">
            {mention.instruction}
          </Text>
        </View>
      </View>
      <View className="gap-3 rounded-[20px] border border-border bg-card p-4">
        <View className="flex-row items-center gap-1.5">
          <BotAvatarDot avatar={mention.botAvatar} name={mention.botName} size={16} />
          <Text numberOfLines={1} className="shrink text-xs text-foreground-muted">
            {mention.botName}
          </Text>
        </View>
        {mention.status === "completed" ? (
          <CompletedReply
            mention={mention}
            environmentId={props.environmentId}
            renderReply={props.renderReply}
          />
        ) : mention.status === "failed" ? (
          <FailedReply mention={mention} environmentId={props.environmentId} />
        ) : (
          <PendingReply mention={mention} environmentId={props.environmentId} />
        )}
      </View>
    </View>
  );
}

function PendingReply(props: {
  readonly mention: BotMention;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const { isReady, connection } = useEnvironmentConnection(props.environmentId);
  const offline = isReady && connection !== null && connection.phase !== "connected";
  const name = props.mention.botName;
  return (
    <View className="flex-row items-center gap-2" accessibilityLiveRegion="polite">
      {!offline && props.mention.status === "running" ? (
        <AppActivityIndicator size="small" />
      ) : null}
      <Text className="shrink text-sm text-foreground-muted">
        {offline
          ? gt`Connection lost. The reply will appear here when you're back online.`
          : props.mention.status === "queued"
            ? gt`${{ name }} is finishing another task. Yours is next.`
            : gt`${{ name }} is working on it…`}
      </Text>
    </View>
  );
}

function CompletedReply(props: {
  readonly mention: BotMention;
  readonly environmentId: EnvironmentId;
  readonly renderReply: (markdown: string) => ReactNode;
}) {
  const gt = useGT();
  const openThreadLink = useOpenThreadLink(props.environmentId);
  const [expanded, setExpanded] = useState(false);
  const [contextShown, setContextShown] = useState(false);
  const { mention } = props;
  const text = mention.replyText ?? "";
  const long = isLongBotMentionReply(text);
  const count = mention.contextMessageCount;
  const name = mention.botName;
  const dmThreadId = mention.dmThreadId;
  return (
    <>
      <View
        style={
          long && !expanded ? { maxHeight: COLLAPSED_REPLY_HEIGHT, overflow: "hidden" } : undefined
        }
      >
        {props.renderReply(text)}
      </View>
      {long ? (
        <View className="flex-row">
          <Button
            tone="text"
            size="compact"
            label={expanded ? gt`Show less` : gt`Show more`}
            onPress={() => setExpanded(!expanded)}
          />
        </View>
      ) : null}
      {contextShown ? (
        <Text className="text-xs text-foreground-muted">
          {count === 0
            ? gt`Only your message. This thread had no earlier messages.`
            : mention.contextTruncated
              ? gt`${plural({ count }, { one: "The last message in this thread. Long messages were shortened.", other: part`The last ${{ count }} messages in this thread. Long messages were shortened.` })}`
              : gt`${plural({ count }, { one: "The last message in this thread.", other: part`The last ${{ count }} messages in this thread.` })}`}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap items-center gap-1">
        <Button
          tone="text"
          size="compact"
          label={gt`What the bot saw`}
          onPress={() => setContextShown(!contextShown)}
        />
        {dmThreadId === null ? null : (
          <Button
            tone="text"
            size="compact"
            label={gt`Open chat with ${{ name }}`}
            onPress={() => openThreadLink(scopeThreadRef(props.environmentId, dmThreadId), name)}
          />
        )}
      </View>
    </>
  );
}

function FailedReply(props: {
  readonly mention: BotMention;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const retry = useAtomCommand(botEnvironment.mentions.retry);
  const [retrying, setRetrying] = useState(false);
  const { mention } = props;
  const name = mention.botName;
  const code = mention.errorCode ?? "unknown";
  const retryInput = botMentionRetryInput(mention);
  const retryMention = async () => {
    if (retryInput === null) return;
    setRetrying(true);
    await retry({ environmentId: props.environmentId, input: retryInput });
    setRetrying(false);
  };
  return (
    <>
      <Text accessibilityRole="alert" className="text-sm text-foreground">
        {code === "usage_limit"
          ? gt`${{ name }} has reached its usage limit. Try again later, or ask another bot.`
          : code === "bot_disabled"
            ? gt`${{ name }} is turned off. Turn it on in Settings, then try again.`
            : code === "bot_deleted"
              ? gt`${{ name }} was deleted, so it can't reply. You can ask another bot instead.`
              : code === "interrupted"
                ? gt`${{ name }} was stopped before it finished. Try again.`
                : gt`${{ name }} couldn't reply. Try again.`}
      </Text>
      {retryInput === null ? null : (
        <View className="flex-row">
          <Button
            tone="secondary"
            size="compact"
            label={gt`Try again`}
            loading={retrying}
            disabled={retrying || !canOperate}
            onPress={() => void retryMention()}
          />
        </View>
      )}
    </>
  );
}
