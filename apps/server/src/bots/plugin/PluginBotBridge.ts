import {
  TopicPage,
  type BotId,
  type BotScheduleProbe,
  type PluginBotBus,
  type PluginBots,
} from "@t3tools/contracts/bots";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  BotConversations,
  BotRegistry,
  BotRunService,
  TemplateLoader,
  TopicBus,
} from "../contract/services.ts";
import { BotDatabase } from "../BotDatabase.ts";
import { makeCeoEvidence } from "../groups/ceoEvidence.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";

type Capabilities = { readonly bus: PluginBotBus; readonly bots: PluginBots };
export type Factory = (pluginId: string, scope: Scope.Scope) => Capabilities;

const decodePage = Schema.decodeUnknownEffect(TopicPage);

export const make = Effect.gen(function* () {
  const registry = yield* BotRegistry;
  const templates = yield* TemplateLoader;
  const runs = yield* BotRunService;
  const conversations = yield* BotConversations;
  const topics = yield* TopicBus;
  const botSql = yield* BotDatabase;
  const projections = yield* ProjectionStoreV2;
  const evidence = makeCeoEvidence(botSql, projections, (botId) =>
    // BotRegistry's service surface has no single-bot read, so the bridge resolves the
    // mount flag through the same list read the registry composes from server settings;
    // any failure or defect means unverifiable evidence, read as unmounted.
    registry.list().pipe(
      Effect.map((bots) => bots.find((bot) => bot.id === botId)?.mail?.mounted === true),
      Effect.catchCause(() => Effect.succeed(false)),
    ),
  );
  const context = yield* Effect.context<never>();
  const runSync = Effect.runSyncWith(context);
  const runPromise = Effect.runPromiseWith(context);
  const runFork = Effect.runForkWith(context);

  return ((pluginId, scope) => {
    const source = { kind: "plugin", pluginId } as const;
    const definitions = new Map<string, { probe: BotScheduleProbe; explicitBots: Set<BotId> }>();
    const bindings = new Map<
      BotId,
      Map<string, { probe: BotScheduleProbe; unregister: () => void }>
    >();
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

    const bindIfMissing = (botId: BotId, name: string, probe: BotScheduleProbe) => {
      if (closed || bindings.get(botId)?.has(name)) return;
      const unregister = runSync(runs.registerProbe(pluginId, botId, name, probe));
      let botBindings = bindings.get(botId);
      if (!botBindings) {
        botBindings = new Map();
        bindings.set(botId, botBindings);
      }
      botBindings.set(name, { probe, unregister });
    };

    const reconcileBots = (botIds: Iterable<BotId>) => {
      if (closed) return;
      const activeIds = new Set(botIds);
      for (const botId of bindings.keys()) {
        if (knownBots.has(botId) && !activeIds.has(botId)) unbindBot(botId);
      }
      knownBots = activeIds;
      for (const botId of activeIds) {
        for (const [name, { probe }] of definitions) bindIfMissing(botId, name, probe);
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

    const registerProbe = (botId: BotId, name: string, probe: BotScheduleProbe) => {
      if (closed) throw new Error("Plugin is inactive.");
      const existing = bindings.get(botId)?.get(name);
      const currentDef = definitions.get(name);
      const alreadyExplicit = currentDef?.probe === probe && currentDef.explicitBots.has(botId);

      let entry: { probe: BotScheduleProbe; unregister: () => void };
      if (!alreadyExplicit && existing?.probe === probe) {
        entry = existing;
      } else {
        const unregister = runSync(runs.registerProbe(pluginId, botId, name, probe));
        let botBindings = bindings.get(botId);
        if (!botBindings) {
          botBindings = new Map();
          bindings.set(botId, botBindings);
        }
        entry = { probe, unregister };
        botBindings.set(name, entry);
      }

      let def = definitions.get(name);
      if (!def || def.probe !== probe) {
        def = { probe, explicitBots: new Set() };
        definitions.set(name, def);
      }
      def.explicitBots.add(botId);
      ensureSubscribed();
      for (const knownBotId of knownBots) bindIfMissing(knownBotId, name, probe);

      return () => {
        const activeDef = definitions.get(name);
        if (activeDef?.probe === probe) {
          activeDef.explicitBots.delete(botId);
          if (activeDef.explicitBots.size === 0) {
            definitions.delete(name);
            for (const [boundBotId, botBindings] of bindings) {
              if (botBindings.get(name)?.probe === probe) unbindBot(boundBotId, name);
            }
            return;
          }
        }
        if (bindings.get(botId)?.get(name) === entry) unbindBot(botId, name);
      };
    };
    return {
      bus: {
        publish: (topic, payload, opts) =>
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
        subscribe: (topic, handler) => {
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
        openConversation: (botId) =>
          runPromise(conversations.open(botId).pipe(Effect.map(({ threadId }) => ({ threadId })))),
        importTemplate: (dir) => runPromise(templates.importDir(dir)),
        create: (input) => runPromise(registry.create(input, source)),
        setEnabled: (botId, enabled) => runPromise(registry.setEnabled(botId, enabled)),
        runNow: (botId, input) => runPromise(runs.trigger(botId, source, input)),
        getRun: (runId) => runPromise(runs.get(runId)),
        readCeoActivity: (botId) => runPromise(evidence.readCeoActivity(botId)),
        readCeoFollowUp: (botId, subjectId, openedAt) =>
          runPromise(evidence.readCeoFollowUp(botId, subjectId, openedAt)),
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
    readCeoActivity: unavailable,
    readCeoFollowUp: unavailable,
  },
});
