/**
 * Manual read-aloud action bus (decisions 10, 14). Controls emit BEFORE acting so the coordinator
 * clears pending automatic work first; state-subscription detection would race (review m18).
 */

export type ManualReadAloudActionKind =
  | "read"
  | "stop"
  | "preview"
  | "pause"
  | "resume"
  | "settings-change";

export type ManualReadAloudAction = {
  readonly kind: ManualReadAloudActionKind;
  /** Read-aloud id (`scopedThreadKey:messageId`) for per-message actions (Read); absent for bar/settings actions. */
  readonly readAloudId?: string;
  /**
   * Whether the coordinator should stop auto-owned playback. False for pause and settings-change:
   * those clear pending automatic work but must never stop the user's own playback (decision 10).
   */
  readonly stopPlayback: boolean;
};

type ManualReadAloudListener = (action: ManualReadAloudAction) => void;

const listeners = new Set<ManualReadAloudListener>();

export function emitManualReadAloudAction(action: ManualReadAloudAction): void {
  for (const listener of listeners) listener(action);
}

export function subscribeManualReadAloudActions(listener: ManualReadAloudListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
