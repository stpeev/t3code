import type { AttentionHighlight } from "@t3tools/contracts/settings";

import type { ThreadStatusPill } from "./Sidebar.logic";

/** A sweep cannot read on a 9px dot, so "slide" falls back to the soft pulse there. */
export function attentionHighlightClass(
  animation: AttentionHighlight,
  shape: "text" | "dot",
): string {
  if (animation === "none") return "";
  if (animation === "blink") return "motion-safe:animate-status-blink";
  return shape === "text" ? "status-sheen font-semibold" : "motion-safe:animate-status-pulse";
}

const THREAD_STATUS_PRIORITY: Record<ThreadStatusPill["label"], number> = {
  "Pending Approval": 5,
  "Awaiting Input": 4,
  "Guest Request": 3.75,
  Failed: 3.5,
  Working: 3,
  Connecting: 3,
  Waiting: 2.5,
  "Plan Ready": 2,
  Completed: 1,
};
