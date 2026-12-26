import {
  MISTRAL_READ_ALOUD_STORAGE_KEY,
  mistralReadAloudSidecarRawPresent,
} from "@t3tools/client-runtime/read-aloud-mistral";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import * as Effect from "effect/Effect";
import type * as MobileSecureStorage from "./mobile-secure-storage";

interface ReadAloudPreferences {
  readonly readAloud?: ReadAloudSettings;
}

type SecureStorage = MobileSecureStorage.MobileSecureStorage["Service"];

export const hasMistralReadAloudSelection = Effect.fn(
  "MobilePreferencesMistral.hasMistralReadAloudSelection",
)(function* (
  preferences: ReadAloudPreferences,
  legacyProvider: string | undefined,
  secureStorage: SecureStorage,
) {
  if (legacyProvider === "mistral") return true;
  if (preferences.readAloud === undefined || preferences.readAloud.provider === "off") {
    return false;
  }
  const raw = yield* secureStorage
    .getItem(MISTRAL_READ_ALOUD_STORAGE_KEY)
    .pipe(Effect.orElseSucceed(() => "invalid"));
  return mistralReadAloudSidecarRawPresent(raw);
});

export const removeMistralReadAloudSidecar = Effect.fn(
  "MobilePreferencesMistral.removeMistralReadAloudSidecar",
)(function* (patch: ReadAloudPreferences, secureStorage: SecureStorage) {
  if (patch.readAloud === undefined) return;
  yield* secureStorage.removeItem(MISTRAL_READ_ALOUD_STORAGE_KEY).pipe(Effect.ignore);
});
