import {
  READ_ALOUD_AUTO_STORAGE_KEY,
  autoConsentKey,
  type AutoConsentKey,
} from "@t3tools/client-runtime/read-aloud-auto";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";

import {
  readLocalStorageValue,
  subscribeLocalStorageKey,
  useLocalStorage,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";

const AutoPreference = Schema.Struct({ enabled: Schema.Boolean });
type AutoPreference = typeof AutoPreference.Type;

const DEFAULT_PREFERENCE: AutoPreference = { enabled: false };

const CONSENT_STORAGE_KEY = `${READ_ALOUD_AUTO_STORAGE_KEY}:consent`;
const ConsentValue = Schema.NullOr(Schema.String);

/** Device-local storage for the automatic read-aloud preference and hosted-consent key.
 * Mirrors mistralSpeechStorage.fork.ts: all localStorage access stays in apps/web so
 * client-runtime remains platform-agnostic (2026-12-27 review M5). */

export function writeAutoPreference(enabled: boolean): void {
  writeLocalStorageValue(
    READ_ALOUD_AUTO_STORAGE_KEY,
    { enabled },
    DEFAULT_PREFERENCE,
    AutoPreference,
  );
}

export function useAutoPreference(): readonly [boolean, (enabled: boolean) => void] {
  const [preference, setPreference] = useLocalStorage(
    READ_ALOUD_AUTO_STORAGE_KEY,
    DEFAULT_PREFERENCE,
    AutoPreference,
  );
  return [preference.enabled, (enabled) => setPreference({ enabled })];
}

function readAutoConsent(): string | null {
  return readLocalStorageValue(CONSENT_STORAGE_KEY, null, ConsentValue);
}

export function writeAutoConsent(key: AutoConsentKey | null): void {
  writeLocalStorageValue(
    CONSENT_STORAGE_KEY,
    key === null ? null : autoConsentKey(key),
    null,
    ConsentValue,
  );
}

export function useAutoConsent(): string | null {
  return useSyncExternalStore(
    (onChange) => {
      const unsubscribePreference = subscribeLocalStorageKey(READ_ALOUD_AUTO_STORAGE_KEY, onChange);
      const unsubscribeConsent = subscribeLocalStorageKey(CONSENT_STORAGE_KEY, onChange);
      return () => {
        unsubscribePreference();
        unsubscribeConsent();
      };
    },
    () => readAutoConsent(),
    () => null,
  );
}
