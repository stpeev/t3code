import type { CSSProperties, PointerEvent } from "react";

/** Widest row width seen so far, written by `useFileTreeScrollWidth`. */
export const FILE_TREE_CONTENT_WIDTH_PROPERTY = "--t3-tree-content-width";

export const PIERRE_TREE_UNSAFE_CSS = `
  :host {
    --trees-bg-override: transparent;
    --trees-selected-bg-override: color-mix(in srgb, currentColor 12%, transparent);
    --trees-hover-bg-override: color-mix(in srgb, currentColor 7%, transparent);
    --trees-border-color-override: color-mix(in srgb, currentColor 14%, transparent);
    --trees-font-family-override: var(--font-sans);
    --trees-font-size-override: 0.75rem;
  }
  [data-truncate-content='visible'] { overflow: hidden; text-overflow: ellipsis; }
  [data-truncate-marker] { display: none; }
  button[data-type='item'], button[data-type='item']::before { border-radius: var(--radius-md); }
  svg[data-icon-name='t3-tree-icon-loading'] { opacity: 0.6; }
  @media (forced-colors: active) {
    :host {
      --trees-selected-bg-override: Highlight;
      --trees-selected-fg-override: HighlightText;
      --trees-selected-focused-border-color-override: HighlightText;
    }
    button[data-item-selected='true'] { forced-color-adjust: none; }
    button[data-item-selected='true'] * { color: HighlightText; }
  }
  @media (prefers-reduced-motion: no-preference) {
    svg[data-icon-name='t3-tree-icon-loading'] { animation: t3-tree-spin 1s linear infinite; }
  }
  @keyframes t3-tree-spin { to { transform: rotate(360deg); } }

  /* Names render in full and the tree scrolls sideways instead of middle-truncating them. */
  [data-file-tree-virtualized-scroll='true'] { overflow-x: auto; }
  [data-file-tree-virtualized-list='true'] {
    width: max-content;
    min-width: max(100%, var(${FILE_TREE_CONTENT_WIDTH_PROPERTY}, 0px));
  }
  [data-item-section='content'],
  [data-truncate-group-container='middle'] > div { flex: none; }
  [data-item-section='content'],
  [data-truncate-container] { overflow: visible; }
  [data-truncate-grid] { grid-template-columns: max-content; }
  [data-truncate-marker-cell],
  [data-truncate-fill],
  [data-truncate-content='overflow'] { display: none; }

  /* The status letter stays pinned to the visible edge, over the tree surface plus the row state. */
  [data-item-section='git'] {
    position: sticky;
    right: 0;
    box-sizing: content-box;
    margin-right: calc(-1 * var(--trees-item-padding-x));
    padding-inline: 4px var(--trees-item-padding-x);
    border-radius: 0 5px 5px 0;
    background-color: var(--background);
    background-image: linear-gradient(
      var(--truncate-marker-background-overlay-color),
      var(--truncate-marker-background-overlay-color)
    );
  }
`;

export function pierreTreeStyle(colorScheme: "light" | "dark"): CSSProperties {
  return {
    colorScheme,
    ["--trees-fg-override" as string]: "var(--contrast-foreground)",
    ["--trees-fg-muted-override" as string]: "var(--contrast-muted-foreground)",
    ["--trees-status-ignored-override" as string]: "var(--contrast-muted-foreground)",
  };
}

// Clipped labels are unreadable and the tree cannot scroll sideways, so a clipped row gets its full name as a native tooltip.
export function titleClippedPierreTreeRow(event: PointerEvent<HTMLElement>) {
  const row = event.nativeEvent
    .composedPath()
    .find(
      (node): node is HTMLElement =>
        node instanceof HTMLElement && node.matches("button[data-type='item']"),
    );
  if (!row) return;
  const label = row.getAttribute("aria-label");
  const clipped = Array.from(
    row.querySelectorAll<HTMLElement>("[data-truncate-content='visible']"),
  ).some((element) => element.scrollWidth > element.clientWidth);
  if (label && clipped) row.title = label;
  else row.removeAttribute("title");
}
