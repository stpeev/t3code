import { msg } from "gt-react";
import { m } from "~/i18n/messages";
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
    title: m(msg("Keep until dismissed")),
    to: "/settings/general",
    targetId: "in-app-notifications",
    searchTerms: ["notification toast popup persistent sticky dismiss timeout hide"],
  },
  {
    id: "attention-highlight",
    title: m(msg("Attention highlight")),
    to: "/settings/appearance",
    searchTerms: [
      "unseen unread done finished completed input failed sidebar bold title blink slide shimmer animation",
    ],
  },
  {
    id: "in-app-notifications-in-background",
    title: m(msg("Show while in background")),
    to: "/settings/general",
    targetId: "in-app-notifications",
    searchTerms: ["notification toast popup background unfocused desktop both alongside"],
  },
  {
    id: "in-app-notifications-active-thread",
    title: m(msg("Include the open thread")),
    to: "/settings/general",
    targetId: "in-app-notifications",
    searchTerms: ["notification toast popup active current open thread"],
  },
  {
    id: "toast-position",
    title: m(msg("Notification position")),
    to: "/settings/general",
    targetId: "in-app-notifications",
    searchTerms: ["notification toast popup position corner top bottom left right placement"],
  },
  {
    id: "subagent-model-implementation",
    title: m(msg("Implementation subagent model")),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: ["delegate delegated task child agent role provider code changes"],
  },
  {
    id: "subagent-model-research",
    title: m(msg("Research subagent model")),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: ["delegate delegated task child agent role provider investigate"],
  },
  {
    id: "subagent-model-review",
    title: m(msg("Review subagent model")),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: ["delegate delegated task child agent role provider code review"],
  },
  {
    id: "subagent-model-design",
    title: m(msg("Design subagent model")),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: ["delegate delegated task child agent role provider plan architecture"],
  },
  {
    id: "subagent-model-test",
    title: m(msg("Test subagent model")),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: ["delegate delegated task child agent role provider unit e2e tests"],
  },
  {
    id: "subagent-model-general",
    title: m(msg("General subagent model")),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: ["delegate delegated task child agent role provider default"],
  },
  {
    id: "fold-completed-turns",
    title: m(msg("Fold finished turns")),
    to: "/settings/general",
    searchTerms: ["worked for collapse hide tool calls work commands timeline expand"],
  },
  {
    id: "collapse-removed-lines",
    title: m(msg("Collapse removed lines")),
    to: "/settings/general",
    searchTerms: ["deleted deletions hide fold stacked diff new code context"],
  },
  {
    id: "infer-parent-branch",
    title: m(msg("Guess the parent branch")),
    to: "/settings/source-control",
    searchTerms: ["base branch merge base stacked fork closest compare diff commits"],
    environmentOnly: true,
    scope: "environment-defaults",
  },
  {
    id: "pipelines",
    title: m(msg("Pipelines")),
    to: "/settings/pipelines",
    scope: "environment",
    searchTerms: ["pipelines.json stages workflow prompts /pipeline define edit sync"],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;
