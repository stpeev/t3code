import {
  activeAudioChoice,
  AudioChoice,
  MISTRAL_AUDIO_GRANT_STORAGE_KEY,
  MistralAudioChoice,
  activeMistralAudioChoice,
  deriveSpeechAudioChoice,
  mistralVoiceAudioGrantSavedKey,
  pendingAudioGrant,
  pendingMistralAudioGrant,
  VOICE_AUDIO_GRANT_STORAGE_KEY,
  voiceAudioGrantSavedKey,
  type LegacyAudioChoiceRead,
  type MistralAudioChoiceRead,
  type SpeechSavedAudioChoice,
} from "@t3tools/client-runtime/voice-input/fork";
import {
  MISTRAL_READ_ALOUD_STORAGE_KEY,
  MistralReadAloudDocument,
  deriveSpeechReadAloudSettings,
  type MistralReadAloudSettings,
  type MistralReadAloudSidecar,
  type SpeechReadAloudSettings,
} from "@t3tools/client-runtime/read-aloud-mistral";
import {
  EMPTY_MISTRAL_SPEECH_CLIENT_DOCUMENT,
  MistralSpeechClientDocument,
  type MistralSpeechClientDocument as MistralSpeechClientDocumentType,
} from "@t3tools/client-runtime/mistral-speech-client";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";
import { subscribeLocalStorageKey, writeLocalStorageValue } from "../hooks/useLocalStorage";

type DesktopBridge = {
  readonly getMistralSpeechSidecar?: () => Promise<MistralSpeechClientDocumentType | null>;
  readonly setMistralSpeechSidecar?: (document: MistralSpeechClientDocumentType) => Promise<void>;
  readonly onMistralSpeechSidecarChange?: (listener: () => void) => () => void;
};

type Snapshot = {
  readonly legacyAudio: LegacyAudioChoiceRead;
  readonly mistralAudio: MistralAudioChoiceRead;
  readonly readAloud: MistralReadAloudSidecar;
};

const decodeLegacyChoice = Schema.decodeSync(Schema.fromJsonString(AudioChoice));
const decodeMistralChoice = Schema.decodeSync(Schema.fromJsonString(MistralAudioChoice));
const decodeReadAloud = Schema.decodeSync(Schema.fromJsonString(MistralReadAloudDocument));
const decodeDesktopDocument = Schema.decodeUnknownSync(MistralSpeechClientDocument);

const desktopBridge = (): DesktopBridge | undefined =>
  typeof window === "undefined"
    ? undefined
    : (window.desktopBridge as unknown as DesktopBridge | undefined);
const isDesktop = () => desktopBridge() !== undefined;
const hasDesktopMethods = () => {
  const bridge = desktopBridge();
  return (
    bridge?.getMistralSpeechSidecar !== undefined &&
    bridge.setMistralSpeechSidecar !== undefined &&
    bridge.onMistralSpeechSidecarChange !== undefined
  );
};

const readMarker = (key: string | undefined): string | null | undefined => {
  if (!key) return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return undefined;
  }
};

function readLegacyAudio(): LegacyAudioChoiceRead {
  try {
    const raw = window.localStorage.getItem(VOICE_AUDIO_GRANT_STORAGE_KEY);
    if (raw === null) return { status: "valid", choice: null };
    const choice = decodeLegacyChoice(raw);
    const marker = readMarker(
      pendingAudioGrant(choice)
        ? voiceAudioGrantSavedKey(pendingAudioGrant(choice)!.id)
        : undefined,
    );
    return { status: "valid", choice: activeAudioChoice(choice, marker) };
  } catch {
    return { status: "invalid" };
  }
}

function readLocalMistralAudio(): MistralAudioChoiceRead {
  try {
    const raw = window.localStorage.getItem(MISTRAL_AUDIO_GRANT_STORAGE_KEY);
    if (raw === null) return { status: "absent" };
    const choice = decodeMistralChoice(raw);
    const pending = pendingMistralAudioGrant(choice);
    const marker = readMarker(pending ? mistralVoiceAudioGrantSavedKey(pending.id) : undefined);
    return { status: "valid", choice: activeMistralAudioChoice(choice, marker) };
  } catch {
    return { status: "invalid" };
  }
}

function readLocalReadAloud(): MistralReadAloudSidecar {
  try {
    const raw = window.localStorage.getItem(MISTRAL_READ_ALOUD_STORAGE_KEY);
    if (raw === null) return { status: "absent" };
    return { status: "valid", settings: decodeReadAloud(raw).settings };
  } catch {
    return { status: "invalid" };
  }
}

type DesktopState = {
  readonly status: "loading" | "ready" | "invalid" | "unsupported";
  readonly document: MistralSpeechClientDocumentType;
};
let desktopState: DesktopState | undefined;
let desktopLoad: Promise<void> | undefined;
let version = 0;
const listeners = new Set<() => void>();
const notify = () => {
  version += 1;
  for (const listener of listeners) listener();
};

const loadDesktop = async () => {
  const bridge = desktopBridge();
  if (!bridge?.getMistralSpeechSidecar) return;
  try {
    const document = await bridge.getMistralSpeechSidecar();
    desktopState = {
      status: "ready",
      document: document ? decodeDesktopDocument(document) : EMPTY_MISTRAL_SPEECH_CLIENT_DOCUMENT,
    };
  } catch {
    desktopState = { status: "invalid", document: EMPTY_MISTRAL_SPEECH_CLIENT_DOCUMENT };
  }
  notify();
};

const getDesktopState = (): DesktopState => {
  if (desktopState) return desktopState;
  desktopState = {
    status: hasDesktopMethods() ? "loading" : "unsupported",
    document: EMPTY_MISTRAL_SPEECH_CLIENT_DOCUMENT,
  };
  if (desktopState.status === "loading") {
    desktopLoad = loadDesktop().finally(() => {
      desktopLoad = undefined;
    });
  }
  return desktopState;
};

const ensureDesktopLoaded = async () => {
  if (!isDesktop()) return;
  getDesktopState();
  await desktopLoad;
};

export function isMistralSpeechSidecarSupported(): boolean {
  if (typeof window === "undefined") return false;
  return isDesktop() ? hasDesktopMethods() && getDesktopState().status === "ready" : true;
}

function readMistralSpeechSnapshot(_version?: number): Snapshot {
  const legacyAudio: LegacyAudioChoiceRead =
    typeof window === "undefined" ? { status: "valid", choice: null } : readLegacyAudio();
  if (typeof window === "undefined") {
    return { legacyAudio, mistralAudio: { status: "absent" }, readAloud: { status: "absent" } };
  }
  if (!isDesktop()) {
    return {
      legacyAudio,
      mistralAudio: readLocalMistralAudio(),
      readAloud: readLocalReadAloud(),
    };
  }
  const state = getDesktopState();
  if (state.status !== "ready") {
    const sidecar: { status: "invalid" } | { status: "absent" } =
      state.status === "invalid" ? { status: "invalid" } : { status: "absent" };
    return { legacyAudio, mistralAudio: sidecar, readAloud: sidecar };
  }
  const document = state.document;
  const pending = document.audioChoice ? pendingMistralAudioGrant(document.audioChoice) : null;
  const marker = pending ? document.audioGrantMarkers?.[pending.id] : undefined;
  return {
    legacyAudio,
    mistralAudio: document.audioChoice
      ? {
          status: "valid",
          choice: activeMistralAudioChoice(
            document.audioChoice,
            marker === undefined ? null : marker ? "true" : "false",
          ),
        }
      : { status: "absent" },
    readAloud: document.readAloud
      ? { status: "valid", settings: document.readAloud }
      : { status: "absent" },
  };
}

export const readSpeechAudioChoice = (): SpeechSavedAudioChoice => {
  const snapshot = readMistralSpeechSnapshot();
  return deriveSpeechAudioChoice(snapshot.legacyAudio, snapshot.mistralAudio);
};

export const readSpeechReadAloudSettings = (legacy: ReadAloudSettings): SpeechReadAloudSettings =>
  deriveSpeechReadAloudSettings(legacy, readMistralSpeechSnapshot().readAloud);

export function readMistralPendingAudioGrantId(): string | null {
  if (isDesktop()) {
    const state = getDesktopState();
    if (state.status !== "ready" || !state.document.audioChoice) return null;
    return pendingMistralAudioGrant(state.document.audioChoice)?.id ?? null;
  }
  try {
    const raw = window.localStorage.getItem(MISTRAL_AUDIO_GRANT_STORAGE_KEY);
    return raw ? (pendingMistralAudioGrant(decodeMistralChoice(raw))?.id ?? null) : null;
  } catch {
    return null;
  }
}

const markerKeys = () => {
  if (typeof window === "undefined" || isDesktop()) return [];
  const keys: string[] = [];
  try {
    const legacyRaw = window.localStorage.getItem(VOICE_AUDIO_GRANT_STORAGE_KEY);
    const legacy = legacyRaw ? decodeLegacyChoice(legacyRaw) : null;
    const legacyPending = pendingAudioGrant(legacy);
    if (legacyPending) keys.push(voiceAudioGrantSavedKey(legacyPending.id));
    const mistralRaw = window.localStorage.getItem(MISTRAL_AUDIO_GRANT_STORAGE_KEY);
    const mistral = mistralRaw ? decodeMistralChoice(mistralRaw) : null;
    const mistralPending = pendingMistralAudioGrant(mistral);
    if (mistralPending) keys.push(mistralVoiceAudioGrantSavedKey(mistralPending.id));
  } catch {}
  return keys;
};

const subscribeMistralSpeechSnapshot = (onChange: () => void) => {
  listeners.add(onChange);
  if (isDesktop()) {
    const bridge = desktopBridge();
    getDesktopState();
    const unsubscribe =
      bridge?.onMistralSpeechSidecarChange?.(() => {
        void loadDesktop();
      }) ?? (() => {});
    return () => {
      listeners.delete(onChange);
      unsubscribe();
    };
  }
  let markerUnsubscribers: Array<() => void> = [];
  const refreshMarkers = () => {
    for (const unsubscribe of markerUnsubscribers) unsubscribe();
    markerUnsubscribers = markerKeys().map((key) => subscribeLocalStorageKey(key, notify));
  };
  refreshMarkers();
  const unsubscribers = [
    VOICE_AUDIO_GRANT_STORAGE_KEY,
    MISTRAL_AUDIO_GRANT_STORAGE_KEY,
    MISTRAL_READ_ALOUD_STORAGE_KEY,
  ].map((key) =>
    subscribeLocalStorageKey(key, () => {
      refreshMarkers();
      notify();
    }),
  );
  return () => {
    listeners.delete(onChange);
    for (const unsubscribe of [...unsubscribers, ...markerUnsubscribers]) unsubscribe();
  };
};

const getMistralSpeechSnapshotVersion = () => version;

export function useMistralSpeechSnapshot(): Snapshot {
  const current = useSyncExternalStore(
    subscribeMistralSpeechSnapshot,
    getMistralSpeechSnapshotVersion,
    () => 0,
  );
  return readMistralSpeechSnapshot(current);
}

const updateDesktopDocument = async (
  update: (document: MistralSpeechClientDocumentType) => MistralSpeechClientDocumentType,
) => {
  const bridge = desktopBridge();
  if (!bridge?.setMistralSpeechSidecar) throw new Error("Mistral speech settings are unavailable.");
  await ensureDesktopLoaded();
  const next = update(getDesktopState().document);
  await bridge.setMistralSpeechSidecar(next);
  desktopState = { status: "ready", document: next };
  notify();
};

export async function writeMistralReadAloudSidecar(
  settings: MistralReadAloudSettings | null,
): Promise<void> {
  if (isDesktop()) {
    await updateDesktopDocument((document) => {
      const next = { ...document };
      if (settings) next.readAloud = settings;
      else delete next.readAloud;
      return next;
    });
    return;
  }
  writeLocalStorageValue(
    MISTRAL_READ_ALOUD_STORAGE_KEY,
    settings ? { version: 1, settings } : null,
    null,
    Schema.NullOr(MistralReadAloudDocument),
  );
  notify();
}

export async function writeMistralAudioChoiceSidecar(
  choice: MistralAudioChoice | null,
): Promise<void> {
  if (isDesktop()) {
    await updateDesktopDocument((document) => {
      const next = { ...document };
      if (choice) next.audioChoice = choice;
      else delete next.audioChoice;
      return next;
    });
    return;
  }
  writeLocalStorageValue(MISTRAL_AUDIO_GRANT_STORAGE_KEY, choice, null, MistralAudioChoice);
  notify();
}

export async function writeMistralAudioMarker(id: string, value: boolean | null): Promise<void> {
  if (isDesktop()) {
    await updateDesktopDocument((document) => {
      const markers = { ...document.audioGrantMarkers };
      if (value === null) delete markers[id];
      else markers[id] = value;
      return { ...document, audioGrantMarkers: markers };
    });
    return;
  }
  const key = mistralVoiceAudioGrantSavedKey(id);
  writeLocalStorageValue(key, value, null, Schema.NullOr(Schema.Boolean));
  notify();
}

export async function removeMistralAudioSidecar(): Promise<void> {
  if (isDesktop()) {
    await updateDesktopDocument((document) => {
      const { audioChoice: _audioChoice, audioGrantMarkers: _markers, ...rest } = document;
      return { ...rest, audioGrantMarkers: {} };
    });
    return;
  }
  const raw = window.localStorage.getItem(MISTRAL_AUDIO_GRANT_STORAGE_KEY);
  const pending = pendingMistralAudioGrant(raw ? decodeMistralChoice(raw) : null);
  writeLocalStorageValue(MISTRAL_AUDIO_GRANT_STORAGE_KEY, null, null, MistralAudioChoice);
  if (pending) await writeMistralAudioMarker(pending.id, null);
  notify();
}
