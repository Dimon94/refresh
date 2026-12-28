import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";

/**
 * Services Bot Runs need to report to their Bot's conversation, for suites that test something
 * else. A report waits here forever, before it would open a conversation and add a launch to
 * the ones those suites count. BotQuietNotifications.test.ts covers delivery.
 */
export const layerRunReportsOff = Layer.mergeAll(
  Layer.mock(EventSink.EventSinkV2)({}),
  IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
  Layer.mock(ServerEnvironment.ServerEnvironment)({ getEnvironmentId: Effect.never }),
);
