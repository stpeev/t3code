import type { KeybindingRule } from "@t3tools/contracts";

/**
 * Fork-added default keybindings. `DEFAULT_KEYBINDINGS` in keybindings.ts spreads these
 * so upstream and fork entries auto-merge on syncs.
 */
export const FORK_DEFAULT_KEYBINDINGS: readonly KeybindingRule[] = [
  { key: "mod+f", command: "diff.find", when: "diffFocus" },
];

import {
  SIDEBAR_ENVIRONMENT_ALL_KEYBINDING_COMMAND,
  SIDEBAR_ENVIRONMENT_KEYBINDING_COMMANDS,
} from "@t3tools/contracts";

/** Spread into `DEFAULT_KEYBINDINGS` after the model-picker block. */
export const FORK_DEFAULT_KEYBINDINGS_SIDEBAR_ENVIRONMENTS: readonly KeybindingRule[] = [
  ...SIDEBAR_ENVIRONMENT_KEYBINDING_COMMANDS.map((command, index) => ({
    key: `mod+alt+${index + 1}`,
    command,
    when: "!terminalFocus",
  })),
  { key: "mod+alt+0", command: SIDEBAR_ENVIRONMENT_ALL_KEYBINDING_COMMAND, when: "!terminalFocus" },
];
