/**
 * Fork-added composer slash commands. `ComposerSlashCommand` in composer-logic.ts unions
 * these so upstream and fork members auto-merge on syncs.
 */
export type ForkComposerSlashCommand = "plan" | "default" | "context-usage" | "pipeline-automation";
