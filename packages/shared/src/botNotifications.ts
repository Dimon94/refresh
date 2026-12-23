import {
  DEFAULT_BOT_NOTIFICATION_SETTINGS,
  type BotNotificationSettings,
  type BotQuietHours,
} from "@t3tools/contracts/settings";

export type BotNotificationTier = "direct_reply" | "background_run" | "urgent";
export type BotNotificationAction = "notify" | "unread_only" | "quiet";

function parseMinutesOfDay(hhmm: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function resolveMinutesOfDay(timestampMs: number, timeZone?: string | null): number | null {
  const tz = timeZone?.trim();
  const format = (zone?: string) => {
    const parts = new Intl.DateTimeFormat("en-GB", {
      ...(zone ? { timeZone: zone } : {}),
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(timestampMs);
    const hour = Number(parts.find((part) => part.type === "hour")?.value);
    const minute = Number(parts.find((part) => part.type === "minute")?.value);
    return Number.isFinite(hour) && Number.isFinite(minute) ? (hour % 24) * 60 + minute : null;
  };
  if (tz) {
    try {
      return format(tz);
    } catch {
      // Invalid IANA time zone falls back to local clock.
    }
  }
  return format();
}

export function isWithinBotQuietHours(
  quietHours: BotQuietHours,
  now: number,
  fallbackTimeZone?: string | null,
): boolean {
  if (!quietHours.enabled || !Number.isFinite(now)) return false;
  const start = parseMinutesOfDay(quietHours.start);
  const end = parseMinutesOfDay(quietHours.end);
  if (start === null || end === null || start === end) return false;
  const current = resolveMinutesOfDay(now, quietHours.timeZone ?? fallbackTimeZone);
  if (current === null) return false;
  return start < end ? current >= start && current < end : current >= start || current < end;
}

export function resolveBotNotificationPolicy(input: {
  readonly tier: BotNotificationTier;
  readonly quiet?: boolean | undefined;
  readonly settings?: BotNotificationSettings | undefined;
  readonly now: number;
  readonly fallbackTimeZone?: string | null | undefined;
}): BotNotificationAction {
  if (input.tier === "urgent") return "notify";
  if (input.quiet === true) return "quiet";
  const settings = input.settings ?? DEFAULT_BOT_NOTIFICATION_SETTINGS;
  const delivery = input.tier === "direct_reply" ? settings.directReply : settings.backgroundRun;
  if (delivery === "unread_only") return "unread_only";
  if (isWithinBotQuietHours(settings.quietHours, input.now, input.fallbackTimeZone)) {
    return "unread_only";
  }
  return "notify";
}
