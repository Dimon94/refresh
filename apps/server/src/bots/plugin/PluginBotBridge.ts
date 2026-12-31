import {
  DELEGATED_TASK_MOUNT_ID,
  TopicPage,
  type BotId,
  type BotScheduleProbe,
  type BotScheduleProbeOptions,
  type PluginBotBus,
  type PluginBots,
} from "@t3tools/contracts/bots";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { BotConversations, BotRegistry, BotRunService, TopicBus } from "../contract/services.ts";
import { BotDatabase } from "../BotDatabase.ts";
import { makeBotEvidence } from "../groups/botEvidence.ts";
import { listDelegatedTasks, readDelegatedTaskChain } from "../mail/BotMail.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { assertActive, guardWrite } from "../../plugins/activation.ts";
import { ServerSettingsService } from "../../serverSettings.ts";

type Capabilities = { readonly bus: PluginBotBus; readonly bots: PluginBots };
export type Factory = (pluginId: string, scope: Scope.Scope) => Capabilities;

type ProbeDefinition = {
  probe: BotScheduleProbe;
  revisions: boolean;
  explicitBots: Map<BotId, ProbeBinding>;
};
type ProbeBinding = { definition: ProbeDefinition; unregister: () => void };

const decodePage = Schema.decodeUnknownEffect(TopicPage);

export const make = Effect.gen(function* () {
  const registry = yield* BotRegistry;
  const runs = yield* BotRunService;
  const conversations = yield* BotConversations;
  const topics = yield* TopicBus;
  const botSql = yield* BotDatabase;
  const projections = yield* ProjectionStoreV2;
  const serverSettings = yield* Effect.serviceOption(ServerSettingsService);
  const evidence = makeBotEvidence(botSql, projections, (botId) =>
    // Delegated tasks are available to every Bot by default unless explicitly set to false.
    registry.list().pipe(
      Effect.flatMap((bots) => {
        const bot = bots.find((candidate) => candidate.id === botId);
        if (bot === undefined) return Effect.succeed(false);
        if (serverSettings._tag === "Some") {
          return serverSettings.value.getSettings.pipe(
            Effect.map(
              (settings) =>
                settings.projectSettingsOverrides[bot.homeProjectId]?.plugins?.[
                  DELEGATED_TASK_MOUNT_ID
                ] !== false,
            ),
          );
        }
        return Effect.succeed(true);
      }),
      Effect.catchCause(() => Effect.succeed(false)),
    ),
  );
  const context = yield* Effect.context<never>();
  const runSync = Effect.runSyncWith(context);
  const runPromise = Effect.runPromiseWith(context);
  const runFork = Effect.runForkWith(context);

  return ((pluginId, scope) => {
    const source = { kind: "plugin", pluginId } as const;
    const definitions = new Map<string, ProbeDefinition>();
    const bindings = new Map<BotId, Map<string, ProbeBinding>>();
    let knownBots = new Set<BotId>();
    let subscribed = false;
    let closed = false;

    const unbindBot = (botId: BotId, name?: string) => {
      const botBindings = bindings.get(botId);
      if (!botBindings) return;
      if (name !== undefined) {
        const entry = botBindings.get(name);
        if (!entry) return;
        botBindings.delete(name);
        if (botBindings.size === 0) bindings.delete(botId);
        entry.unregister();
        return;
      }
      bindings.delete(botId);
      for (const entry of botBindings.values()) entry.unregister();
    };

    const bind = (botId: BotId, name: string, definition: ProbeDefinition) => {
      const unregister = runSync(
        runs.registerProbe(pluginId, botId, name, definition.probe, {
          revisions: definition.revisions,
        }),
      );
      let botBindings = bindings.get(botId);
      if (!botBindings) {
        botBindings = new Map();
        bindings.set(botId, botBindings);
      }
      const binding = { definition, unregister };
      botBindings.set(name, binding);
      return binding;
    };

    const bindIfMissing = (botId: BotId, name: string, definition: ProbeDefinition) => {
      if (!bindings.get(botId)?.has(name)) bind(botId, name, definition);
    };

    const reconcileBots = (botIds: Iterable<BotId>) => {
      if (closed) return;
      const activeIds = new Set(botIds);
      for (const botId of bindings.keys()) {
        if (knownBots.has(botId) && !activeIds.has(botId)) unbindBot(botId);
      }
      knownBots = activeIds;
      for (const botId of activeIds) {
        for (const [name, definition] of definitions) bindIfMissing(botId, name, definition);
      }
    };

    const ensureSubscribed = () => {
      if (subscribed || closed) return;
      subscribed = true;
      runFork(
        registry.subscribe().pipe(
          Stream.runForEach((bots) =>
            Effect.sync(() => {
              reconcileBots(bots.map((bot) => bot.id));
            }),
          ),
        ),
      ).pipe(Fiber.runIn(scope));
    };

    runSync(
      Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          closed = true;
          for (const botBindings of bindings.values()) {
            for (const entry of botBindings.values()) entry.unregister();
          }
          bindings.clear();
          definitions.clear();
          knownBots.clear();
        }),
      ),
    );

    const registerProbe = (
      botId: BotId,
      name: string,
      probe: BotScheduleProbe,
      options?: BotScheduleProbeOptions,
    ) => {
      if (closed) throw new Error("Plugin is inactive.");
      const existing = bindings.get(botId)?.get(name);
      const current = existing?.definition ?? definitions.get(name);
      const revisions = options?.revisions === true;
      const definition: ProbeDefinition =
        current?.probe === probe && current.revisions === revisions
          ? current
          : { probe, revisions, explicitBots: new Map() };
      const binding =
        existing?.definition === definition && !definition.explicitBots.has(botId)
          ? existing
          : bind(botId, name, definition);
      definitions.set(name, definition);
      definition.explicitBots.set(botId, binding);
      ensureSubscribed();
      for (const knownBotId of knownBots) bindIfMissing(knownBotId, name, definition);

      return () => {
        if (definition.explicitBots.get(botId) !== binding) return;
        definition.explicitBots.delete(botId);
        if (definition.explicitBots.size === 0) {
          if (definitions.get(name) === definition) definitions.delete(name);
          for (const [boundBotId, botBindings] of bindings) {
            if (botBindings.get(name)?.definition === definition) unbindBot(boundBotId, name);
          }
        } else if (bindings.get(botId)?.get(name) === binding) {
          unbindBot(botId, name);
        }
      };
    };
    return {
      bus: {
        publish: guardWrite(scope, (topic, payload, opts) =>
          runPromise(
            topics
              .emit(source, {
                topic,
                payload,
                ...(opts?.dedupeKey === undefined ? {} : { dedupeKey: opts.dedupeKey }),
                ...(opts?.supersede === undefined ? {} : { supersede: opts.supersede }),
              })
              .pipe(Effect.map(({ message }) => message)),
          ),
        ),
        subscribe: (topic, handler) => {
          assertActive(scope);
          const fiber = runFork(
            topics.subscribe(topic).pipe(
              Stream.runForEach((message) =>
                Effect.tryPromise({
                  try: async () => handler(message),
                  catch: () => "handler failed" as const,
                }).pipe(
                  Effect.catch(() =>
                    Effect.logWarning("Refresh plugin topic handler failed", { pluginId, topic }),
                  ),
                ),
              ),
            ),
          ).pipe(Fiber.runIn(scope));
          return () => {
            runFork(Fiber.interrupt(fiber));
          };
        },
        read: (topic, page) =>
          runPromise(
            decodePage({ ...page, limit: page?.limit ?? 100 }).pipe(
              Effect.flatMap((page) => topics.read(topic, page)),
            ),
          ),
      },
      bots: {
        registerProbe,
        list: () => runPromise(registry.list()),
        openConversation: guardWrite(scope, (botId) =>
          runPromise(conversations.open(botId).pipe(Effect.map(({ threadId }) => ({ threadId })))),
        ),
        importTemplate: guardWrite(scope, (dir, options) =>
          runPromise(registry.importTemplate(dir, options)),
        ),
        create: guardWrite(scope, (input) => runPromise(registry.create(input, source))),
        setEnabled: guardWrite(scope, (botId, enabled) =>
          runPromise(registry.setEnabled(botId, enabled)),
        ),
        runNow: guardWrite(scope, (botId, input) => runPromise(runs.trigger(botId, source, input))),
        getRun: (runId) => runPromise(runs.get(runId)),
        readBotActivity: (botId) => runPromise(evidence.readBotActivity(botId)),
        readBotFollowUp: (botId, subjectId, openedAt) =>
          runPromise(evidence.readBotFollowUp(botId, subjectId, openedAt)),
        readTaskChain: (rootTaskIdOrTaskId) =>
          runPromise(readDelegatedTaskChain(botSql, rootTaskIdOrTaskId)),
        listDelegatedTasks: (filter) => runPromise(listDelegatedTasks(botSql, filter)),
        readCeoActivity: (botId) => runPromise(evidence.readBotActivity(botId)),
        readCeoFollowUp: (botId, subjectId, openedAt) =>
          runPromise(evidence.readBotFollowUp(botId, subjectId, openedAt)),
      },
    };
  }) satisfies Factory;
});

const offlineError = () => new Error("Plugin Bot capabilities require a running Refresh server.");
const unavailable = () => Promise.reject(offlineError());

export const offline: Factory = () => ({
  bus: {
    publish: unavailable,
    subscribe: () => {
      throw offlineError();
    },
    read: unavailable,
  },
  bots: {
    registerProbe: () => {
      throw offlineError();
    },
    list: unavailable,
    openConversation: unavailable,
    importTemplate: unavailable,
    create: unavailable,
    setEnabled: unavailable,
    runNow: unavailable,
    getRun: unavailable,
    readBotActivity: unavailable,
    readBotFollowUp: unavailable,
    readTaskChain: unavailable,
    listDelegatedTasks: unavailable,
    readCeoActivity: unavailable,
    readCeoFollowUp: unavailable,
  },
});
