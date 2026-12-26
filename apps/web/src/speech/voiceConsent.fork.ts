import {
  deriveSpeechAudioChoice,
  SpeechAudioGrant,
  type MistralAudioDestination,
  type SpeechAudioDestination,
  type SpeechSavedAudioChoice,
} from "@t3tools/client-runtime/voice-input/fork";
import type { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { randomUUID } from "../lib/utils";
import {
  readMistralPendingAudioGrantId,
  readSpeechAudioChoice,
  removeMistralAudioSidecar,
  useMistralSpeechSnapshot,
  writeMistralAudioChoiceSidecar,
  writeMistralAudioMarker,
} from "./mistralSpeechStorage.fork.ts";
import {
  chooseAudioDestination as chooseLegacyAudioDestination,
  pendingCloudAudioChoice as pendingLegacyCloudAudioChoice,
  useAudioChoice as useLegacyAudioChoice,
} from "./voiceConsent";

export {
  chooseTranscriptCleanup,
  readCleanupGrant,
  readRawAudioChoice,
  useCleanupGrant,
  useRawAudioChoice,
} from "./voiceConsent";
export type { SpeechAudioDestination as AudioDestination } from "@t3tools/client-runtime/voice-input/fork";

const sameGrant = Schema.toEquivalence(Schema.NullOr(SpeechAudioGrant));
const isMistralDestination = (
  destination: SpeechAudioDestination,
): destination is MistralAudioDestination =>
  destination.kind === "cloud" && destination.provider === "mistral";

export function useAudioChoice(): SpeechSavedAudioChoice {
  const legacyChoice = useLegacyAudioChoice();
  const snapshot = useMistralSpeechSnapshot();
  const legacyAudio =
    snapshot.legacyAudio.status === "invalid"
      ? snapshot.legacyAudio
      : { status: "valid" as const, choice: legacyChoice };
  return deriveSpeechAudioChoice(legacyAudio, snapshot.mistralAudio);
}

export function chooseAudioDestination(destination: SpeechAudioDestination | null): Promise<void> {
  if (destination && isMistralDestination(destination)) {
    return (async () => {
      await removeMistralAudioSidecar();
      chooseLegacyAudioDestination(null);
      await writeMistralAudioChoiceSidecar({ id: randomUUID(), destination });
    })();
  }
  // Legacy consent stays synchronous. Until the sidecar removal finishes, the derived state is off.
  chooseLegacyAudioDestination(destination);
  return removeMistralAudioSidecar();
}

export async function pendingCloudAudioChoice(
  destination: Extract<SpeechAudioDestination, { kind: "cloud" }>,
): Promise<() => Promise<void>> {
  if (!isMistralDestination(destination)) {
    await removeMistralAudioSidecar();
    const commit = pendingLegacyCloudAudioChoice(
      destination as Extract<VoiceTranscriptionDestination, { kind: "cloud" }>,
    );
    return async () => commit();
  }
  const previous = readSpeechAudioChoice();
  const previousPendingId = readMistralPendingAudioGrantId();
  const pending = { id: randomUUID(), destination };
  await writeMistralAudioChoiceSidecar({ pending, previous });
  if (previousPendingId && previousPendingId !== pending.id) {
    await writeMistralAudioMarker(previousPendingId, null);
  }
  return async () => {
    if (readMistralPendingAudioGrantId() !== pending.id) return;
    chooseLegacyAudioDestination(null);
    await writeMistralAudioMarker(pending.id, true);
  };
}

export function bindAudioGrant(id: string): () => boolean {
  const current = readSpeechAudioChoice();
  if (!current || current === "off" || current.id !== id) return () => false;
  const bound = current;
  return () => {
    const latest = readSpeechAudioChoice();
    return Boolean(latest && latest !== "off" && sameGrant(latest, bound));
  };
}
