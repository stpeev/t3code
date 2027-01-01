import type { ContextWindowSnapshot } from "@t3tools/client-runtime/context-window";
import { deriveLastTurnUsage } from "@t3tools/client-runtime/context-window";
import { T, useMessages } from "gt-react";

import { Button } from "./ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { contextUsageStatusBannerItem } from "./chat/ComposerContextUsage.fork";
import { useMediaQuery } from "../hooks/useMediaQuery";

/**
 * Fork-owned parts of ChatView: the context usage status line with its Compact
 * action, hidden on phone viewports (fork issue #3, owner decision 2027-01-01:
 * phones then show no context indicator). ChatView adds the returned item to
 * the composer banner stack.
 */
export function useChatViewFork({
  routeThreadKey,
  activeContextWindow,
  serverProjection,
  manualCompactionProviderAvailable,
  compactDisabled,
  compactDisabledReason,
  composerRef,
}: {
  routeThreadKey: string;
  activeContextWindow: ContextWindowSnapshot | null;
  serverProjection: Parameters<typeof deriveLastTurnUsage>[0] | null;
  manualCompactionProviderAvailable: boolean;
  compactDisabled: boolean;
  compactDisabledReason: string | null;
  composerRef: { readonly current: { compactContext: () => void } | null };
}) {
  const m = useMessages();
  const isMobileViewport = useMediaQuery("max-sm");
  const compactBannerAction = (() => {
    const button = (
      <Button
        size="xs"
        variant="ghost"
        disabled={compactDisabled}
        onClick={() => {
          if (compactDisabled) return;
          composerRef.current?.compactContext();
        }}
      >
        <T>Compact</T>
      </Button>
    );
    return compactDisabledReason ? (
      <Tooltip>
        <TooltipTrigger render={<span className="inline-flex">{button}</span>} />
        <TooltipPopup side="top">{compactDisabledReason}</TooltipPopup>
      </Tooltip>
    ) : (
      button
    );
  })();
  const contextUsageStatusBanner =
    activeContextWindow !== null && !isMobileViewport
      ? contextUsageStatusBannerItem(
          `context-usage-status:${routeThreadKey}`,
          activeContextWindow,
          serverProjection ? deriveLastTurnUsage(serverProjection) : null,
          manualCompactionProviderAvailable ? compactBannerAction : null,
          m,
        )
      : null;
  return { contextUsageStatusBanner };
}

/**
 * Fork-owned part of ChatView: a server thread whose worktree folder is gone
 * reads as non-Git; that missing folder is what the recovery control replaces.
 */
export function getWorktreeMissingFork({
  routeKind,
  activeThreadWorktreePath,
  isGitRepo,
}: {
  routeKind: string;
  activeThreadWorktreePath: string | null;
  isGitRepo: boolean;
}) {
  // A worktree is always a Git checkout, so one that reads as non-Git has lost its folder.
  const worktreeMissing = routeKind === "server" && activeThreadWorktreePath !== null && !isGitRepo;
  return worktreeMissing;
}
