import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { SIDEBAR_ENVIRONMENT_ALL_KEYBINDING_COMMAND } from "@t3tools/contracts/keybindings";
import type { AttentionHighlight } from "@t3tools/contracts/settings";
import { threadKey as threadEntityKey } from "@t3tools/client-runtime/state/entities";
import { isShownUnderParent, movedThreadCopyKeys } from "@t3tools/client-runtime/state/threads";
import { sidebarEnvironmentIndexFromCommand } from "../keybindings";
import type { SidebarThreadSummary } from "../types";

/** A sweep cannot read on a 9px dot, so "slide" falls back to the soft pulse there. */
export function attentionHighlightClass(
  animation: AttentionHighlight,
  shape: "text" | "dot",
): string {
  if (animation === "none") return "";
  if (animation === "blink") return "motion-safe:animate-status-blink";
  return shape === "text" ? "status-sheen font-semibold" : "motion-safe:animate-status-pulse";
}

function isSidebarHiddenThread(thread: Pick<SidebarThreadSummary, "lineage">): boolean {
  return !isListedThreadLineage(thread.lineage);
}

// Subagent and side-chat threads have no sidebar row, so an open one is represented by
// its nearest listed ancestor. A broken chain (missing parent, cycle,
// other environment) resolves to the thread itself, which then matches no row.
export function resolveSidebarRowThreadId(
  threadId: ThreadId,
  environmentId: EnvironmentId,
  threads: readonly Pick<SidebarThreadSummary, "id" | "environmentId" | "lineage">[],
): ThreadId {
  const findThread = (id: ThreadId) =>
    threads.find((thread) => thread.id === id && thread.environmentId === environmentId);
  const visited = new Set<ThreadId>();
  let thread = findThread(threadId);
  while (thread !== undefined && isSidebarHiddenThread(thread)) {
    if (thread.lineage.parentThreadId === null || visited.has(thread.id)) return threadId;
    visited.add(thread.id);
    thread = findThread(thread.lineage.parentThreadId);
  }
  return thread?.id ?? threadId;
}

/**
 * `delegatedUnderParent` holds the tasks linked environments run for a thread
 * the sidebar lists, by thread key; they show under that thread, as subagents do.
 */
export function filterSidebarV2VisibleThreads<
  T extends Pick<SidebarThreadSummary, "archivedAt" | "environmentId" | "id" | "lineage"> & {
    projectId: string;
    handoff?: SidebarThreadSummary["handoff"];
  },
>(
  threads: readonly T[],
  scopedProjectKeys: ReadonlySet<string> | null,
  delegatedUnderParent: ReadonlySet<string>,
  scopedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
): T[] {
  const listed = threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      !isShownUnderParent(
        { environmentId: thread.environmentId, threadId: thread.id },
        thread.lineage,
        delegatedUnderParent,
      ) &&
      (scopedEnvironmentIds === null || scopedEnvironmentIds.has(thread.environmentId)) &&
      (scopedProjectKeys === null ||
        scopedProjectKeys.has(`${thread.environmentId}:${thread.projectId}`)),
  );
  // Only a continuation the sidebar lists hides its source; otherwise both would vanish.
  const movedCopies = movedThreadCopyKeys(listed);
  return listed.filter(
    (thread) =>
      !movedCopies.has(
        threadEntityKey({ environmentId: thread.environmentId, threadId: thread.id }),
      ),
  );
}

/**
 * The persisted environment scope resolves against the catalog: a stored id whose
 * environment is gone reads as unscoped, but the stored value is kept, so the scope
 * returns with the environment.
 */
export function resolveSidebarEnvironmentScopeIds(input: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly persistedIds: ReadonlyArray<EnvironmentId>;
}): EnvironmentId[] {
  const known = new Set(input.environmentIds);
  return [...new Set(input.persistedIds.filter((id) => known.has(id)))];
}

/** Map the fork's legacy inclusion key to upstream's canonical exclusions. */
export function resolveSidebarExcludedEnvironmentIds(input: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly excludedIds: ReadonlyArray<EnvironmentId>;
  readonly legacyScopeIds: ReadonlyArray<EnvironmentId> | undefined;
}): EnvironmentId[] {
  if (input.legacyScopeIds === undefined) return [...input.excludedIds];
  const selected = resolveSidebarEnvironmentScopeIds({
    environmentIds: input.environmentIds,
    persistedIds: input.legacyScopeIds,
  });
  if (selected.length === 0) return [];
  const selectedIds = new Set(selected);
  return input.environmentIds.filter((id) => !selectedIds.has(id));
}

/** The active inclusion scope: null means all, while an empty array means none. */
export function resolveSidebarEnvironmentScope(input: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly excludedIds: ReadonlyArray<EnvironmentId>;
}): EnvironmentId[] | null {
  if (input.excludedIds.length === 0) return null;
  const excludedIds = new Set(input.excludedIds);
  return input.environmentIds.filter((id) => !excludedIds.has(id));
}

/** Convert the toggle's nullable inclusion scope back to canonical exclusions. */
export function resolveSidebarEnvironmentExcludedIds(input: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly scopeIds: ReadonlyArray<EnvironmentId> | null;
}): EnvironmentId[] {
  if (input.scopeIds === null) return [];
  const scopeIds = new Set(input.scopeIds);
  return input.environmentIds.filter((id) => !scopeIds.has(id));
}

/**
 * Clicking an environment icon shows only that environment (radio semantics; the
 * All button is the way back). Shift-click toggles membership for multi-select.
 * A null scope means all environments, so a full selection collapses to it.
 */
export function resolveSidebarEnvironmentScopeToggle(input: {
  readonly scopedIds: ReadonlyArray<EnvironmentId> | null;
  readonly allIds: ReadonlyArray<EnvironmentId>;
  readonly target: EnvironmentId;
  readonly additive: boolean;
}): EnvironmentId[] | null {
  if (!input.additive) {
    return [input.target];
  }
  const effective = input.scopedIds === null ? [...input.allIds] : [...input.scopedIds];
  const next = effective.includes(input.target)
    ? effective.filter((id) => id !== input.target)
    : [...effective, input.target];
  return next.length === input.allIds.length ? null : next;
}

/**
 * The environment commands the sidebar claims. A keydown listener that filters by the commands
 * it handles must list these, or the chords resolve to nothing.
 */
export function isSidebarEnvironmentShortcutCommand(command: string | null): boolean {
  return (
    command === SIDEBAR_ENVIRONMENT_ALL_KEYBINDING_COMMAND ||
    (command !== null && sidebarEnvironmentIndexFromCommand(command) !== null)
  );
}

/**
 * The scope an environment shortcut asks for: All returns null, an index solos that
 * environment. Undefined when the command is not an environment shortcut or names no environment.
 */
export function resolveSidebarEnvironmentShortcut(input: {
  readonly command: string | null;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly scopedIds: ReadonlyArray<EnvironmentId> | null;
}): EnvironmentId[] | null | undefined {
  if (input.command === SIDEBAR_ENVIRONMENT_ALL_KEYBINDING_COMMAND) return null;
  const index = input.command === null ? null : sidebarEnvironmentIndexFromCommand(input.command);
  const target = index === null ? undefined : input.environmentIds[index];
  if (target === undefined) return undefined;
  return resolveSidebarEnvironmentScopeToggle({
    scopedIds: input.scopedIds,
    allIds: input.environmentIds,
    target,
    additive: false,
  });
}
