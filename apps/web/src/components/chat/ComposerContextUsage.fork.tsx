import {
  type ContextWindowSnapshot,
  type LastTurnUsage,
  summarizeContextUsage,
} from "@t3tools/client-runtime/context-window";
import { GaugeIcon } from "lucide-react";
import type { ReactNode } from "react";

import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { msg, type M } from "gt-react";

/**
 * The always-on compact context usage indicator. A single-line persistent status
 * with an optional action (e.g. Compact) and no dismiss.
 */
export function contextUsageStatusBannerItem(
  id: string,
  snapshot: ContextWindowSnapshot,
  lastTurn: LastTurnUsage | null,
  actions: ReactNode,
  m: M,
): ComposerBannerStackItem {
  const summary = summarizeContextUsage(snapshot, lastTurn, m);
  return {
    id,
    variant: "default",
    icon: <GaugeIcon />,
    title: summary.tokens,
    description:
      summary.percentage !== null ? m(msg`${{ percentage: summary.percentage }} used`) : undefined,
    actions,
  };
}
