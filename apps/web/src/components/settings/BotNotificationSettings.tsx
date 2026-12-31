import type { BotNotificationDelivery } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { Badge } from "../ui/badge";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

function isBotNotificationDelivery(value: unknown): value is BotNotificationDelivery {
  return value === "notify" || value === "unread_only";
}

function DeliverySelect({
  value,
  ariaLabel,
  onChange,
}: {
  readonly value: BotNotificationDelivery;
  readonly ariaLabel: string;
  readonly onChange: (next: BotNotificationDelivery) => void;
}) {
  const gt = useGT();
  const labels: Record<BotNotificationDelivery, string> = {
    notify: gt`Notify`,
    unread_only: gt`Unread only`,
  };
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        if (isBotNotificationDelivery(next)) onChange(next);
      }}
    >
      <SelectTrigger size="sm" className="w-full sm:w-44" aria-label={ariaLabel}>
        <SelectValue>{labels[value]}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        <SelectItem hideIndicator value="notify">
          {labels.notify}
        </SelectItem>
        <SelectItem hideIndicator value="unread_only">
          {labels.unread_only}
        </SelectItem>
      </SelectPopup>
    </Select>
  );
}

export function BotNotificationSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const botNotifications = useScopedSettings((settings) => settings.refresh.botNotifications);
  const updateSettings = useUpdateScopedSettings();

  const updateBotNotifications = (
    patch: Omit<Partial<typeof botNotifications>, "quietHours" | "proactiveCheckIns"> & {
      readonly quietHours?: Partial<typeof botNotifications.quietHours>;
    },
  ) => {
    updateSettings({
      refresh: {
        botNotifications: {
          directReply: botNotifications.directReply,
          backgroundRun: botNotifications.backgroundRun,
          ...patch,
          quietHours: {
            ...botNotifications.quietHours,
            ...patch.quietHours,
          },
        },
      },
    });
  };

  return (
    <>
      <SettingsSection id="bot-notifications" title={gt`Bot notifications`}>
        <SettingsRow
          {...setting("bot-direct-reply-notifications")}
          description={gt`When a Bot finishes replying to you in a conversation.`}
          control={
            <DeliverySelect
              value={botNotifications.directReply}
              ariaLabel={gt`Direct replies`}
              onChange={(directReply) => updateBotNotifications({ directReply })}
            />
          }
        />
        <SettingsRow
          {...setting("bot-background-run-notifications")}
          description={gt`Notifies only when a background run has new findings. Quiet runs stay in run history without posting to DM.`}
          control={
            <DeliverySelect
              value={botNotifications.backgroundRun}
              ariaLabel={gt`Routine runs & Bot collaboration`}
              onChange={(backgroundRun) => updateBotNotifications({ backgroundRun })}
            />
          }
        />
        <SettingsRow
          {...setting("bot-proactive-check-ins")}
          serverScoped
          description={gt`Let Bots follow up on recent work at 09:30, 13:30, 17:30, or 21:30 (server time).`}
          control={
            <Switch
              checked={botNotifications.proactiveCheckIns === true}
              onCheckedChange={(botProactiveCheckIns) => updateSettings({ botProactiveCheckIns })}
              aria-label={gt`Proactive check-ins`}
            />
          }
        />
        <SettingsRow
          {...setting("bot-urgent-notifications")}
          description={gt`Run failures, timeouts, and approval requests always notify, even during Do Not Disturb.`}
          control={
            <Badge variant="secondary" size="sm">
              {gt`Always notify`}
            </Badge>
          }
        />
      </SettingsSection>

      <SettingsSection id="bot-do-not-disturb" title={gt`Do Not Disturb`}>
        <SettingsRow
          {...setting("bot-quiet-hours")}
          description={gt`During quiet hours, Bot replies and routine findings mark unread only without alerts or sounds. Applies across Web, Desktop, and Mobile.`}
          control={
            <Switch
              checked={botNotifications.quietHours.enabled}
              onCheckedChange={(enabled) => updateBotNotifications({ quietHours: { enabled } })}
              aria-label={gt`Quiet hours`}
            />
          }
        />
        {botNotifications.quietHours.enabled ? (
          <SettingsRow
            {...setting("bot-quiet-hours-schedule")}
            description={gt`Daily in server time zone. Failures and approvals still notify.`}
            control={
              <div className="flex items-center gap-2">
                <Input
                  type="time"
                  size="sm"
                  value={botNotifications.quietHours.start}
                  onChange={(event) => {
                    const start = event.target.value;
                    if (/^([01]\d|2[0-3]):[0-5]\d$/.test(start)) {
                      updateBotNotifications({ quietHours: { start } });
                    }
                  }}
                  aria-label={gt`Quiet hours start`}
                />
                <span className="text-xs text-muted-foreground">{gt`to`}</span>
                <Input
                  type="time"
                  size="sm"
                  value={botNotifications.quietHours.end}
                  onChange={(event) => {
                    const end = event.target.value;
                    if (/^([01]\d|2[0-3]):[0-5]\d$/.test(end)) {
                      updateBotNotifications({ quietHours: { end } });
                    }
                  }}
                  aria-label={gt`Quiet hours end`}
                />
              </div>
            }
          />
        ) : null}
      </SettingsSection>
    </>
  );
}
