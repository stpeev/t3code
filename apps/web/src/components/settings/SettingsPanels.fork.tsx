import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";

import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import type { useUpdateScopedSettings } from "./useScopedSettings";

/**
 * Fork-owned parts of SettingsPanels: the "keep thread toasts until dismissed"
 * setting. The upstream panels call this hook and use the returned object at
 * the spots where the fork adds its label, restore default, and settings row.
 */
export function useSettingsPanelsFork({
  settings,
  updateSettings,
}: {
  settings: UnifiedSettings;
  updateSettings: ReturnType<typeof useUpdateScopedSettings>;
}) {
  const changedSettingLabels = [
    ...(settings.inAppNotificationsPersistent !==
    DEFAULT_UNIFIED_SETTINGS.inAppNotificationsPersistent
      ? ["Keep until dismissed"]
      : []),
    ...(settings.inAppNotificationsInBackground !==
    DEFAULT_UNIFIED_SETTINGS.inAppNotificationsInBackground
      ? ["Show while in background"]
      : []),
    ...(settings.inAppNotificationsForActiveThread !==
    DEFAULT_UNIFIED_SETTINGS.inAppNotificationsForActiveThread
      ? ["Include the open thread"]
      : []),
    ...(settings.toastPosition !== DEFAULT_UNIFIED_SETTINGS.toastPosition
      ? ["Notification position"]
      : []),
    ...(settings.attentionHighlight !== DEFAULT_UNIFIED_SETTINGS.attentionHighlight
      ? ["Attention highlight"]
      : []),
  ];

  const restoreDefaults = {
    inAppNotificationsPersistent: DEFAULT_UNIFIED_SETTINGS.inAppNotificationsPersistent,
    inAppNotificationsInBackground: DEFAULT_UNIFIED_SETTINGS.inAppNotificationsInBackground,
    inAppNotificationsForActiveThread: DEFAULT_UNIFIED_SETTINGS.inAppNotificationsForActiveThread,
    toastPosition: DEFAULT_UNIFIED_SETTINGS.toastPosition,
    attentionHighlight: DEFAULT_UNIFIED_SETTINGS.attentionHighlight,
  };

  const keepUntilDismissedRow = settings.inAppNotificationsEnabled ? (
    <SettingsRow
      title={searchableSetting("keep-in-app-notifications").title}
      description="Thread toasts stay until you close them or open the thread."
      control={
        <Switch
          checked={settings.inAppNotificationsPersistent}
          onCheckedChange={(checked) => updateSettings({ inAppNotificationsPersistent: checked })}
          aria-label="Keep in-app notifications until dismissed"
        />
      }
    />
  ) : null;

  const threadToastOptInRows = (
    <>
      {settings.inAppNotificationsEnabled ? (
        <SettingsRow
          title={searchableSetting("in-app-notifications-in-background").title}
          description="Also show toasts while this app is in the background, alongside any desktop notification."
          control={
            <Switch
              checked={settings.inAppNotificationsInBackground}
              onCheckedChange={(checked) =>
                updateSettings({ inAppNotificationsInBackground: checked })
              }
              aria-label="Show in-app notifications while in background"
            />
          }
        />
      ) : null}
      {settings.inAppNotificationsEnabled ? (
        <SettingsRow
          title={searchableSetting("in-app-notifications-active-thread").title}
          description="Also show toasts for the thread you currently have open."
          control={
            <Switch
              checked={settings.inAppNotificationsForActiveThread}
              onCheckedChange={(checked) =>
                updateSettings({ inAppNotificationsForActiveThread: checked })
              }
              aria-label="Include the open thread in in-app notifications"
            />
          }
        />
      ) : null}
    </>
  );

  return { changedSettingLabels, restoreDefaults, keepUntilDismissedRow, threadToastOptInRows };
}
