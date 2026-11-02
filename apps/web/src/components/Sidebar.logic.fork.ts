import type { AttentionHighlight } from "@t3tools/contracts/settings";

/** A sweep cannot read on a 9px dot, so "slide" falls back to the soft pulse there. */
export function attentionHighlightClass(
  animation: AttentionHighlight,
  shape: "text" | "dot",
): string {
  if (animation === "none") return "";
  if (animation === "blink") return "motion-safe:animate-status-blink";
  return shape === "text" ? "status-sheen font-semibold" : "motion-safe:animate-status-pulse";
}
