import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  READ_ALOUD_AUTO_STORAGE_KEY,
  autoConsentMatches,
  requiresHostedConsent,
  resolveAutoEnabled,
} from "@t3tools/client-runtime/read-aloud-auto";
import type { SpeechReadAloudSettings } from "@t3tools/client-runtime/read-aloud-mistral";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import * as Schema from "effect/Schema";
import { msg, type M } from "gt-react";

import { readLocalStorageValue } from "../hooks/useLocalStorage";
import {
  readAutoThreadOverride,
  writeAutoConsent,
  writeAutoThreadOverride,
} from "../speech/readAloudAutoStorage.fork";
import { readSpeechReadAloudSettings } from "../speech/mistralSpeechStorage.fork";
import type { ThreadActionMenuId } from "./threadActionMenu.logic";

// main-fork trimmed the imperative readers from the storage module (knip cleanup), so the
// menu reads the two values it needs directly instead of restoring those exports.
const AUTO_CONSENT_MODE = "auto" as const;
const CONSENT_STORAGE_KEY = `${READ_ALOUD_AUTO_STORAGE_KEY}:consent`;
const AutoPreference = Schema.Struct({ enabled: Schema.Boolean });
const ConsentValue = Schema.NullOr(Schema.String);

function readGlobalAutoPreference(): boolean {
  return readLocalStorageValue(READ_ALOUD_AUTO_STORAGE_KEY, { enabled: false }, AutoPreference)
    .enabled;
}

function readStoredConsent(): string | null {
  return readLocalStorageValue(CONSENT_STORAGE_KEY, null, ConsentValue);
}

export interface ThreadReadAloudAutoMenuState {
  readonly supported: boolean;
  readonly globalEnabled: boolean;
  readonly override: boolean | null;
  readonly effectiveEnabled: boolean;
  readonly provider: SpeechReadAloudSettings["provider"];
  readonly environmentId: string | null;
  readonly consented: boolean;
}

/** Menu state for the open thread (addendum D6). Imperative: menus build state when opened. */
export function readThreadReadAloudAutoMenuState(
  threadRef: ScopedThreadRef | null,
  legacy: ReadAloudSettings | undefined,
): ThreadReadAloudAutoMenuState {
  const globalEnabled = readGlobalAutoPreference();
  const routeKey = threadRef === null ? null : scopedThreadKey(threadRef);
  const override = routeKey === null ? null : readAutoThreadOverride(routeKey);
  // Undefined legacy happens in partial client-settings mocks; treat it as "no provider".
  const settings = legacy === undefined ? undefined : readSpeechReadAloudSettings(legacy);
  const provider = settings?.provider ?? "off";
  const environmentId = settings?.environmentId ?? null;
  return {
    supported: settings !== undefined && provider !== "off",
    globalEnabled,
    override,
    effectiveEnabled: resolveAutoEnabled(globalEnabled, override),
    provider,
    environmentId,
    consented:
      !requiresHostedConsent(provider) ||
      autoConsentMatches(readStoredConsent(), {
        provider,
        environmentId,
        mode: AUTO_CONSENT_MODE,
      }),
  };
}

// Lives here, not in threadActionMenu.logic.ts, so the upstream file only calls it.
export function readAloudAutoMenuItems(
  state: ThreadReadAloudAutoMenuState | undefined,
  m: M,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  if (state === undefined) return [];
  const disabled = !state.supported;
  const consentMissing =
    state.supported && requiresHostedConsent(state.provider) && !state.consented;
  return [
    {
      id: "read-aloud-auto",
      label: m(msg("Automatic read-aloud")),
      disabled,
      detail: !state.supported
        ? m(msg("Choose a read-aloud provider in Settings first"))
        : consentMissing
          ? m(msg("Hosted consent required"))
          : state.override === null
            ? state.globalEnabled
              ? m(msg("Following the global setting (on)"))
              : m(msg("Following the global setting (off)"))
            : state.override
              ? m(msg("On for this thread"))
              : m(msg("Off for this thread")),
      separatorBefore: true,
      children: [
        {
          id: "read-aloud-auto:global",
          label: m(msg("Use global setting")),
          detail: state.globalEnabled ? m(msg("Currently on")) : m(msg("Currently off")),
          checked: state.override === null,
          disabled,
        },
        {
          id: "read-aloud-auto:on",
          label: m(msg("On for this thread")),
          checked: state.override === true,
          disabled,
        },
        {
          id: "read-aloud-auto:off",
          label: m(msg("Off for this thread")),
          checked: state.override === false,
          disabled,
        },
      ],
    },
  ];
}

export async function runReadAloudAutoMenuAction(
  action: ThreadActionMenuId,
  threadRef: ScopedThreadRef | null,
  state: ThreadReadAloudAutoMenuState | undefined,
  confirm: (message: string) => Promise<boolean>,
  m: M,
): Promise<void> {
  if (threadRef === null) return;
  const threadKey = scopedThreadKey(threadRef);
  if (action === "read-aloud-auto:on") {
    if (state && requiresHostedConsent(state.provider) && !state.consented) {
      // Same copy as the Settings consent dialog (ReadAloudAutoConsentDialog.fork.tsx), so the
      // extraction keys match and no new catalog entries are needed.
      const providerName = state.provider;
      const formattedCount = new Intl.NumberFormat().format(1000);
      const granted = await confirm(
        `${m(msg`Read replies aloud automatically with ${{ name: providerName }}?`)}\n\n${m(
          msg`Automatic read-aloud sends unfinished reply text to ${{ name: providerName }} while answers stream. Each restart makes additional requests (one catalog fetch plus roughly one synthesis request per ${{ count: formattedCount }} spoken characters) that may incur costs.`,
        )}`,
      );
      if (!granted) return;
      writeAutoConsent({
        provider: state.provider,
        environmentId: state.environmentId,
        mode: AUTO_CONSENT_MODE,
      });
    }
    writeAutoThreadOverride(threadKey, true);
    return;
  }
  if (action === "read-aloud-auto:off") {
    writeAutoThreadOverride(threadKey, false);
    return;
  }
  if (action === "read-aloud-auto:global") {
    writeAutoThreadOverride(threadKey, null);
  }
}
