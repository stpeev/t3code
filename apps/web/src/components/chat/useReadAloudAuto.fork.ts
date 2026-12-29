import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { SpeechReadAloudSettings } from "@t3tools/client-runtime/read-aloud-mistral";
import {
  autoConsentMatches,
  autoRunStatusFromItemStatus,
  requiresHostedConsent,
  resolveAutoEnabled,
  type AutoStreamIdentity,
} from "@t3tools/client-runtime/read-aloud-auto";
import {
  createAutoControllerTransitionDispatcher,
  createAutoStreamingFeeder,
  type AutoPlayback,
} from "@t3tools/client-runtime/read-aloud-auto-streaming";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useAssistantMessageText, useTimelineVisibleTurnItems } from "../../state/entities";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { primeAudio, readAloudController } from "../../speech/readAloud";
import {
  useAutoConsent,
  useAutoPreference,
  useAutoThreadOverride,
} from "../../speech/readAloudAutoStorage.fork";
import { subscribeManualReadAloudActions } from "../../speech/readAloudManualEvents.fork";
import { useSpeechReadAloudSettings } from "../../speech/readAloudSettings.fork";
import { useThreadPopoutStore } from "../../threadPopoutStore";
import { publishUi } from "./readAloudAutoUiState.fork";

let activeFeeder: ReturnType<typeof createAutoStreamingFeeder> | null = null;
let currentAutoSettings: SpeechReadAloudSettings | null = null;
let currentTargetStreaming = false;
let lastEnabled = false;
let pendingAutoStart = false;
let coordinatorOwner: object | null = null;
const ownerListeners = new Set<() => void>();

function notifyOwnerListeners(): void {
  for (const listener of ownerListeners) listener();
}

function publishFromFeeder(
  feeder: ReturnType<typeof createAutoStreamingFeeder>,
  enabled: boolean,
): void {
  const speakingKey = feeder.speakingKey;
  publishUi({
    enabled,
    latched: feeder.latched,
    speaking: speakingKey !== null,
    speakingId: speakingKey,
    speakingStreaming: speakingKey !== null && currentTargetStreaming,
  });
}

/** Allow audio gesture for the recovery banner: primes the shared element, then releases the latch (decision 16). */
export function allowAutoReadAloudAudio(): void {
  primeAudio();
  if (activeFeeder) {
    activeFeeder.handle({ type: "allow-audio" });
    publishFromFeeder(activeFeeder, lastEnabled); // review minor: banner state must not lag the feeder
  }
}

/** Stop action for the recovery banner: clears pending automatic work and stops auto-owned playback. */
export function stopAutoReadAloud(): void {
  if (activeFeeder) {
    activeFeeder.handle({ type: "cancel", stopPlayback: true });
    publishFromFeeder(activeFeeder, lastEnabled);
  }
}

/**
 * Automatic read-aloud coordinator (decisions 1-24), mounted once from ThreadTimeline only. The
 * feeder identity key equals the row read-aloud id, so controller state aligns with the row.
 * Run status comes from the item's status record (decision 3, review code-major 4).
 */
export function useReadAloudAuto(
  threadDetailRef: ScopedThreadRef | null,
  options: { readonly disabled?: boolean } = {},
): void {
  const [enabled] = useAutoPreference();
  const settings = useSpeechReadAloudSettings();
  const storedConsent = useAutoConsent();
  const visibleTurnItems = useTimelineVisibleTurnItems(threadDetailRef);
  const ownerWindow = useOwnerWindow();
  const popouts = useThreadPopoutStore((state) => state.popouts);
  const popoutOpen = popouts.length > 0;
  const isPopout = ownerWindow !== window;

  const routeKey = threadDetailRef === null ? null : scopedThreadKey(threadDetailRef);
  const [threadOverride] = useAutoThreadOverride(routeKey);
  const enabledForThread = resolveAutoEnabled(enabled, threadOverride);
  // Last visible assistant message = the fresh active stream (decision 2). Inline on purpose:
  // the no-manual-memo rule has the React Compiler memoize this file instead.
  let targetMessageId: string | null = null;
  let targetItemId: string | null = null;
  let targetStatus: Parameters<typeof autoRunStatusFromItemStatus>[0] = "idle";
  if (routeKey !== null) {
    for (let index = visibleTurnItems.length - 1; index >= 0; index -= 1) {
      const item = visibleTurnItems[index]!.item;
      if (item.type === "assistant_message") {
        targetMessageId = item.messageId;
        // The text atom is keyed by turn-item id, not messageId (review code-blocker 1).
        targetItemId = item.id;
        targetStatus = item.status;
        break;
      }
    }
  }
  const targetRunStatus = autoRunStatusFromItemStatus(targetStatus);

  const consentKey = {
    provider: settings.provider,
    environmentId: settings.environmentId,
    mode: "auto",
  } as const;
  const consented =
    !requiresHostedConsent(settings.provider) || autoConsentMatches(storedConsent, consentKey);
  const gateActive =
    enabledForThread &&
    options.disabled !== true &&
    settings.provider !== "off" &&
    targetMessageId !== null;

  // Subscribe to live text only while the gate is active: flag-off must stay a no-op and must not
  // re-render the timeline on every delta (review integration-major, quiet-atom design). The text
  // atom is keyed by turn-item id, not messageId (review code-blocker 1).
  const liveText = useAssistantMessageText(
    threadDetailRef,
    gateActive ? (targetItemId ?? undefined) : undefined,
  );

  // Single owner per module: two mounted timelines (background route, popout) must never drive the
  // one shared controller twice (review code-major 3). First mount wins; popouts never activate.
  // Ownership is an external store read via useSyncExternalStore — no setState inside effects.
  const [ownerToken] = useState(() => ({}));
  const isOwner = useSyncExternalStore(
    (onChange) => {
      ownerListeners.add(onChange);
      return () => {
        ownerListeners.delete(onChange);
      };
    },
    () => coordinatorOwner === ownerToken,
    () => false,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- claims module-level coordinator ownership; re-tries on every ownership change so a mount whose owner unmounted re-claims the vacant slot
  useEffect(() => {
    const tryClaim = () => {
      if (coordinatorOwner === null) {
        coordinatorOwner = ownerToken;
        notifyOwnerListeners();
      }
    };
    tryClaim();
    ownerListeners.add(tryClaim);
    return () => {
      ownerListeners.delete(tryClaim);
      if (coordinatorOwner === ownerToken) {
        coordinatorOwner = null;
        notifyOwnerListeners();
      }
    };
  }, [ownerToken]);

  const active =
    gateActive && consented && isOwner && !isPopout && !popoutOpen && targetMessageId !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs module-level coordinator state from external stores without render-time writes
  useEffect(() => {
    currentAutoSettings = settings;
    currentTargetStreaming = targetRunStatus === "running";
    lastEnabled = active;
  });

  // One feeder per mounted timeline; the playback boundary is the shared readAloudController.
  const [feeder] = useState(() => {
    let self: ReturnType<typeof createAutoStreamingFeeder> | null = null;
    const playback: AutoPlayback = {
      isIdle: () => {
        const snapshot = readAloudController.getSnapshot();
        return snapshot.status === "idle" && snapshot.id === null;
      },
      canStart: (key) => {
        if (pendingAutoStart) return false;
        const snapshot = readAloudController.getSnapshot();
        // Idle is always safe; the boundary's own error for this identity is restartable because
        // start() releases it first. A manual reading or pause (any other status/id) is never killed.
        return (
          (snapshot.status === "idle" && snapshot.id === null) ||
          (snapshot.status === "error" && snapshot.id === key)
        );
      },
      start: (key, markdown, from) => {
        const current = currentAutoSettings;
        if (current === null) return;
        pendingAutoStart = true;
        void readAloudController
          .start(key, markdown, current, from)
          .catch(() => {
            if (!self) return;
            self.handle({ type: "playback-error" });
            // Publish immediately: a start failure can be the last event of a finished message,
            // and without this the latch banner would wait for a delta that never comes.
            publishFromFeeder(self, lastEnabled);
          })
          .finally(() => {
            pendingAutoStart = false;
          });
      },
      stop: () => readAloudController.stop(),
    };
    self = createAutoStreamingFeeder(playback);
    return self;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the active feeder to the module store so the recovery banner actions can reach it
  useEffect(() => {
    activeFeeder = feeder;
    return () => {
      if (activeFeeder === feeder) activeFeeder = null;
    };
  }, [feeder]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the shared controller external store and forwards transitions via the deferred dispatcher (review code-blocker 2)
  useEffect(() => {
    const dispatcher = createAutoControllerTransitionDispatcher((event) => {
      feeder.handle({ type: event });
      publishFromFeeder(feeder, active);
    });
    return readAloudController.subscribe(() => {
      dispatcher.handle(readAloudController.getSnapshot(), feeder.speakingKey);
    });
  }, [feeder, active]);

  // Stream deltas -> feeder, with a once-per-mount baseline seed so a remount mid-stream never
  // narrates the backlog from offset 0 (review code-blocker 2). Fresh streams whose target appears
  // after mount are never seeded. Run status comes from the item's status record (decision 3).
  const [mountIdentityKey] = useState(() =>
    routeKey !== null && targetMessageId !== null ? `${routeKey}:${targetMessageId}` : null,
  );
  const seededIdentitiesRef = useRef<Set<string>>(new Set());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- feeds live streamed text from the thread atoms (external store) into the feeder and seeds the mount baseline (review code-blocker 2)
  useEffect(() => {
    if (
      threadDetailRef === null ||
      routeKey === null ||
      targetMessageId === null ||
      liveText === null
    ) {
      return;
    }
    if (!active || popoutOpen) return;
    const identity: AutoStreamIdentity = { threadId: routeKey, messageId: targetMessageId };
    const identityKey = `${routeKey}:${targetMessageId}`;
    if (!seededIdentitiesRef.current.has(identityKey)) {
      seededIdentitiesRef.current.add(identityKey);
      if (identityKey === mountIdentityKey) {
        // Present at mount: baseline so a remount never narrates backlog (decision 13).
        feeder.seedBaseline(identity, liveText, { live: targetRunStatus === "running" });
      } else if (targetRunStatus === "completed") {
        // Fresh answer first observed already completed: feed a running delta first so the
        // feeder narrates from 0 instead of mistaking it for a reconnect snapshot (live finding).
        feeder.handle({ type: "delta", identity, text: liveText, runStatus: "running" });
      }
    }
    feeder.handle({ type: "delta", identity, text: liveText, runStatus: targetRunStatus });
    publishFromFeeder(feeder, active);
  }, [
    feeder,
    active,
    threadDetailRef,
    routeKey,
    targetMessageId,
    targetRunStatus,
    liveText,
    popoutOpen,
    mountIdentityKey,
  ]);

  // Manual actions clear pending automatic work BEFORE they use the shared player (decision 10).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the manual-action bus (external) and publishes UI state to the module store
  useEffect(
    () =>
      subscribeManualReadAloudActions((action) => {
        if (action.readAloudId !== undefined) {
          feeder.handle({
            type: "cancel",
            identityKey: action.readAloudId,
            stopPlayback: action.stopPlayback,
          });
        } else {
          feeder.handle({ type: "cancel", stopPlayback: action.stopPlayback });
        }
        publishFromFeeder(feeder, active);
      }),
    [feeder, active],
  );

  // Opening a popout stops auto-owned playback and clears pending work (decision 14).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- responds to the external popout store opening (decision 14)
  useEffect(() => {
    if (!popoutOpen) return;
    feeder.handle({ type: "cancel", stopPlayback: true });
    publishFromFeeder(feeder, active);
  }, [feeder, popoutOpen, active]);

  // Disable (preference off, provider off, consent mismatch, draft) clears pending work (decision 8).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending automatic work when the external preference/consent gate turns off (decision 8)
  useEffect(() => {
    if (!active) feeder.handle({ type: "cancel", stopPlayback: false });
    publishFromFeeder(feeder, active);
  }, [feeder, active]);

  // Thread switch / unmount (popout close) clears pending automatic work and stops auto-owned
  // playback (decisions 8, 14; review code-minor 8). routeKey includes the environment id.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cleanup on thread switch and unmount stops auto-owned playback (decisions 8, 14)
  useEffect(() => {
    if (routeKey === null) return;
    return () => {
      feeder.handle({ type: "cancel", stopPlayback: true });
      publishUi({
        enabled: false,
        latched: false,
        speaking: false,
        speakingId: null,
        speakingStreaming: false,
      });
    };
  }, [feeder, routeKey]);
}
