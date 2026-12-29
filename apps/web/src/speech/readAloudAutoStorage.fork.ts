import {
  READ_ALOUD_AUTO_STORAGE_KEY,
  READ_ALOUD_AUTO_THREADS_STORAGE_KEY,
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

const AutoThreadOverrides = Schema.Record(Schema.String, Schema.Boolean);
type AutoThreadOverrides = typeof AutoThreadOverrides.Type;
const DEFAULT_THREAD_OVERRIDES: AutoThreadOverrides = {};

/** Per-thread override for one scopedThreadKey; null means "follow the global toggle" (D2). */
export function readAutoThreadOverride(threadKey: string): boolean | null {
  return (
    readLocalStorageValue(
      READ_ALOUD_AUTO_THREADS_STORAGE_KEY,
      DEFAULT_THREAD_OVERRIDES,
      AutoThreadOverrides,
    )[threadKey] ?? null
  );
}

export function writeAutoThreadOverride(threadKey: string, enabled: boolean | null): void {
  const next = {
    ...readLocalStorageValue(
      READ_ALOUD_AUTO_THREADS_STORAGE_KEY,
      DEFAULT_THREAD_OVERRIDES,
      AutoThreadOverrides,
    ),
  };
  if (enabled === null) delete next[threadKey];
  else next[threadKey] = enabled;
  writeLocalStorageValue(
    READ_ALOUD_AUTO_THREADS_STORAGE_KEY,
    next,
    DEFAULT_THREAD_OVERRIDES,
    AutoThreadOverrides,
  );
}

export function useAutoThreadOverride(
  threadKey: string | null,
): readonly [boolean | null, (enabled: boolean | null) => void] {
  const [overrides, setOverrides] = useLocalStorage(
    READ_ALOUD_AUTO_THREADS_STORAGE_KEY,
    DEFAULT_THREAD_OVERRIDES,
    AutoThreadOverrides,
  );
  return [
    threadKey === null ? null : (overrides[threadKey] ?? null),
    (enabled) => {
      if (threadKey === null) return;
      const next = { ...overrides };
      if (enabled === null) delete next[threadKey];
      else next[threadKey] = enabled;
      setOverrides(next);
    },
  ];
}
