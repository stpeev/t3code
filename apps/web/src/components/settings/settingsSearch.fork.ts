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
  {
    id: "attention-highlight",
    title: "Attention highlight",
    to: "/settings/appearance",
    searchTerms: [
      "unseen unread done finished completed input failed sidebar bold title blink slide shimmer animation",
    ],
  },
  {
    id: "in-app-notifications-in-background",
    title: "Show while in background",
    to: "/settings/general",
    targetId: "in-app-notifications",
    searchTerms: ["notification toast popup background unfocused desktop both alongside"],
  },
  {
    id: "in-app-notifications-active-thread",
    title: "Include the open thread",
    to: "/settings/general",
    targetId: "in-app-notifications",
    searchTerms: ["notification toast popup active current open thread"],
  },
  {
    id: "infer-parent-branch",
    title: "Guess the parent branch",
    to: "/settings/source-control",
    searchTerms: ["base branch merge base stacked fork closest compare diff commits"],
    environmentOnly: true,
    scope: "environment-defaults",
    id: "toast-position",
    title: "Notification position",
    to: "/settings/general",
    targetId: "in-app-notifications",
    searchTerms: ["notification toast popup position corner top bottom left right placement"],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;
