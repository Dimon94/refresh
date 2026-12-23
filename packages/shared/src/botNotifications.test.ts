import { DEFAULT_BOT_NOTIFICATION_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "@effect/vitest";

import { isWithinBotQuietHours, resolveBotNotificationPolicy } from "./botNotifications.ts";

describe("botNotifications", () => {
  it("evaluates cross-midnight quiet hours in the configured time zone", () => {
    const quietHours = {
      enabled: true,
      start: "22:00",
      end: "09:00",
      timeZone: "UTC",
    } as const;
    expect(isWithinBotQuietHours(quietHours, Date.UTC(2026, 11, 22, 21, 59))).toBe(false);
    expect(isWithinBotQuietHours(quietHours, Date.UTC(2026, 11, 22, 22, 0))).toBe(true);
    expect(isWithinBotQuietHours(quietHours, Date.UTC(2026, 11, 23, 3, 30))).toBe(true);
    expect(isWithinBotQuietHours(quietHours, Date.UTC(2026, 11, 23, 8, 59))).toBe(true);
    expect(isWithinBotQuietHours(quietHours, Date.UTC(2026, 11, 23, 9, 0))).toBe(false);
  });

  it("evaluates same-day quiet hours and treats equal start/end as empty", () => {
    expect(
      isWithinBotQuietHours(
        { enabled: true, start: "13:00", end: "14:00", timeZone: "UTC" },
        Date.UTC(2026, 11, 22, 13, 30),
      ),
    ).toBe(true);
    expect(
      isWithinBotQuietHours(
        { enabled: true, start: "13:00", end: "14:00", timeZone: "UTC" },
        Date.UTC(2026, 11, 22, 14, 0),
      ),
    ).toBe(false);
    expect(
      isWithinBotQuietHours(
        { enabled: true, start: "22:00", end: "22:00", timeZone: "UTC" },
        Date.UTC(2026, 11, 22, 22, 0),
      ),
    ).toBe(false);
  });

  it("returns quiet for quiet background runs and always notifies urgent events even during DND", () => {
    const dndSettings = {
      ...DEFAULT_BOT_NOTIFICATION_SETTINGS,
      directReply: "unread_only" as const,
      backgroundRun: "unread_only" as const,
      quietHours: { enabled: true, start: "22:00", end: "09:00", timeZone: "UTC" },
    };
    const night = Date.UTC(2026, 11, 22, 23, 30);

    expect(
      resolveBotNotificationPolicy({
        tier: "background_run",
        quiet: true,
        settings: DEFAULT_BOT_NOTIFICATION_SETTINGS,
        now: Date.UTC(2026, 11, 22, 15, 0),
      }),
    ).toBe("quiet");

    expect(
      resolveBotNotificationPolicy({
        tier: "urgent",
        quiet: true,
        settings: dndSettings,
        now: night,
      }),
    ).toBe("notify");

    expect(
      resolveBotNotificationPolicy({
        tier: "direct_reply",
        settings: {
          ...DEFAULT_BOT_NOTIFICATION_SETTINGS,
          quietHours: { enabled: true, start: "22:00", end: "09:00", timeZone: "UTC" },
        },
        now: night,
      }),
    ).toBe("unread_only");

    expect(
      resolveBotNotificationPolicy({
        tier: "background_run",
        quiet: false,
        settings: {
          ...DEFAULT_BOT_NOTIFICATION_SETTINGS,
          backgroundRun: "unread_only",
        },
        now: Date.UTC(2026, 11, 22, 15, 0),
      }),
    ).toBe("unread_only");
  });
});
