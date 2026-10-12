import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import {
  filterVisibleThreadListThreads,
  type VisibleThreadListThread,
} from "@t3tools/client-runtime/state/thread-list";
import { resolveSidebarRouteReveal as resolveUpstreamSidebarRouteReveal } from "./routeReveal";
import type { SidebarRouteReveal } from "./routeReveal";

export { useActiveRowReveal } from "./routeReveal";
export type { SidebarRouteReveal } from "./routeReveal";

export function revealClickedRow(event: { readonly currentTarget: EventTarget | null }): void {
  const row = event.currentTarget;
  if (isElementOfAnyWindow(row)) row.scrollIntoView({ block: "nearest" });
}

interface ResolveSidebarRouteRevealInput<T extends VisibleThreadListThread> {
  readonly reveal: SidebarRouteReveal;
  readonly routeKey: string | null;
  readonly routeKeyInPlace: boolean;
  readonly isSearching: boolean;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly scopedEnvironmentIds?: ReadonlySet<EnvironmentId> | null;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly findThread: (key: string) => T | undefined;
}

export function resolveSidebarRouteReveal<T extends VisibleThreadListThread>(
  input: ResolveSidebarRouteRevealInput<T>,
) {
  const { scopedEnvironmentIds = null } = input;
  const upstream = resolveUpstreamSidebarRouteReveal(input);
  const thread =
    upstream.pendingKey === null || input.isSearching
      ? undefined
      : input.findThread(upstream.pendingKey);
  const hiddenByEnvironmentScope =
    thread !== undefined &&
    scopedEnvironmentIds !== null &&
    !scopedEnvironmentIds.has(thread.environmentId) &&
    filterVisibleThreadListThreads([thread], {
      scopedProjectKeys: null,
      delegatedUnderParent: input.delegatedUnderParent,
    }).length === 1;
  return {
    ...upstream,
    widensScope: upstream.hiddenThread !== null || hiddenByEnvironmentScope,
    revealEnvironmentId:
      hiddenByEnvironmentScope && thread !== undefined ? thread.environmentId : null,
  };
}
