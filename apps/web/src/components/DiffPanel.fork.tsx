import type { FileDiffMetadata } from "@pierre/diffs";
import type { ReviewDiffPreviewSource } from "@t3tools/contracts/review";
import { useGT } from "gt-react";
import { SearchIcon } from "lucide-react";
import { useState } from "react";

import { useStableCallback } from "../hooks/useStableCallback";
import type { AnnotatableCodeViewHandle } from "./diffs/AnnotatableCodeView";
import { DiffSearchBar } from "./diffs/DiffSearchBar.fork";
import { useDiffSearch } from "./diffs/useDiffSearch.fork";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { Toggle } from "./ui/toggle-group";

/**
 * Fork-owned find-in-diff wiring for DiffPanel: the search state, the code viewer handle it
 * searches, and the viewer callbacks that paint match highlights after each render. The
 * upstream values it builds on (the viewer attach/flush callbacks, the mount key, the lazy
 * source scope) are passed in as arguments.
 */
export function useDiffPanelForkSearch({
  files,
  expandFile,
  attachCodeView,
  flushCodeView,
  codeViewMountKey,
  lazySource,
  filePatchScope,
}: {
  files: ReadonlyArray<{
    fileKey: string;
    fileDiff: FileDiffMetadata;
    collapsed: boolean;
  }>;
  expandFile: (fileId: string) => void;
  attachCodeView: (handle: AnnotatableCodeViewHandle | null) => void;
  flushCodeView: () => void;
  codeViewMountKey: string;
  lazySource: ReviewDiffPreviewSource | null;
  filePatchScope: string;
}) {
  const [codeView, setCodeView] = useState<AnnotatableCodeViewHandle | null>(null);
  const diffSearch = useDiffSearch({
    items: files.map(({ fileKey, fileDiff, collapsed }) => ({
      id: fileKey,
      fileDiff,
      collapsed,
    })),
    viewer: codeView,
    expandFile,
  });
  const attachCodeViewWithSearch = useStableCallback((handle: AnnotatableCodeViewHandle | null) => {
    attachCodeView(handle);
    setCodeView(handle);
  });
  const onCodeViewPostRender = useStableCallback(
    (...args: Parameters<typeof diffSearch.onPostRender>) => {
      flushCodeView();
      diffSearch.onPostRender(...args);
    },
  );
  return {
    diffSearch,
    attachCodeView: attachCodeViewWithSearch,
    onCodeViewPostRender,
    codeViewKey: `${codeViewMountKey}:${lazySource ? filePatchScope : "preview"}`,
    codeViewContainerProps: {
      className: "relative min-h-0 min-w-0 flex-1",
      onKeyDownCapture: diffSearch.onKeyDownCapture,
    },
  };
}

/** Header toolbar toggle that opens the find-in-diff bar. */
export function DiffPanelSearchToggle({
  search,
}: {
  search: ReturnType<typeof useDiffPanelForkSearch>["diffSearch"];
}) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <Toggle
          className="@max-[30rem]/diff-header:hidden"
          aria-label={search.open ? gt`Close find in diff` : gt`Find in diff`}
          variant="ghost"
          size="sm"
          pressed={search.open}
          onPressedChange={(pressed) => {
            if (pressed) search.openSearch();
            else search.close();
          }}
        />
      }
      label={search.open ? gt`Close find` : gt`Find in diff`}
    >
      <SearchIcon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

/** The find-in-diff bar, floating over the top of the code viewer. */
export function DiffPanelSearchOverlay({
  search,
}: {
  search: ReturnType<typeof useDiffPanelForkSearch>["diffSearch"];
}) {
  if (!search.open) return null;
  return (
    <div className="absolute top-1 right-3 z-10">
      <DiffSearchBar
        query={search.query}
        onQueryChange={search.setQuery}
        history={search.history}
        onClearHistory={search.clearHistory}
        focusToken={search.focusToken}
        matchCount={search.matchCount}
        activeIndex={search.activeIndex}
        truncated={search.truncated}
        onNext={search.next}
        onPrevious={search.previous}
        onClose={search.close}
      />
    </div>
  );
}
