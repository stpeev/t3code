import type { KeybindingRule } from "@t3tools/contracts/keybindings";

/**
 * Fork-added default keybindings. `DEFAULT_KEYBINDINGS` in keybindings.ts spreads these
 * so upstream and fork entries auto-merge on syncs.
 */
export const FORK_DEFAULT_KEYBINDINGS: readonly KeybindingRule[] = [
  { key: "mod+f", command: "diff.find", when: "diffFocus" },
];
