import {
  deriveLastTurnUsage,
  deriveLatestContextWindowSnapshot,
} from "@t3tools/client-runtime/context-window";

import { useSelectedThreadVisibleTurnItems } from "../../state/use-thread-detail";

/**
 * Fork-owned parts of ThreadRouteScreen: the live /context-usage snapshot for
 * the selected thread.
 */
export function useThreadRouteScreenFork(
  selectedThreadDetail: {
    readonly providerTurns?: ReadonlyArray<{ readonly tokenUsage?: unknown }>;
    readonly providerThreads: ReadonlyArray<{ readonly id: string }>;
    readonly thread: { readonly activeProviderThreadId: string };
  } | null,
) {
  const selectedVisibleTurnItems = useSelectedThreadVisibleTurnItems();
  // Same inputs as the web composer meter: live provider usage, then the provider thread, then compactions.
  const contextWindow = deriveLatestContextWindowSnapshot(
    selectedVisibleTurnItems,
    selectedThreadDetail?.providerTurns.findLast((turn) => turn.tokenUsage !== undefined)
      ?.tokenUsage ?? null,
    selectedThreadDetail?.providerThreads.find(
      (thread) => thread.id === selectedThreadDetail.thread.activeProviderThreadId,
    ),
  );
  const contextWindowLastTurn = selectedThreadDetail
    ? deriveLastTurnUsage(selectedThreadDetail)
    : null;
  return { contextWindow, contextWindowLastTurn };
}
