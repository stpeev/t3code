import { useClientSettings } from "../../hooks/useSettings";

import { attentionHighlightClass } from "../Sidebar.logic.fork";

/**
 * Fork-owned parts of SidebarThreadRow: the attention highlight that animates
 * the titles of sidebar threads waiting on you.
 */
export function useSidebarThreadRowFork({
  props,
  shouldRecede,
  isSelected,
  isRegeneratingTitle,
}: {
  props: { isActive: boolean };
  shouldRecede: boolean;
  isSelected: boolean;
  isRegeneratingTitle: boolean;
}) {
  const attentionHighlight = useClientSettings((s) => s.attentionHighlight);
  // Bold rows other than the one you are looking at are the ones waiting on you.
  const needsAttention = !shouldRecede && !props.isActive && !isSelected;
  return {
    attentionClassName: needsAttention && attentionHighlightClass(attentionHighlight, "text"),
    regeneratingTitleClassName: isRegeneratingTitle && "opacity-55",
  };
}
