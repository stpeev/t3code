import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

import { buildFileDiffEntries, getRenderablePatch } from "../../lib/diffRendering";
import { findDiffMatches, indexDiffMatchesByLine } from "./diffSearch.fork";
import { createDiffSearchHighlighter } from "./diffSearchHighlights.fork";
import { StyledDiffCodeView } from "./StyledDiffCodeView";

const PATCH = [
  "diff --git a/limits.tsx b/limits.tsx",
  "--- a/limits.tsx",
  "+++ b/limits.tsx",
  "@@ -1,3 +1,3 @@",
  "       <UserExceptionsSection",
  "-      <GroupFilterLimitNotice",
  "+      <GroupFilterLimitNotice groupId={activeGroupId}",
  "       search={search}",
  "",
].join("\n");

function searchInputs() {
  const parsed = getRenderablePatch(PATCH, "diff-search-highlights-test");
  if (parsed?.kind !== "files") throw new Error("Expected file diffs");
  const entries = buildFileDiffEntries(parsed.files);
  const fileKey = entries[0]!.fileKey;
  const result = findDiffMatches(
    entries.map(({ fileDiff }) => ({ id: fileKey, fileDiff })),
    "GroupFilterLimitNotice",
  );
  return { fileKey, matches: result.matches, lines: indexDiffMatchesByLine(result.matches) };
}

function DiffView() {
  const parsed = getRenderablePatch(PATCH, "diff-search-highlights-test");
  if (parsed?.kind !== "files") throw new Error("Expected file diffs");
  return (
    <StyledDiffCodeView
      className="h-[300px] w-[700px]"
      items={buildFileDiffEntries(parsed.files).map(({ fileDiff, fileKey, fileVersion }) => ({
        type: "diff",
        id: fileKey,
        fileDiff,
        version: fileVersion,
      }))}
      options={{ theme: "pierre-light", themeType: "light", diffStyle: "unified" }}
    />
  );
}

function paintedRanges(view: Window & typeof globalThis) {
  const read = (name: string) => [
    ...((view.CSS.highlights.get(name) as Highlight | undefined) ?? []),
  ];
  return { match: read("t3-diff-search"), active: read("t3-diff-search-active") };
}

/**
 * Paints the way the viewer does, retrying until the viewer holds the rows: a popout document's registry
 * only receives ranges from a range created in that same document.
 */
async function paintInDocument(doc: Document) {
  const view = doc.defaultView as (Window & typeof globalThis) | null;
  if (!view) throw new Error("Expected a view");
  const highlighter = createDiffSearchHighlighter();
  const { fileKey, matches, lines } = searchInputs();
  let painted = paintedRanges(view);
  await vi.waitFor(() => {
    const container = doc.querySelector<HTMLElement>("diffs-container");
    if (container) highlighter.paintFile(fileKey, container, lines.get(fileKey), matches, 0);
    painted = paintedRanges(view);
    expect(painted.active).toHaveLength(1);
    expect(painted.match).toHaveLength(1);
  });
  return { matches, ...painted };
}

it("highlights a match on a removed line", async () => {
  await using _screen = await render(<DiffView />, { router: false });

  const { matches, match, active } = await paintInDocument(document);

  expect(matches.map((candidate) => `${candidate.side}:${candidate.lineNumber}`)).toEqual([
    "deletions:2",
    "additions:2",
  ]);
  expect(match.map((range) => range.toString())).toEqual(["GroupFilterLimitNotice"]);
  expect(active.map((range) => range.toString())).toEqual(["GroupFilterLimitNotice"]);
  const row = active[0]!.startContainer.parentElement?.closest("[data-line]");
  expect(row?.getAttribute("data-line-type")).toBe("change-deletion");
  expect(row?.getAttribute("data-line")).toBe("2");
});

it("highlights in a popout document, where the main window's registry cannot paint", async () => {
  const iframe = document.createElement("iframe");
  iframe.style.cssText = "width:760px;height:360px;border:0";
  document.body.appendChild(iframe);
  const popoutDocument = iframe.contentDocument!;
  const popoutRoot = popoutDocument.createElement("div");
  popoutDocument.body.appendChild(popoutRoot);

  try {
    await using _screen = await render(createPortal(<DiffView />, popoutRoot), { router: false });
    const mainBefore = paintedRanges(window).active.length;

    const { active } = await paintInDocument(popoutDocument);

    expect(active.map((range) => range.toString())).toEqual(["GroupFilterLimitNotice"]);
    expect(active[0]!.startContainer.isConnected).toBe(true);
    expect(active[0]!.startContainer.ownerDocument).toBe(popoutDocument);
    expect(paintedRanges(window).active.length).toBe(mainBefore);
  } finally {
    iframe.remove();
  }
});
