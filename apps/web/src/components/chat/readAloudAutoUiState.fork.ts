/**
 * UI state store for automatic read-aloud (decision 12 live region, review m6 speakingId gate).
 * Deliberately free of speech/readAloud imports so browser-test module mocks of that module stay
 * valid (ChatMarkdown.browser.test.tsx mocks it without primeAudio).
 */

export type AutoReadAloudUiState = {
  readonly enabled: boolean;
  readonly latched: boolean;
  readonly speaking: boolean;
  readonly speakingId: string | null;
  readonly speakingStreaming: boolean;
};

let uiState: AutoReadAloudUiState = {
  enabled: false,
  latched: false,
  speaking: false,
  speakingId: null,
  speakingStreaming: false,
};
const uiListeners = new Set<() => void>();

export function publishUi(next: AutoReadAloudUiState): void {
  if (
    next.enabled === uiState.enabled &&
    next.latched === uiState.latched &&
    next.speaking === uiState.speaking &&
    next.speakingId === uiState.speakingId &&
    next.speakingStreaming === uiState.speakingStreaming
  ) {
    return;
  }
  uiState = next;
  for (const listener of uiListeners) listener();
}

export function getAutoReadAloudUiSnapshot(): AutoReadAloudUiState {
  return uiState;
}

export function subscribeAutoReadAloudUi(listener: () => void): () => void {
  uiListeners.add(listener);
  return () => {
    uiListeners.delete(listener);
  };
}

/** True while the given read-aloud id is auto-narrating a still-streaming row (decision 11). */
export function isAutoStreamingNarration(readAloudId: string): boolean {
  return uiState.speakingStreaming && uiState.speakingId === readAloudId;
}
