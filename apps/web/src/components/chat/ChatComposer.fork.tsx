import { extendReplacementRangeForTrailingSpace } from "../../composer-logic";

/** The fork's extra slash-command handling, run after the upstream commands. */
export function handleSlashCommandFork({
  item,
  trigger,
  snapshot,
  applyPromptReplacement,
  setComposerHighlightedItemId,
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
  planModeUiEnabled: boolean;
  handleInteractionModeChange: (mode: "plan" | "default") => void;
}) {
  if (planModeUiEnabled) {
    void handleInteractionModeChange(item.command === "plan" ? "plan" : "default");
    const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
      expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
    });
    if (applied) {
      setComposerHighlightedItemId(null);
    }
    return;
  }
  // Any other slash command (e.g. /pipeline-automation) just inserts its text.
  const replacement = `/${item.command} `;
  const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
    snapshot.value,
    trigger.rangeEnd,
    replacement,
  );
  const applied = applyPromptReplacement(trigger.rangeStart, replacementRangeEnd, replacement, {
    expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd),
  });
  if (applied) {
    setComposerHighlightedItemId(null);
  }
  return;
}
