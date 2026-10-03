import {
  deriveLatestContextWindowSnapshot,
  type ContextWindowSnapshot,
} from "@t3tools/client-runtime/context-window";

declare module "./ChatComposer" {
  interface ChatComposerProps {
    /** Offers /context-usage; picking it opens the summary and leaves the draft empty. */
    onContextUsageCommand?: (() => void) | undefined;
  }
}

/**
 * Fork-owned parts of ChatComposer: the /context-usage command wiring. ChatComposer
 * calls this hook and reads the returned object where the fork adds the command
 * availability flag and the opener.
 */
export function useChatComposerFork(props: { onContextUsageCommand?: (() => void) | undefined }) {
  const { onContextUsageCommand } = props;
  const contextUsageCommandAvailable = onContextUsageCommand !== undefined;
  return { onContextUsageCommand, contextUsageCommandAvailable };
}

/** The fork's extra slash-command handling, run after the upstream commands. */
export function handleSlashCommandFork({
  item,
  trigger,
  snapshot,
  applyPromptReplacement,
  setComposerHighlightedItemId,
  onContextUsageCommand,
  planModeUiEnabled,
  handleInteractionModeChange,
}: {
  item: { readonly command: string };
  trigger: { readonly rangeStart: number; readonly rangeEnd: number };
  snapshot: { readonly value: string };
  applyPromptReplacement: (
    rangeStart: number,
    rangeEnd: number,
    replacement: string,
    options: { expectedText: string; focusEditorAfterReplace?: boolean },
  ) => boolean;
  setComposerHighlightedItemId: (id: string | null) => void;
  onContextUsageCommand?: (() => void) | undefined;
  planModeUiEnabled: boolean;
  handleInteractionModeChange: (mode: "plan" | "default") => void;
}) {
  if (item.command === "context-usage") {
    const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
      expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
      focusEditorAfterReplace: false,
    });
    if (applied) {
      setComposerHighlightedItemId(null);
      onContextUsageCommand?.();
    }
    return;
  }
  if (!planModeUiEnabled) return;
  void handleInteractionModeChange(item.command === "plan" ? "plan" : "default");
  const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
    expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
  });
  if (applied) {
    setComposerHighlightedItemId(null);
  }
}
