import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/context-window";
import { deriveLastTurnUsage } from "@t3tools/client-runtime/context-window";
import { msg, T, useMessages } from "gt-react";
import { useState } from "react";

import { useStableCallback } from "../hooks/useStableCallback";
import { Button } from "./ui/button";
import { toastManager } from "./ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { contextUsageBannerItem } from "./chat/ComposerContextUsage.fork";

/**
 * Fork-owned parts of ChatView: the /context-usage banner with its Compact
 * action. ChatView calls this hook and reads the returned object where the
 * fork adds the banner, the opener, and the requested banner items.
 */
export function useChatViewFork({
  routeThreadKey,
  activeContextWindow,
  serverProjection,
  selectedProvider,
  manualCompactionProviderAvailable,
  compactDisabled,
  compactDisabledReason,
  composerRef,
}: {
  routeThreadKey: string;
  activeContextWindow: ContextWindowSnapshot | null;
  serverProjection: Parameters<typeof deriveLastTurnUsage>[0] | null;
  selectedProvider: ProviderDriverKind;
  manualCompactionProviderAvailable: boolean;
  compactDisabled: boolean;
  compactDisabledReason: string | null;
  composerRef: { readonly current: { compactContext: () => void } | null };
}) {
  const m = useMessages();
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
  // The open /context-usage banner. Only the opening is stored, so the rows follow the live
  // snapshot; it closes on dismiss or when the thread changes, not on a new turn.
  const [contextUsagePanel, setContextUsagePanel] = useState<{
    readonly threadKey: string;
    readonly openedAt: number;
  } | null>(null);
  if (contextUsagePanel !== null && contextUsagePanel.threadKey !== routeThreadKey) {
    setContextUsagePanel(null);
  }
  const openContextUsage = () => {
    if (!activeContextWindow) {
      toastManager.add({
        type: "info",
        title: m(msg("No context usage reported for this thread yet")),
      });
      return false;
    }
    setContextUsagePanel({ threadKey: routeThreadKey, openedAt: Date.now() });
    return true;
  };
  const openContextUsageStable = useStableCallback(openContextUsage);
  const contextUsageBanner =
    contextUsagePanel !== null &&
    contextUsagePanel.threadKey === routeThreadKey &&
    activeContextWindow
      ? // A fresh id per opening: the stack keeps the last dismissed id as "exiting".
        contextUsageBannerItem(
          `context-usage:${contextUsagePanel.threadKey}:${contextUsagePanel.openedAt}`,
          activeContextWindow,
          serverProjection ? deriveLastTurnUsage(serverProjection) : null,
          selectedProvider,
          manualCompactionProviderAvailable ? compactBannerAction : null,
          () => setContextUsagePanel(null),
          m,
        )
      : null;
  return { openContextUsage, openContextUsageStable, contextUsageBanner };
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
