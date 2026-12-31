import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { BotManagementWsRpcs, BotRunWsRpcs } from "@t3tools/contracts/refreshRpc";
import {
  isBuiltInBotTemplateId,
  type BotAvatar,
  type BotMention,
  type TemplateManifest,
} from "@t3tools/contracts/bots";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcInstrumentation from "../observability/RpcInstrumentation.ts";

import * as BotDatabase from "./BotDatabase.ts";
import {
  BotBoardService,
  botBoardLayer,
  BotConversations,
  botConversationsLayer,
  BotGroups,
  botGroupsLayer,
  BotMentions,
  botMentionsLayer,
  botManagementLayer,
  botMemoryLayer,
  BotMemoryService,
  BotRegistry,
  botRunLayer,
  BotRunService,
  BotThreadGuard,
  botThreadGuardLayer,
  botUserTodosLayer,
  BotUserTodosService,
  BuiltInDesk,
  builtInDeskLayer,
  structuredMemoryLayer,
  StructuredMemoryService,
  TemplateLoader,
} from "./contract/services.ts";
import { CanReadInboxSourceThread } from "./desk/inbox.ts";
import { listDelegatedTasks, readDelegatedTaskChain } from "./mail/BotMail.ts";

export type BotWsServices =
  | BotDatabase.BotDatabase
  | BotRegistry
  | TemplateLoader
  | BotConversations
  | BotRunService
  | BuiltInDesk
  | BotThreadGuard
  | BotMemoryService
  | StructuredMemoryService
  | BotUserTodosService
  | BotBoardService;

const ServerWsRpcGroup = WsRpcGroup.middleware(RpcInstrumentation.RpcInstrumentation);
type ServerWsRpc = RpcGroup.Rpcs<typeof ServerWsRpcGroup>;
export type BotManagementRpcTag = (
  | typeof BotManagementWsRpcs
  | typeof BotRunWsRpcs
)[number]["_tag"];
type BotManagementRpc = Extract<ServerWsRpc, { readonly _tag: BotManagementRpcTag }>;

const botManagementTags = new Set<string>(
  [...BotManagementWsRpcs, ...BotRunWsRpcs].map((rpc) => rpc._tag),
);

export const isBotManagementRpc = (rpc: ServerWsRpc): rpc is BotManagementRpc =>
  botManagementTags.has(rpc._tag);

const BotManagementWsRpcGroup = RpcGroup.make(
  ...Array.from(ServerWsRpcGroup.requests.values()).filter(isBotManagementRpc),
);

export const botWsLayer = Layer.mergeAll(
  BotDatabase.layer,
  botManagementLayer,
  botConversationsLayer,
  botGroupsLayer,
  botMentionsLayer,
  botRunLayer,
  builtInDeskLayer,
  botThreadGuardLayer,
  botMemoryLayer,
  structuredMemoryLayer,
  botUserTodosLayer,
  botBoardLayer,
);

class SupportsRefreshAvatar extends Context.Reference<boolean>("t3/bots/SupportsRefreshAvatar", {
  defaultValue: () => false,
}) {}

const layerBotManagementWsRpc = BotManagementWsRpcGroup.toLayer(
  Effect.gen(function* () {
    const refreshAvatar = yield* SupportsRefreshAvatar;
    const forClient = (avatar: BotAvatar): BotAvatar =>
      !refreshAvatar && avatar.shape === "refresh" ? { ...avatar, shape: "donut" } : avatar;
    const presentBot = <T extends { readonly avatar: BotAvatar }>(bot: T) =>
      refreshAvatar ? bot : { ...bot, avatar: forClient(bot.avatar) };
    const presentMention = (mention: BotMention) =>
      refreshAvatar ? mention : { ...mention, botAvatar: forClient(mention.botAvatar) };
    const presentTemplate = (template: TemplateManifest) =>
      refreshAvatar || !template.defaultAvatar
        ? template
        : { ...template, defaultAvatar: forClient(template.defaultAvatar) };
    const botSql = yield* BotDatabase.BotDatabase;
    const bots = yield* BotRegistry;
    const templates = yield* TemplateLoader;
    const conversations = yield* BotConversations;
    const groups = yield* BotGroups;
    const mentions = yield* BotMentions;
    const runs = yield* BotRunService;
    const desk = yield* BuiltInDesk;
    const canReadInboxSourceThread = yield* CanReadInboxSourceThread;
    const threadGuard = yield* BotThreadGuard;
    const botMemory = yield* BotMemoryService;
    const structuredMemory = yield* StructuredMemoryService;
    const userTodos = yield* BotUserTodosService;
    const botBoard = yield* BotBoardService;
    return {
      [WS_METHODS.botsHandTo]: ({ botId, threadId }) =>
        threadGuard.handTo(botId, threadId, { kind: "user" }),
      [WS_METHODS.botThreadAttribution]: (input) =>
        threadGuard.attribution(input).pipe(Effect.map((bot) => bot && presentBot(bot))),
      [WS_METHODS.botsList]: () => bots.list().pipe(Effect.map((rows) => rows.map(presentBot))),
      [WS_METHODS.botsSubscribe]: () =>
        Stream.merge(
          bots.subscribe(),
          conversations.changes.pipe(Stream.mapEffect(bots.list)),
        ).pipe(Stream.map((rows) => rows.map(presentBot))),
      [WS_METHODS.botRunsSubscribe]: ({ botId, page }) =>
        Stream.merge(
          runs.subscribe(botId).pipe(Stream.map(() => undefined)),
          Stream.succeed(undefined),
        ).pipe(Stream.mapEffect(() => runs.listForBot(botId, page))),
      [WS_METHODS.botRunsSubscribeRunning]: ({ includePending }) =>
        Stream.merge(
          runs.subscribe().pipe(Stream.map(() => undefined)),
          Stream.succeed(undefined),
        ).pipe(Stream.mapEffect(() => runs.listRunning(includePending))),
      [WS_METHODS.botsCreate]: (input) =>
        bots.create(input, { kind: "user" }).pipe(Effect.map(presentBot)),
      [WS_METHODS.botsUpdate]: ({ botId, patch }) =>
        bots
          .update(botId, patch, { preserveRefreshShape: !refreshAvatar })
          .pipe(Effect.map(presentBot)),
      [WS_METHODS.botsSetEnabled]: ({ botId, enabled }) =>
        bots.setEnabled(botId, enabled).pipe(Effect.map(presentBot)),
      [WS_METHODS.botSchedulesSetEnabled]: ({ botId, scheduleId, enabled }) =>
        bots.setScheduleEnabled(botId, scheduleId, enabled).pipe(Effect.map(presentBot)),
      [WS_METHODS.botsRemove]: ({ botId }) => bots.remove(botId),
      [WS_METHODS.botsResetWakeBreaker]: ({ botId }) =>
        runs.resetWakeBreaker(botId).pipe(Effect.andThen(bots.get(botId)), Effect.map(presentBot)),
      [WS_METHODS.botTemplatesList]: () =>
        templates.list().pipe(Effect.map((rows) => rows.map(presentTemplate))),
      [WS_METHODS.botTemplatesGet]: ({ templateId }) =>
        templates.load(templateId).pipe(
          Effect.map(({ manifest, version, soul, prompt }) => ({
            manifest: presentTemplate(manifest),
            version,
            soul,
            prompt,
            source: isBuiltInBotTemplateId(templateId)
              ? ("built-in" as const)
              : ("imported" as const),
          })),
        ),
      [WS_METHODS.botTemplatesImport]: ({ dir, syncExistingBots }) =>
        bots
          .importTemplate(dir, syncExistingBots === undefined ? undefined : { syncExistingBots })
          .pipe(Effect.map(presentTemplate)),
      [WS_METHODS.botsOpenConversation]: ({ botId, initialMessage }) =>
        conversations.open(
          botId,
          initialMessage === undefined ? undefined : { ...initialMessage, creationSource: "web" },
        ),
      [WS_METHODS.botsResetConversation]: ({ botId, expectedThreadId }) =>
        conversations.resetConversation(botId, expectedThreadId),
      [WS_METHODS.botsClearConversation]: ({ botId, expectedThreadId }) =>
        conversations.clearActiveConversation(botId, expectedThreadId),
      [WS_METHODS.botsListThreads]: ({ botId }) => conversations.listThreads(botId),
      [WS_METHODS.botRunsTrigger]: ({ botId }) =>
        runs.trigger(botId, { kind: "manual", by: "user" }),
      [WS_METHODS.botRunsGet]: ({ runId }) => runs.get(runId),
      [WS_METHODS.botRunsList]: ({ botId, page }) => runs.listForBot(botId, page),
      [WS_METHODS.botActivityList]: ({ filter, page }) =>
        desk.listActivitySummaries(filter, { ...page, limit: Math.min(200, page.limit) }),
      [WS_METHODS.botActivityGet]: ({ messageId }) => desk.getActivity(messageId),
      [WS_METHODS.botActivitySubscribe]: () => desk.activityRevision(),
      [WS_METHODS.botActivityUndo]: ({ messageId }) => desk.undo(messageId),
      [WS_METHODS.botInboxList]: ({ state, page }) => desk.listInbox(state, page),
      [WS_METHODS.botInboxSubscribeThread]: ({ threadId }) => desk.subscribeThreadInbox(threadId),
      [WS_METHODS.botInboxDecide]: ({ messageId, decision }) => desk.decide(messageId, decision),
      [WS_METHODS.botInboxPendingCount]: () => desk.pendingInboxCount(),
      [WS_METHODS.botInboxSourceOf]: ({ messageId }) =>
        desk
          .sourceOf(messageId)
          .pipe(Effect.provideService(CanReadInboxSourceThread, canReadInboxSourceThread)),
      [WS_METHODS.botGroupsSubscribe]: () => groups.subscribe(),
      [WS_METHODS.botGroupsSubscribeRoom]: ({ groupId }) => groups.subscribeRoom(groupId),
      [WS_METHODS.botGroupsCreate]: (input) => groups.create(input),
      [WS_METHODS.botGroupsUpdate]: (input) => groups.update(input),
      [WS_METHODS.botGroupsArchive]: ({ groupId }) => groups.archive(groupId),
      [WS_METHODS.botGroupsUnarchive]: ({ groupId }) => groups.unarchive(groupId),
      [WS_METHODS.botGroupsSendMessage]: (input) => groups.sendMessage(input),
      [WS_METHODS.botGroupsCancelQueue]: ({ groupId }) => groups.cancelQueue(groupId),
      [WS_METHODS.botGroupsClearContext]: ({ groupId }) => groups.clearContext(groupId),
      [WS_METHODS.botGroupsRevokeLegacyRelay]: ({ groupId }) => groups.revokeLegacyRelay(groupId),
      [WS_METHODS.botMentionsSummon]: (input) =>
        mentions.summon(input).pipe(Effect.map(presentMention)),
      [WS_METHODS.botMentionsRetry]: (input) =>
        mentions.retry(input).pipe(Effect.map(presentMention)),
      [WS_METHODS.botMentionsListThread]: ({ threadId }) =>
        mentions.listThread(threadId).pipe(Effect.map((rows) => rows.map(presentMention))),
      [WS_METHODS.botMentionsSubscribeThread]: ({ threadId }) =>
        mentions.subscribeThread(threadId).pipe(Stream.map((rows) => rows.map(presentMention))),
      [WS_METHODS.botMemoryList]: ({ botId }) => botMemory.list(botId),
      [WS_METHODS.botMemorySetLocked]: ({ botId, factId, locked }) =>
        botMemory.setLocked(botId, factId, locked),
      [WS_METHODS.botStructuredMemoryList]: (input) => structuredMemory.list(input),
      [WS_METHODS.botStructuredMemorySearch]: (input) => structuredMemory.search(input),
      [WS_METHODS.botStructuredMemoryConfirm]: (input) => structuredMemory.confirm(input),
      [WS_METHODS.botStructuredMemorySupersede]: (input) => structuredMemory.supersede(input),
      [WS_METHODS.botStructuredMemoryRevoke]: (input) => structuredMemory.revoke(input),
      [WS_METHODS.botWakeQueueStatus]: ({ botId }) => runs.getWakeQueueStatus(botId),
      [WS_METHODS.botUserProfileGet]: () => botMemory.getUserProfile(),
      [WS_METHODS.botUserProfileSet]: ({ content }) => botMemory.setUserProfile(content),
      [WS_METHODS.botTodosSubscribe]: ({ botId }) => userTodos.subscribe(botId),
      [WS_METHODS.botTodosHistory]: (input) => userTodos.listHistory(input),
      [WS_METHODS.botTodosUpsert]: (input) => userTodos.upsert(input),
      [WS_METHODS.botTodosToggle]: (input) => userTodos.toggle(input),
      [WS_METHODS.botTodosDismiss]: (input) => userTodos.dismiss(input),
      [WS_METHODS.delegatedTasksChain]: ({ taskId }) => readDelegatedTaskChain(botSql, taskId),
      [WS_METHODS.delegatedTasksList]: (filter) => listDelegatedTasks(botSql, filter),
      [WS_METHODS.botBoardSubscribe]: (input) => botBoard.subscribe(input),
      [WS_METHODS.botBoardSnapshot]: (input) => botBoard.snapshot(input),
      [WS_METHODS.botBoardCreate]: (input) => botBoard.create(input, "user"),
      [WS_METHODS.botBoardUpdate]: (input) => botBoard.update(input),
      [WS_METHODS.botBoardMove]: (input) => botBoard.move(input),
      [WS_METHODS.botBoardApprove]: (input) => botBoard.approve(input),
      [WS_METHODS.botBoardDismiss]: (input) => botBoard.dismiss(input),
      [WS_METHODS.botBoardArchive]: (input) => botBoard.archive(input),
      [WS_METHODS.botBoardRestore]: (input) => botBoard.restore(input),
    };
  }),
);

export const makeBotWsRpcLayer = (
  scopes: ReadonlyArray<string>,
  botServices?: Context.Context<BotWsServices>,
  refreshAvatar = false,
) =>
  layerBotManagementWsRpc.pipe(
    Layer.provide(Layer.succeed(SupportsRefreshAvatar, refreshAvatar)),
    Layer.provide(
      Layer.succeed(CanReadInboxSourceThread, scopes.includes(AuthOrchestrationReadScope)),
    ),
    Layer.provide(botServices ? Layer.succeedContext(botServices) : botWsLayer),
  );

export const readBotWsServices = Effect.gen(function* () {
  return Context.make(BotDatabase.BotDatabase, yield* BotDatabase.BotDatabase).pipe(
    Context.add(BotRegistry, yield* BotRegistry),
    Context.add(TemplateLoader, yield* TemplateLoader),
    Context.add(BotConversations, yield* BotConversations),
    Context.add(BotRunService, yield* BotRunService),
    Context.add(BuiltInDesk, yield* BuiltInDesk),
    Context.add(BotThreadGuard, yield* BotThreadGuard),
    Context.add(BotMemoryService, yield* BotMemoryService),
    Context.add(StructuredMemoryService, yield* StructuredMemoryService),
    Context.add(BotUserTodosService, yield* BotUserTodosService),
    Context.add(BotBoardService, yield* BotBoardService),
  );
});
