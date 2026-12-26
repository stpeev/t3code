import type { DesktopBridge } from "./ipc.ts";
import type { EnvironmentId } from "./baseSchemas.ts";
import type { ReadAloudSettings } from "./readAloud.ts";
import type { VoiceTranscriptionDestination } from "./settings.ts";

/**
 * Fork-added members of the desktop bridge. `vite-env.d.ts` types `window.desktopBridge`
 * as `DesktopBridge & DesktopBridgeFork` so the upstream interface stays untouched.
 */

/**
 * Type-only mirror of the `@t3tools/client-runtime/mistral-speech-client` sidecar document.
 * Contracts cannot import client-runtime (client-runtime depends on contracts), so the bridge
 * repeats the versioned wire shape here; the desktop main process validates against the real
 * schema. Keep this in sync with the client-runtime document type.
 */
export type MistralSpeechSidecarReadAloud = Omit<ReadAloudSettings, "provider"> & {
  readonly provider: "mistral";
};

export type MistralSpeechSidecarAudioDestination =
  | VoiceTranscriptionDestination
  | { readonly kind: "device" };

export interface MistralSpeechSidecarAudioGrant {
  readonly id: string;
  readonly destination: MistralSpeechSidecarAudioDestination;
}

export type MistralSpeechSidecarSavedAudioChoice = MistralSpeechSidecarAudioGrant | null | "off";

export interface MistralSpeechSidecarMistralAudioGrant {
  readonly id: string;
  readonly destination: {
    readonly kind: "cloud";
    readonly environmentId: EnvironmentId;
    readonly provider: "mistral";
  };
}

export type MistralSpeechSidecarSpeechSavedAudioChoice =
  | MistralSpeechSidecarSavedAudioChoice
  | MistralSpeechSidecarMistralAudioGrant;

export type MistralSpeechSidecarAudioChoice =
  | MistralSpeechSidecarMistralAudioGrant
  | null
  | "off"
  | {
      readonly pending: MistralSpeechSidecarMistralAudioGrant;
      readonly previous: MistralSpeechSidecarSpeechSavedAudioChoice;
    };

export interface MistralSpeechSidecarDocument {
  readonly version: 1;
  readonly readAloud?: MistralSpeechSidecarReadAloud;
  readonly audioChoice?: MistralSpeechSidecarAudioChoice;
  readonly audioGrantMarkers?: Record<string, boolean>;
}

export interface DesktopBridgeFork {
  focusRightPanelPopout: () => Promise<void>;
  getMistralSpeechSidecar: () => Promise<MistralSpeechSidecarDocument | null>;
  setMistralSpeechSidecar: (document: MistralSpeechSidecarDocument) => Promise<void>;
  onMistralSpeechSidecarChange: (listener: () => void) => () => void;
}

export type DesktopBridgeWithFork = DesktopBridge & DesktopBridgeFork;
