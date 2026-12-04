import {
  diffSearchLineKey,
  locateTextColumns,
  type DiffSearchMatch,
  type DiffSearchSide,
} from "./diffSearch.fork";

const MATCH_HIGHLIGHT = "t3-diff-search";
const ACTIVE_HIGHLIGHT = "t3-diff-search-active";

/** `::highlight()` rules only reach text inside the viewer when they live in its shadow root. */
export const DIFF_SEARCH_UNSAFE_CSS = `
::highlight(${MATCH_HIGHLIGHT}) {
  background-color: light-dark(rgb(234 179 8 / 0.32), rgb(234 179 8 / 0.3));
}

::highlight(${ACTIVE_HIGHLIGHT}) {
  background-color: light-dark(rgb(249 115 22 / 0.55), rgb(249 115 22 / 0.6));
}
`;

interface DiffSearchHighlights {
  readonly match: Highlight;
  readonly active: Highlight;
  /** A range can only paint in the document that owns its nodes, so it comes from that document. */
  readonly createRange: () => Range;
}

const highlightsByDocument = new WeakMap<Document, DiffSearchHighlights | null>();

/** The right panel can be portaled into a popout window, so the registry follows the viewer's document. */
function highlightsFor(node: Node): DiffSearchHighlights | null {
  const ownerDocument = node.ownerDocument;
  if (ownerDocument === null) return null;
  const view = ownerDocument.defaultView;
  if (view === null) return null;
  const cached = highlightsByDocument.get(ownerDocument);
  if (cached !== undefined) return cached;
  const supported =
    view.CSS !== undefined && "highlights" in view.CSS && typeof view.Highlight === "function";
  const highlights = supported
    ? (() => {
        const match = new view.Highlight();
        match.priority = 0;
        const active = new view.Highlight();
        active.priority = 1;
        view.CSS.highlights.set(MATCH_HIGHLIGHT, match);
        view.CSS.highlights.set(ACTIVE_HIGHLIGHT, active);
        return { match, active, createRange: () => ownerDocument.createRange() };
      })()
    : null;
  highlightsByDocument.set(ownerDocument, highlights);
  return highlights;
}

function rowSide(row: HTMLElement): DiffSearchSide {
  const column = row.closest("[data-code]");
  if (column?.hasAttribute("data-deletions")) return "deletions";
  if (column?.hasAttribute("data-additions")) return "additions";
  return row.dataset.lineType === "change-deletion" ? "deletions" : "additions";
}

function textNodesOf(row: HTMLElement): Text[] {
  const nodes: Text[] = [];
  const walker = row.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
  return nodes;
}

/** Owns one viewer's ranges inside each document's page-wide highlight registry. */
export function createDiffSearchHighlighter() {
  const paintedByFile = new Map<string, { highlights: DiffSearchHighlights; ranges: Range[] }>();

  const clearFile = (fileId: string) => {
    const painted = paintedByFile.get(fileId);
    if (!painted) return;
    paintedByFile.delete(fileId);
    for (const range of painted.ranges) {
      painted.highlights.match.delete(range);
      painted.highlights.active.delete(range);
    }
  };

  const paintFile = (
    fileId: string,
    container: HTMLElement,
    lines: ReadonlyMap<string, ReadonlyArray<number>> | undefined,
    matches: ReadonlyArray<DiffSearchMatch>,
    activeIndex: number,
  ) => {
    clearFile(fileId);
    const root = container.shadowRoot;
    if (!lines || !root) return;
    const highlights = highlightsFor(container);
    if (!highlights) return;
    const ranges: Range[] = [];
    for (const row of root.querySelectorAll<HTMLElement>("[data-content] [data-line]")) {
      const indices = lines.get(diffSearchLineKey(rowSide(row), Number(row.dataset.line)));
      if (!indices) continue;
      const nodes = textNodesOf(row);
      const lengths = nodes.map((node) => node.data.length);
      for (const index of indices) {
        const match = matches[index];
        const located = match && locateTextColumns(lengths, match.start, match.end);
        if (!located) continue;
        const range = highlights.createRange();
        range.setStart(nodes[located.start.node]!, located.start.offset);
        range.setEnd(nodes[located.end.node]!, located.end.offset);
        (index === activeIndex ? highlights.active : highlights.match).add(range);
        ranges.push(range);
      }
    }
    if (ranges.length > 0) paintedByFile.set(fileId, { highlights, ranges });
  };

  const clear = () => {
    for (const fileId of paintedByFile.keys()) clearFile(fileId);
  };

  return { paintFile, clearFile, clear };
}
