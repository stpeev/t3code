/**
 * Fork-added keybinding commands. `STATIC_KEYBINDING_COMMANDS` in keybindings.ts spreads
 * these so upstream and fork entries auto-merge on syncs.
 */
export const FORK_STATIC_KEYBINDING_COMMANDS = [
  "diff.find",
  "rightPanel.nextTab",
  "rightPanel.previousTab",
] as const;

export const SIDEBAR_ENVIRONMENT_KEYBINDING_COMMANDS = [
  "sidebar.environment.1",
  "sidebar.environment.2",
  "sidebar.environment.3",
  "sidebar.environment.4",
  "sidebar.environment.5",
  "sidebar.environment.6",
  "sidebar.environment.7",
  "sidebar.environment.8",
  "sidebar.environment.9",
] as const;
export type SidebarEnvironmentKeybindingCommand =
  (typeof SIDEBAR_ENVIRONMENT_KEYBINDING_COMMANDS)[number];

export const SIDEBAR_ENVIRONMENT_ALL_KEYBINDING_COMMAND = "sidebar.environment.all" as const;

/** Spread into `STATIC_KEYBINDING_COMMANDS` after "sidebar.toggle". */
export const FORK_SIDEBAR_ENVIRONMENT_KEYBINDING_COMMANDS = [
  ...SIDEBAR_ENVIRONMENT_KEYBINDING_COMMANDS,
  SIDEBAR_ENVIRONMENT_ALL_KEYBINDING_COMMAND,
] as const;
