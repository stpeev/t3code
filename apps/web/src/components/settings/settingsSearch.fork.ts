import { msg } from "gt-react";
import type { SettingsSearchItem, SettingsSearchScope } from "./settingsSearch";

/** Fork-added settings paths; `SettingsPath` in settingsSearch.ts unions this. */
export type ForkSettingsPath = "/settings/pipelines";

export const FORK_SETTINGS_SECTION_LABELS: Record<ForkSettingsPath, string> = {
  "/settings/pipelines": msg("Pipelines"),
};

/** Spread into the tools nav group's `paths` in settingsSearch.ts. */
export const FORK_SETTINGS_TOOLS_NAV_PATHS: readonly ForkSettingsPath[] = ["/settings/pipelines"];

export const FORK_SETTINGS_CATEGORY_SCOPES: Record<ForkSettingsPath, SettingsSearchScope | null> = {
  "/settings/pipelines": "environment",
};

/**
 * Fork-owned settings search items. `settingsSearch.ts` spreads these into
 * `SETTINGS_SEARCH_ITEMS` right after the "language" item, which is where the
 * fork adds them.
 */
export const SETTINGS_SEARCH_ITEMS_FORK = [
  {
    id: "keep-in-app-notifications",
    title: msg("Keep until dismissed"),
    to: "/settings/general",
    targetId: "in-app-notifications",
    searchTerms: ["notification toast popup persistent sticky dismiss timeout hide"],
  },
  {
    id: "attention-highlight",
    title: msg("Attention highlight"),
    to: "/settings/appearance",
    searchTerms: [
      "unseen unread done finished completed input failed sidebar bold title blink slide shimmer animation",
    ],
  },
  {
    id: "in-app-notifications-in-background",
    title: msg("Show while in background"),
    to: "/settings/general",
    targetId: "in-app-notifications",
    searchTerms: ["notification toast popup background unfocused desktop both alongside"],
  },
  {
    id: "in-app-notifications-active-thread",
    title: msg("Include the open thread"),
    to: "/settings/general",
    targetId: "in-app-notifications",
    searchTerms: ["notification toast popup active current open thread"],
  },
  {
    id: "toast-position",
    title: msg("Notification position"),
    to: "/settings/general",
    targetId: "in-app-notifications",
    searchTerms: ["notification toast popup position corner top bottom left right placement"],
  },
  {
    id: "subagent-model-implementation",
    title: msg("Implementation subagent model"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: ["delegate delegated task child agent role provider code changes"],
  },
  {
    id: "subagent-model-research",
    title: msg("Research subagent model"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: ["delegate delegated task child agent role provider investigate"],
  },
  {
    id: "subagent-model-review",
    title: msg("Review subagent model"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: ["delegate delegated task child agent role provider code review"],
  },
  {
    id: "subagent-model-design",
    title: msg("Design subagent model"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: ["delegate delegated task child agent role provider plan architecture"],
  },
  {
    id: "subagent-model-test",
    title: msg("Test subagent model"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: ["delegate delegated task child agent role provider unit e2e tests"],
  },
  {
    id: "subagent-model-general",
    title: msg("General subagent model"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: ["delegate delegated task child agent role provider default"],
  },
  {
    id: "fold-completed-turns",
    title: msg("Fold finished turns"),
    to: "/settings/general",
    searchTerms: ["worked for collapse hide tool calls work commands timeline expand"],
  },
  {
    id: "collapse-removed-lines",
    title: msg("Collapse removed lines"),
    to: "/settings/general",
    searchTerms: ["deleted deletions hide fold stacked diff new code context"],
  },
  {
    id: "infer-parent-branch",
    title: msg("Guess the parent branch"),
    to: "/settings/source-control",
    searchTerms: ["base branch merge base stacked fork closest compare diff commits"],
    environmentOnly: true,
    scope: "environment-defaults",
  },
  {
    id: "pipelines",
    title: msg("Pipelines"),
    to: "/settings/pipelines",
    scope: "environment",
    searchTerms: ["pipelines.yaml stages workflow prompts /pipeline define edit sync"],
  },
  {
    id: "read-aloud-auto",
    title: msg("Automatic read-aloud"),
    to: "/settings/voice",
    targetId: "read-aloud-auto",
    searchTerms: ["auto automatic read aloud speak streaming narration voice tts"],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;
