import {
  MISTRAL_AUDIO_GRANT_STORAGE_KEY,
  mistralAudioSidecarRawPresent,
} from "@t3tools/client-runtime/voice-input/fork";
import { t3Platform } from "../../platform/native.ts";
import { readVoiceGrant } from "./voiceGrantStorage.ts";

const MARKER_FILE = "voice-mistral-audio-grant-id";

/** Any Mistral grant or marker revokes dictation instead of falling back to a legacy provider. */
export async function readVoiceGrantWithMistralGuard() {
  try {
    const raw = t3Platform().getSecureItem(MISTRAL_AUDIO_GRANT_STORAGE_KEY);
    if (mistralAudioSidecarRawPresent(raw, await t3Platform().readCacheFile(MARKER_FILE))) {
      return null;
    }
  } catch {
    return null;
  }
  return readVoiceGrant();
}
