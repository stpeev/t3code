import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { useSearchableSetting } from "./settingsSearch";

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
  const gt = useGT();
  const setting = useSearchableSetting();
  const changedSettingLabels = [
    ...(settings.inAppNotificationsPersistent !==
    DEFAULT_UNIFIED_SETTINGS.inAppNotificationsPersistent
      ? [gt`Keep until dismissed`]
      : []),
    ...(settings.inAppNotificationsInBackground !==
    DEFAULT_UNIFIED_SETTINGS.inAppNotificationsInBackground
      ? [gt`Show while in background`]
      : []),
    ...(settings.inAppNotificationsForActiveThread !==
    DEFAULT_UNIFIED_SETTINGS.inAppNotificationsForActiveThread
      ? [gt`Include the open thread`]
      : []),
    ...(settings.toastPosition !== DEFAULT_UNIFIED_SETTINGS.toastPosition
      ? [gt`Notification position`]
      : []),
    ...(settings.attentionHighlight !== DEFAULT_UNIFIED_SETTINGS.attentionHighlight
      ? [gt`Attention highlight`]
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
      {...setting("keep-in-app-notifications")}
      description={gt`Thread toasts stay until you close them or open the thread.`}
      control={
        <Switch
          checked={settings.inAppNotificationsPersistent}
          onCheckedChange={(checked) => updateSettings({ inAppNotificationsPersistent: checked })}
          aria-label={gt`Keep in-app notifications until dismissed`}
        />
      }
    />
  ) : null;

  const threadToastOptInRows = (
    <>
      {settings.inAppNotificationsEnabled ? (
        <SettingsRow
          {...setting("in-app-notifications-in-background")}
          description={gt`Also show toasts while this app is in the background, alongside any desktop notification.`}
          control={
            <Switch
              checked={settings.inAppNotificationsInBackground}
              onCheckedChange={(checked) =>
                updateSettings({ inAppNotificationsInBackground: checked })
              }
              aria-label={gt`Show in-app notifications while in background`}
            />
          }
        />
      ) : null}
      {settings.inAppNotificationsEnabled ? (
        <SettingsRow
          {...setting("in-app-notifications-active-thread")}
          description={gt`Also show toasts for the thread you currently have open.`}
          control={
            <Switch
              checked={settings.inAppNotificationsForActiveThread}
              onCheckedChange={(checked) =>
                updateSettings({ inAppNotificationsForActiveThread: checked })
              }
              aria-label={gt`Include the open thread in in-app notifications`}
            />
          }
        />
      ) : null}
    </>
  );

  return { changedSettingLabels, restoreDefaults, keepUntilDismissedRow, threadToastOptInRows };
}
