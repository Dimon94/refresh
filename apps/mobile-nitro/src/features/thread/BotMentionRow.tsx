import { useAtomValue } from "@effect/atom-react";
import { botMentionRetryInput, isLongBotMentionReply } from "@t3tools/client-runtime/bot-mentions";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type BotMention } from "@t3tools/contracts/bots";
import { msg, part, plural } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useContext, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { botEnvironment } from "../../state/bots.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { BotAvatar } from "../../ui/BotAvatar.tsx";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { MessageMarkdown } from "./MessageMarkdown.tsx";
import { formatMessageTime, TimelineContext } from "./Timeline.tsx";

const COLLAPSED_REPLY_HEIGHT = 208;
const OUTER_LAYOUT = { paddingTop: 14, paddingBottom: 8, gap: 12 } as const;
const BUBBLE_ROW_LAYOUT = { paddingLeft: 56, paddingRight: 16, alignItems: "flex-end" } as const;
const BUBBLE_LAYOUT = {
  gap: 6,
  paddingLeft: 14,
  paddingRight: 14,
  paddingTop: 10,
  paddingBottom: 10,
} as const;
const CHIP_LAYOUT = {
  flexDirection: "row",
  alignItems: "center",
  alignSelf: "flex-start",
  gap: 4,
  paddingLeft: 4,
  paddingRight: 8,
  paddingTop: 2,
  paddingBottom: 2,
} as const;
const CARD_LAYOUT = {
  borderWidth: 1,
  marginLeft: 16,
  marginRight: 16,
  gap: 10,
  paddingLeft: 14,
  paddingRight: 14,
  paddingTop: 12,
  paddingBottom: 12,
} as const;
const HEADER_LAYOUT = { flexDirection: "row", alignItems: "center", gap: 6 } as const;
const ACTIONS_LAYOUT = { flexDirection: "row", flexWrap: "wrap", gap: 8 } as const;

function useTimeline() {
  const actions = useContext(TimelineContext);
  if (actions === null) throw new Error("Timeline rows render inside TimelineContext");
  return actions;
}

/** The origin thread's view of one `@bot` message: the user's line, then the bot's reply card. */
export function BotMentionRow(props: { readonly mention: BotMention }) {
  const theme = useTheme();
  const { mention } = props;
  return (
    <View layout={OUTER_LAYOUT}>
      <View layout={BUBBLE_ROW_LAYOUT}>
        <View layout={BUBBLE_LAYOUT} style={{ background: theme.userBubble, cornerRadius: 20 }}>
          <View
            layout={CHIP_LAYOUT}
            style={{ background: `${theme.userBubbleForeground}20`, cornerRadius: 10 }}
          >
            <BotAvatar avatar={mention.botAvatar} size={14} />
            <Text
              fontSize={13}
              fontWeight="medium"
              color={theme.userBubbleForeground}
              numberOfLines={1}
            >
              {mention.botName}
            </Text>
          </View>
          <Text fontSize={16} lineHeight={22} color={theme.userBubbleForeground}>
            {mention.instruction}
          </Text>
        </View>
      </View>
      <View
        layout={CARD_LAYOUT}
        style={{
          background: theme.card,
          cornerRadius: 14,
          borderColor: theme.borderSubtle,
        }}
      >
        <View layout={HEADER_LAYOUT}>
          <BotAvatar avatar={mention.botAvatar} size={16} />
          <Text fontSize={13} color={theme.muted} numberOfLines={1} layout={{ flexShrink: 1 }}>
            {mention.botName}
          </Text>
          {mention.status === "completed" && mention.completedAt !== null ? (
            <Text fontSize={13} color={theme.tertiary}>
              {formatMessageTime(mention.completedAt)}
            </Text>
          ) : null}
        </View>
        {mention.status === "completed" ? (
          <CompletedReply mention={mention} />
        ) : mention.status === "failed" ? (
          <FailedReply mention={mention} />
        ) : (
          <PendingReply mention={mention} />
        )}
      </View>
    </View>
  );
}

function PendingReply(props: { readonly mention: BotMention }) {
  const theme = useTheme();
  const m = useMessages();
  const { threadRef } = useTimeline();
  const offline = useAtomValue(
    environmentPresentations.presentationAtom(threadRef.environmentId),
    (presentation) => presentation !== null && presentation.connection.phase !== "connected",
  );
  const name = props.mention.botName;
  return (
    <View layout={HEADER_LAYOUT}>
      {!offline && props.mention.status === "running" ? (
        <ActivityIndicator layout={{ width: 14, height: 14 }} />
      ) : null}
      <Text fontSize={15} lineHeight={21} color={theme.muted} layout={{ flexShrink: 1 }}>
        {offline
          ? m(msg("Connection lost. The reply will appear here when you're back online."))
          : props.mention.status === "queued"
            ? m(msg`${{ name }} is finishing another task. Yours is next.`)
            : m(msg`${{ name }} is working on it…`)}
      </Text>
    </View>
  );
}

function CompletedReply(props: { readonly mention: BotMention }) {
  const theme = useTheme();
  const m = useMessages();
  const { threadRef, workspaceRoot } = useTimeline();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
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
        layout={
          long && !expanded ? { maxHeight: COLLAPSED_REPLY_HEIGHT, overflow: "hidden" } : undefined
        }
      >
        <MessageMarkdown threadRef={threadRef} workspaceRoot={workspaceRoot} text={text} />
      </View>
      {long ? (
        <View layout={{ flexDirection: "row" }}>
          <Button
            compact
            tone="text"
            label={expanded ? m(msg("Show less")) : m(msg("Show more"))}
            onPress={() => setExpanded(!expanded)}
          />
        </View>
      ) : null}
      {contextShown ? (
        <Text fontSize={13} lineHeight={18} color={theme.muted}>
          {count === 0
            ? m(msg("Only your message. This thread had no earlier messages."))
            : mention.contextTruncated
              ? m(
                  msg`${plural({ count }, { one: "The last message in this thread. Long messages were shortened.", other: part`The last ${{ count }} messages in this thread. Long messages were shortened.` })}`,
                )
              : m(
                  msg`${plural({ count }, { one: "The last message in this thread.", other: part`The last ${{ count }} messages in this thread.` })}`,
                )}
        </Text>
      ) : null}
      <View layout={ACTIONS_LAYOUT}>
        <Button
          compact
          tone="text"
          label={m(msg("What the bot saw"))}
          onPress={() => setContextShown(!contextShown)}
        />
        {dmThreadId === null ? null : (
          <Button
            compact
            tone="text"
            label={m(msg`Open chat with ${{ name }}`)}
            onPress={() =>
              navigation.push("Thread", {
                environmentId: threadRef.environmentId,
                threadId: dmThreadId,
                title: name,
                subtitle: "",
              })
            }
          />
        )}
      </View>
    </>
  );
}

function FailedReply(props: { readonly mention: BotMention }) {
  const theme = useTheme();
  const m = useMessages();
  const { threadRef } = useTimeline();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const [retrying, setRetrying] = useState(false);
  const { mention } = props;
  const name = mention.botName;
  const code = mention.errorCode ?? "unknown";
  const retryInput = botMentionRetryInput(mention);
  const retry = async () => {
    if (retryInput === null) return;
    setRetrying(true);
    await runAtomCommand(appAtomRegistry, botEnvironment.mentions.retry, {
      environmentId: threadRef.environmentId,
      input: retryInput,
    });
    setRetrying(false);
  };
  return (
    <>
      <Text fontSize={15} lineHeight={21} color={theme.foreground}>
        {code === "usage_limit"
          ? m(msg`${{ name }} has reached its usage limit. Try again later, or ask another bot.`)
          : code === "bot_disabled"
            ? m(msg`${{ name }} is turned off. Turn it on in Settings, then try again.`)
            : code === "bot_deleted"
              ? m(msg`${{ name }} was deleted, so it can't reply. You can ask another bot instead.`)
              : code === "interrupted"
                ? m(msg`${{ name }} was stopped before it finished. Try again.`)
                : m(msg`${{ name }} couldn't reply. Try again.`)}
      </Text>
      {retryInput === null ? null : (
        <View layout={ACTIONS_LAYOUT}>
          <Button
            compact
            label={m(msg("Try again"))}
            disabled={retrying || !canOperate}
            onPress={() => void retry()}
          />
        </View>
      )}
    </>
  );
}
