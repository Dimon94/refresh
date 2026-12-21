import {
  TopicPage,
  type BotId,
  type BotScheduleProbe,
  type PluginBotBus,
  type PluginBots,
} from "@t3tools/contracts";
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
    const probes = new Map<string, { probe: BotScheduleProbe; bots: Set<BotId> }>();
    const bindProbe = (botId: BotId, name: string, probe: BotScheduleProbe) => {
      const unregister = runSync(runs.registerProbe(pluginId, botId, name, probe));
      let active = probes.get(name);
      if (!active || active.probe !== probe) {
        active = { probe, bots: new Set() };
        probes.set(name, active);
      }
      active.bots.add(botId);
      const cleanup = () => {
        unregister();
        const current = probes.get(name);
        if (current?.probe === probe) {
          current.bots.delete(botId);
          if (current.bots.size === 0) probes.delete(name);
        }
      };
      runSync(Scope.addFinalizer(scope, Effect.sync(cleanup)));
      return cleanup;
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
        registerProbe: (botId, name, probe) => bindProbe(botId, name, probe),
        list: () => runPromise(registry.list()),
        openConversation: (botId) =>
          runPromise(conversations.open(botId).pipe(Effect.map(({ threadId }) => ({ threadId })))),
        importTemplate: (dir) => runPromise(templates.importDir(dir)),
        create: (input) =>
          runPromise(
            Effect.tap(registry.create(input, source), (bot) =>
              Effect.sync(() => {
                for (const [name, { probe }] of probes) bindProbe(bot.id, name, probe);
              }),
            ),
          ),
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
