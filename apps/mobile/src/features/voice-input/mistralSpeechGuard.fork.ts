import {
  MISTRAL_AUDIO_GRANT_STORAGE_KEY,
  mistralAudioSidecarRawPresent,
} from "@t3tools/client-runtime/voice-input/fork";
import { File, Paths } from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import { whenProtectedDataAvailable } from "../../lib/protectedData";
import { readVoiceGrant } from "./voiceGrantStorage";

const markerFile = () => new File(Paths.document, "voice-mistral-audio-grant-id");

/** Any Mistral grant or marker revokes dictation instead of falling back to a legacy provider. */
export async function readVoiceGrantWithMistralGuard() {
  await whenProtectedDataAvailable();
  try {
    const raw = await SecureStore.getItemAsync(MISTRAL_AUDIO_GRANT_STORAGE_KEY, {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
    if (mistralAudioSidecarRawPresent(raw, markerFile().textSync())) return null;
  } catch {
    return null;
  }
  return readVoiceGrant();
}
