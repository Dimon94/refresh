import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const BotNotificationDelivery = Schema.Literals(["notify", "unread_only"]);
export type BotNotificationDelivery = typeof BotNotificationDelivery.Type;

const QuietHoursTime = Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/));

export const BotQuietHours = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  start: QuietHoursTime.pipe(Schema.withDecodingDefault(Effect.succeed("22:00"))),
  end: QuietHoursTime.pipe(Schema.withDecodingDefault(Effect.succeed("09:00"))),
  timeZone: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
});
export type BotQuietHours = typeof BotQuietHours.Type;
const DEFAULT_BOT_QUIET_HOURS: BotQuietHours = {
  enabled: false,
  start: "22:00",
  end: "09:00",
};

export const BotNotificationSettings = Schema.Struct({
  proactiveCheckIns: Schema.optionalKey(Schema.Boolean),
  directReply: BotNotificationDelivery.pipe(
    Schema.withDecodingDefault(Effect.succeed("notify" as const)),
  ),
  backgroundRun: BotNotificationDelivery.pipe(
    Schema.withDecodingDefault(Effect.succeed("notify" as const)),
  ),
  quietHours: BotQuietHours.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BOT_QUIET_HOURS)),
  ),
});
export type BotNotificationSettings = typeof BotNotificationSettings.Type;
export const DEFAULT_BOT_NOTIFICATION_SETTINGS: BotNotificationSettings = {
  directReply: "notify",
  backgroundRun: "notify",
  quietHours: DEFAULT_BOT_QUIET_HOURS,
};

export const RefreshServerSettings = Schema.Struct({
  botNotifications: BotNotificationSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BOT_NOTIFICATION_SETTINGS)),
  ),
});
export type RefreshServerSettings = typeof RefreshServerSettings.Type;
export const DEFAULT_REFRESH_SERVER_SETTINGS: RefreshServerSettings = {
  botNotifications: DEFAULT_BOT_NOTIFICATION_SETTINGS,
};
