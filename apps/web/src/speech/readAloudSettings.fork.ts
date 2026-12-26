import { isCloudSpeechProviderSupported } from "@t3tools/client-runtime/voice-input/fork";
import {
  deriveSpeechReadAloudSettings,
  legacyReadAloudOff,
  type SpeechReadAloudSettings,
} from "@t3tools/client-runtime/read-aloud-mistral";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import * as Option from "effect/Option";
import { getClientSettings, updateClientSettings, useClientSettings } from "../hooks/useSettings";
import { usePreparedConnection } from "../state/session";
import {
  isMistralSpeechSidecarSupported,
  useMistralSpeechSnapshot,
  writeMistralReadAloudSidecar,
} from "./mistralSpeechStorage.fork";

export function useSpeechReadAloudSettings(): SpeechReadAloudSettings {
  const legacy = useClientSettings((value) => value.readAloud);
  const snapshot = useMistralSpeechSnapshot();
  const derived = deriveSpeechReadAloudSettings(legacy, snapshot.readAloud);
  const prepared = Option.getOrNull(usePreparedConnection(derived.environmentId));
  if (
    derived.provider === "mistral" &&
    (!isMistralSpeechSidecarSupported() ||
      !isCloudSpeechProviderSupported("mistral", "web", prepared?.descriptor?.capabilities))
  ) {
    return DEFAULT_READ_ALOUD_SETTINGS;
  }
  return derived;
}

export async function updateSpeechReadAloudSettings(next: SpeechReadAloudSettings): Promise<void> {
  const legacy = getClientSettings().readAloud;
  if (next.provider === "mistral") {
    await updateClientSettings({ readAloud: legacyReadAloudOff(legacy) });
    await writeMistralReadAloudSidecar(next);
    return;
  }
  await updateClientSettings({ readAloud: next });
  await writeMistralReadAloudSidecar(null);
}
