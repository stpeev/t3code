import type { SettingsSearchItem } from "./settingsSearch";

/**
 * Fork-owned settings search items. `settingsSearch.ts` spreads these into
 * `SETTINGS_SEARCH_ITEMS` right after the "language" item, which is where the
 * fork adds them.
 */
export const SETTINGS_SEARCH_ITEMS_FORK = [
  {
    id: "keep-in-app-notifications",
    title: "Keep until dismissed",
    to: "/settings/general",
    targetId: "in-app-notifications",
    searchTerms: ["notification toast popup persistent sticky dismiss timeout hide"],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;
