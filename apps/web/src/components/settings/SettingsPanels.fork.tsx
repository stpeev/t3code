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
    ...(settings.attentionHighlight !== DEFAULT_UNIFIED_SETTINGS.attentionHighlight
      ? ["Attention highlight"]
      : []),
  ];

  const restoreDefaults = {
    inAppNotificationsPersistent: DEFAULT_UNIFIED_SETTINGS.inAppNotificationsPersistent,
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

  return { changedSettingLabels, restoreDefaults, keepUntilDismissedRow };
}
