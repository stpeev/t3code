import type { ThreadOutline } from "@t3tools/client-runtime/state/models";
import {
  deriveLastTurnUsage,
  deriveLatestContextWindowSnapshot,
} from "@t3tools/client-runtime/context-window";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useQuietVisibleTurnItems } from "../../state/use-thread-detail";

/**
 * Fork-owned parts of ThreadRouteScreen: the live /context-usage snapshot for
 * the selected thread.
 */
type ContextWindowThread = Pick<
  ThreadOutline,
  "thread" | "providerTurns" | "providerThreads" | "attempts" | "runs"
>;

export function useThreadRouteScreenFork(
  selectedThreadDetail: ContextWindowThread | null,
  selectedThreadDetailRef: ScopedThreadRef | null,
) {
  const selectedVisibleTurnItems = useQuietVisibleTurnItems(selectedThreadDetailRef);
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
