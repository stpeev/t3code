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
  if (!planModeUiEnabled) return;
  void handleInteractionModeChange(item.command === "plan" ? "plan" : "default");
  const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
    expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
  });
  if (applied) {
    setComposerHighlightedItemId(null);
  }
}
