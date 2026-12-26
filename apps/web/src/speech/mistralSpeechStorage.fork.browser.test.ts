import {
  AudioChoice,
  MISTRAL_AUDIO_GRANT_STORAGE_KEY,
  VOICE_AUDIO_GRANT_STORAGE_KEY,
} from "@t3tools/client-runtime/voice-input/fork";
import {
  MISTRAL_READ_ALOUD_STORAGE_KEY,
  mistralReadAloudFromLegacy,
} from "@t3tools/client-runtime/read-aloud-mistral";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import { createElement } from "react";
import { describe, expect, it } from "vite-plus/test";
import { render } from "../../test/render";
import { getLocalStorageItem } from "../hooks/useLocalStorage";
import {
  readMistralPendingAudioGrantId,
  readSpeechAudioChoice,
  readSpeechReadAloudSettings,
  writeMistralAudioChoiceSidecar,
  writeMistralReadAloudSidecar,
} from "./mistralSpeechStorage.fork";
import {
  bindAudioGrant,
  chooseAudioDestination,
  pendingCloudAudioChoice,
  useAudioChoice,
} from "./voiceConsent.fork";
import { chooseAudioDestination as chooseLegacyAudioDestination } from "./voiceConsent";

const ENVIRONMENT_ID = EnvironmentId.make("environment-web-mistral");
const mistralDestination = {
  kind: "cloud",
  environmentId: ENVIRONMENT_ID,
  provider: "mistral",
} as const;
const legacyDestination = {
  kind: "cloud",
  environmentId: ENVIRONMENT_ID,
  provider: "xai",
} as const;

const activeGrant = () => {
  const grant = readSpeechAudioChoice();
  if (!grant || grant === "off") throw new Error("Expected an active grant.");
  return grant;
};

const withCleanStorage = async (run: () => Promise<void>) => {
  await using screen = await render(null, { router: false });
  void screen;
  window.localStorage.clear();
  try {
    await run();
  } finally {
    window.localStorage.clear();
  }
};

describe("Mistral web sidecars", () => {
  it("derives read aloud only beside legacy off and fails closed on conflicts or corruption", () =>
    withCleanStorage(async () => {
      const mistral = mistralReadAloudFromLegacy(DEFAULT_READ_ALOUD_SETTINGS, {
        environmentId: ENVIRONMENT_ID,
        model: "model",
        voice: "voice",
      });
      const active = {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider: "xai" as const,
        environmentId: ENVIRONMENT_ID,
      };
      await writeMistralReadAloudSidecar(mistral);
      expect(readSpeechReadAloudSettings(DEFAULT_READ_ALOUD_SETTINGS)).toEqual(mistral);
      expect(readSpeechReadAloudSettings(active)).toEqual(DEFAULT_READ_ALOUD_SETTINGS);
      window.localStorage.setItem(MISTRAL_READ_ALOUD_STORAGE_KEY, "{");
      expect(readSpeechReadAloudSettings(active)).toEqual(DEFAULT_READ_ALOUD_SETTINGS);
    }));

  it("moves between Mistral and legacy grants without writing Mistral into the legacy key", () =>
    withCleanStorage(async () => {
      chooseLegacyAudioDestination(legacyDestination);
      await chooseAudioDestination(mistralDestination);
      const mistral = activeGrant();
      expect(mistral.destination).toMatchObject({ kind: "cloud", provider: "mistral" });
      expect(getLocalStorageItem(VOICE_AUDIO_GRANT_STORAGE_KEY, AudioChoice)).toBe("off");
      expect(bindAudioGrant(mistral.id)()).toBe(true);

      await chooseAudioDestination({ kind: "environment", environmentId: ENVIRONMENT_ID });
      expect(activeGrant().destination.kind).toBe("environment");
      expect(window.localStorage.getItem(MISTRAL_AUDIO_GRANT_STORAGE_KEY)).toBeNull();
      expect(bindAudioGrant(mistral.id)()).toBe(false);
    }));

  it("keeps the previous grant while Mistral is pending and binds consent only after commit", () =>
    withCleanStorage(async () => {
      chooseLegacyAudioDestination(legacyDestination);
      const previous = activeGrant();
      const commit = await pendingCloudAudioChoice(mistralDestination);
      expect(readSpeechAudioChoice()).toEqual(previous);
      const pendingId = readMistralPendingAudioGrantId();
      expect(pendingId).not.toBeNull();
      expect(bindAudioGrant(pendingId!)()).toBe(false);

      await commit();
      const active = activeGrant();
      expect(active.id).toBe(pendingId);
      expect(active.destination).toMatchObject({ kind: "cloud", provider: "mistral" });
      expect(getLocalStorageItem(VOICE_AUDIO_GRANT_STORAGE_KEY, AudioChoice)).toBe("off");
      expect(bindAudioGrant(pendingId!)()).toBe(true);
    }));

  it("preserves the legacy pending-consent flow", () =>
    withCleanStorage(async () => {
      chooseLegacyAudioDestination({ kind: "environment", environmentId: ENVIRONMENT_ID });
      const previous = activeGrant();
      const commit = await pendingCloudAudioChoice(legacyDestination);
      expect(readSpeechAudioChoice()).toEqual(previous);
      await commit();
      expect(activeGrant().destination).toMatchObject({ kind: "cloud", provider: "xai" });
    }));

  it("refreshes the hook when a pending grant marker is committed", async () => {
    function Probe() {
      return createElement("output", null, JSON.stringify(useAudioChoice()));
    }
    await using screen = await render(createElement(Probe), { router: false });
    try {
      window.localStorage.clear();
      chooseLegacyAudioDestination({ kind: "environment", environmentId: ENVIRONMENT_ID });
      const commit = await pendingCloudAudioChoice(legacyDestination);
      await screen.rerender(createElement(Probe));
      expect(screen.container.textContent).toContain("environment");
      await commit();
      await screen.rerender(createElement(Probe));
      expect(screen.container.textContent).toContain("xai");
    } finally {
      window.localStorage.clear();
    }
  });

  it("fails closed when a direct Mistral sidecar conflicts with an old active grant", () =>
    withCleanStorage(async () => {
      chooseLegacyAudioDestination(legacyDestination);
      await writeMistralAudioChoiceSidecar({
        id: "conflicting-mistral",
        destination: mistralDestination,
      });
      expect(readSpeechAudioChoice()).toBe("off");
      await chooseAudioDestination(null);
      expect(readSpeechAudioChoice()).toBe("off");
    }));

  it("refreshes the hook when a legacy destination changes", async () => {
    function Probe() {
      return createElement("output", null, JSON.stringify(useAudioChoice()));
    }
    await using screen = await render(createElement(Probe), { router: false });
    try {
      window.localStorage.clear();
      chooseLegacyAudioDestination(legacyDestination);
      expect(window.localStorage.getItem(VOICE_AUDIO_GRANT_STORAGE_KEY)).not.toBeNull();
      expect(readSpeechAudioChoice()).toMatchObject({
        destination: { kind: "cloud", provider: "xai" },
      });
      await screen.rerender(createElement(Probe));
      expect(screen.container.textContent).toContain("xai");
      chooseLegacyAudioDestination(null);
      await screen.rerender(createElement(Probe));
      expect(screen.container.textContent).toContain("off");
    } finally {
      window.localStorage.clear();
    }
  });
});
