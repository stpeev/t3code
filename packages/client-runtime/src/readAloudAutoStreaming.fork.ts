import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import { splitMarkdownStreamBlocks } from "@t3tools/shared/markdownStreamBlocks";
import { looksLikeInterimNarration } from "@t3tools/shared/orchestrationV2Timeline";

import {
  autoRunEligibility,
  autoStreamIdentityKey,
  type AutoStreamIdentity,
} from "./readAloudAuto.fork.ts";
import type { ReadAloudState } from "./readAloud.ts";

/**
 * The playback boundary the feeder drives. In apps/web this maps to the shared readAloudController,
 * which stays byte-identical (2026-12-27 challenge). Injected so the feeder stays pure and
 * unit-testable. Contract: start() must not throw — report failures with a "playback-error" event.
 */
export interface AutoPlayback {
  /** True when the boundary is completely idle (no reading, no error) — used for stale in-flight recovery. */
  isIdle(): boolean;
  /** True when a start for this identity is safe: idle, or the boundary's own error for this identity (recovery). Gates every pump (review code-blocker 1). */
  canStart(identityKey: string): boolean;
  start(identityKey: string, markdown: string, from: number): void;
  stop(): void;
}

export type AutoFeedEvent =
  | {
      readonly type: "delta";
      readonly identity: AutoStreamIdentity;
      readonly text: string;
      readonly runStatus: OrchestrationV2RunStatus;
    }
  | { readonly type: "playback-idle" }
  | { readonly type: "playback-error" }
  | { readonly type: "allow-audio" }
  | {
      readonly type: "cancel";
      readonly identity?: AutoStreamIdentity;
      /** Direct identity key (the row read-aloud id) for per-message manual actions. */
      readonly identityKey?: string;
      /** false for pause/settings-change: clear pending work but never stop the user's playback (decision 10). */
      readonly stopPlayback?: boolean;
    };

type StreamState = {
  lastText: string;
  /** Block-aligned spoken frontier: end of the last block whose playback completed (decision 5). */
  frontier: number;
  /** Stable text available up to this offset (finishedLength while streaming, full length at completion). */
  pendingUpTo: number;
  /** Set while a start() is in flight; the frontier advances to it only on playback-idle. */
  inFlightUpTo: number | null;
  completionOnly: boolean;
  /** True once a start() has been issued — gates the interim check and the mid-stream abort. */
  everStarted: boolean;
  flushed: boolean;
};

export type AutoFeederSnapshot = {
  readonly latched: boolean;
  readonly speakingKey: string | null;
  readonly frontier: number;
  readonly pendingUpTo: number;
};

/**
 * Stable-block feeder: idle-only restarts, autoplay latch, frontier re-synthesis recovery
 * (decisions 5, 9, 15-16). Pure; callers wire preference, consent and manual events, and must
 * seedBaseline() on reconnect/history snapshots so backlog is never narrated (decision 13).
 */
export function createAutoStreamingFeeder(
  playback: AutoPlayback,
  options: { readonly isInterim?: (text: string) => boolean } = {},
) {
  const isInterim = options.isInterim ?? looksLikeInterimNarration;
  const streams = new Map<string, StreamState>();
  /** Identities that must not be restarted implicitly (decision 4). */
  const seen = new Set<string>();
  /** Bounded retention (review code-minor 6): cap the seen set so long sessions cannot grow it forever. */
  const markSeen = (key: string) => {
    if (seen.size >= 256) seen.clear();
    seen.add(key);
  };
  let latched = false;
  let speakingKey: string | null = null;

  const stateOf = (key: string): StreamState => {
    let st = streams.get(key);
    if (!st) {
      // Bounded retention (review code-minor 6): evict the oldest idle stream beyond 64.
      if (streams.size >= 64) {
        const oldest = streams.keys().next().value;
        if (oldest !== undefined && oldest !== speakingKey) streams.delete(oldest);
      }
      st = {
        lastText: "",
        frontier: 0,
        pendingUpTo: 0,
        inFlightUpTo: null,
        completionOnly: false,
        everStarted: false,
        flushed: false,
      };
      streams.set(key, st);
    }
    return st;
  };

  const abort = (key: string, stopPlayback = true) => {
    markSeen(key);
    streams.delete(key);
    if (speakingKey === key) {
      if (stopPlayback) playback.stop();
      speakingKey = null;
    }
  };

  /** Starts the next stable slice when the boundary can accept it and nothing is in flight (decisions 9, 15; review code-blocker 1). */
  const pump = (key: string) => {
    if (latched || speakingKey !== null || !playback.canStart(key)) return;
    const st = streams.get(key);
    if (!st || st.inFlightUpTo !== null) return;
    if (st.frontier >= st.pendingUpTo) return; // nothing stable left; also guards the :648 no-op
    speakingKey = key;
    st.inFlightUpTo = st.pendingUpTo;
    try {
      playback.start(key, st.lastText.slice(0, st.pendingUpTo), st.frontier);
      st.everStarted = true;
    } catch {
      // Treat a synchronous start failure like a playback error: latch, no automatic retry.
      speakingKey = null;
      st.inFlightUpTo = null;
      latched = true;
    }
  };

  const pumpAll = () => {
    for (const key of streams.keys()) pump(key);
  };

  return {
    get latched(): boolean {
      return latched;
    },
    get speakingKey(): string | null {
      return speakingKey;
    },
    snapshot(identity: AutoStreamIdentity): AutoFeederSnapshot | undefined {
      const st = streams.get(autoStreamIdentityKey(identity));
      if (!st) return undefined;
      return { latched, speakingKey, frontier: st.frontier, pendingUpTo: st.pendingUpTo };
    },
    /**
     * Silent baseline for reconnect/history snapshots so backlog is never narrated (decision 13).
     * history (default): the whole snapshot is baseline — frontier at the text end, identity seen.
     * live: baseline only the stable prefix (block-aligned finishedLength) so the stream's live
     * continuation beyond it still narrates; the unstable tail is never baselined mid-block.
     */
    seedBaseline(
      identity: AutoStreamIdentity,
      text: string,
      options: { live?: boolean } = {},
    ): void {
      const key = autoStreamIdentityKey(identity);
      const st = stateOf(key);
      st.lastText = text;
      if (options.live) {
        st.frontier = splitMarkdownStreamBlocks(text)?.finishedLength ?? text.length;
      } else {
        st.frontier = text.length;
        markSeen(key);
      }
      st.pendingUpTo = st.frontier;
      st.everStarted = true;
    },
    handle(event: AutoFeedEvent): void {
      switch (event.type) {
        case "delta": {
          const key = autoStreamIdentityKey(event.identity);
          if (seen.has(key)) return;
          const st = stateOf(key);
          // Self-heal a stale in-flight marker: if the boundary is completely idle again, the
          // previous start either completed (events missed) or no-op'd (review code-major 3) —
          // advance the block-aligned frontier either way; only blank/unspeakable text is skipped.
          if (st.inFlightUpTo !== null && playback.isIdle()) {
            st.frontier = st.inFlightUpTo;
            st.inFlightUpTo = null;
            if (speakingKey === key) speakingKey = null;
          }
          if (st.flushed) return; // completion already flushed; ignore further deltas (review integration-major)
          const eligibility = autoRunEligibility(event.runStatus);
          if (eligibility === "drop") {
            abort(key); // failed/interrupted/cancelled/rolled_back drop all unspoken work (decision 3)
            return;
          }
          if (eligibility === "wait") return; // queued/waiting: not eligible yet, stay silent
          const hadPriorText = st.lastText.length > 0;
          // Append-only validation on every delta (decision 5): length check first, then prefix.
          if (event.text.length < st.lastText.length || !event.text.startsWith(st.lastText)) {
            abort(key);
            return;
          }
          st.lastText = event.text;
          if (eligibility === "completed") {
            if (!st.everStarted && !hadPriorText) {
              // Completion with no prior deltas is a reconnect/history snapshot: seed silently.
              st.frontier = event.text.length;
              st.pendingUpTo = st.frontier;
              st.everStarted = true;
              markSeen(key);
              return;
            }
            // Completion flushes the remaining tail as one final start (decision 3).
            st.pendingUpTo = event.text.length;
            st.flushed = true;
            st.completionOnly = true;
            pump(key);
            return;
          }
          const split = splitMarkdownStreamBlocks(event.text);
          if (split === null) {
            // Document-wide syntax: hold the remainder for completion; spoken audio is unchanged
            // (decisions 6-7).
            st.completionOnly = true;
            return;
          }
          st.pendingUpTo = split.finishedLength;
          const newStable = event.text.slice(st.frontier, split.finishedLength);
          if (
            st.everStarted &&
            split.finished.length > 0 &&
            isInterim(split.finished[split.finished.length - 1]!)
          ) {
            // Detected interim narration mid-stream aborts feeding and marks the identity seen
            // (decision 4).
            abort(key);
            return;
          }
          if (!st.everStarted) {
            // Interim gate (decision 2): start only once stable, non-interim text exists. MVP note:
            // the first start speaks from the frontier, so a leading interim opener block may be
            // included in the first utterance (bounded, disclosed in the implementation report).
            const blocks = newStable.split(/\n[ \t]*\n/);
            if (!blocks.some((block) => block.trim().length > 0 && !isInterim(block))) return;
          }
          pump(key);
          return;
        }
        case "playback-idle": {
          // The boundary is idle: advance the in-flight block's frontier if one was speaking
          // (decision 5), then always re-pump — a manual reading that just ended must not strand
          // pending automatic work (review code-blocker 1), and a completion that arrived
          // mid-flight must still speak its tail before the stream retires (review integration-major).
          const key = speakingKey;
          speakingKey = null;
          if (key !== null) {
            const st = streams.get(key);
            if (st && st.inFlightUpTo !== null) {
              st.frontier = st.inFlightUpTo;
              st.inFlightUpTo = null;
            }
          }
          pumpAll();
          // Retire flushed streams only once their tail has actually been spoken.
          for (const [k, st] of streams) {
            if (st.flushed && st.inFlightUpTo === null && st.frontier >= st.pendingUpTo) {
              streams.delete(k);
              markSeen(k);
            }
          }
          return;
        }
        case "playback-error": {
          // The controller already disposed the item (readAloud.ts:749-750). Latch so the feeder
          // gates before prepare — no retry loop (decision 15). The frontier does NOT advance: the
          // interrupted block was not completed, so recovery re-speaks it from its start (decision 16).
          latched = true;
          if (speakingKey !== null) {
            const st = streams.get(speakingKey);
            if (st) st.inFlightUpTo = null;
            speakingKey = null;
          }
          return;
        }
        case "allow-audio": {
          // User gesture: the caller primes the shared element (primeAudio) first, then releases the
          // latch; pump re-synthesizes from the block-aligned frontier (decision 16). No automatic
          // retry happens anywhere else.
          latched = false;
          pumpAll();
          return;
        }
        case "cancel": {
          // Manual actions clear pending work and mark identities seen (decisions 8, 10, 14);
          // the latch clears because a manual gesture is user activation. stopPlayback=false
          // (pause, settings change) never stops the user's playback (decision 10).
          const stopPlayback = event.stopPlayback ?? true;
          const key =
            event.identityKey ??
            (event.identity ? autoStreamIdentityKey(event.identity) : undefined);
          if (key !== undefined) {
            abort(key, stopPlayback);
          } else {
            for (const key of streams.keys()) markSeen(key);
            streams.clear();
            if (speakingKey !== null) {
              if (stopPlayback) playback.stop();
              speakingKey = null;
            }
          }
          latched = false;
          return;
        }
      }
    },
  };
}

/**
 * Dispatches controller transitions to feeder events, deferring idle publishes by a microtask:
 * release() publishes idle BEFORE the catch publishes error (readAloud.ts:749-750), and treating
 * that idle as completion would skip the latch and advance the frontier past unspoken text
 * (review code-blocker 2). An error in the same synchronous sequence wins.
 */
export function createAutoControllerTransitionDispatcher(
  dispatch: (event: "playback-idle" | "playback-error") => void,
) {
  let previous: ReadAloudState | null = null;
  let pendingIdle = false;
  return {
    handle(next: ReadAloudState, speakingKey: string | null): void {
      const prev = previous;
      previous = next;
      if (next.status === "error") {
        pendingIdle = false;
        if (speakingKey !== null && next.id === speakingKey) dispatch("playback-error");
        return;
      }
      if (next.status === "idle") {
        if (prev !== null && prev.status !== "idle" && !pendingIdle) {
          pendingIdle = true;
          queueMicrotask(() => {
            if (!pendingIdle) return;
            pendingIdle = false;
            dispatch("playback-idle");
          });
        }
        return; // repeated idle publishes keep a pending dispatch alive
      }
      pendingIdle = false;
    },
  };
}
