import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import {
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  type CloudSpeechKeys,
  type CloudSpeechProvider,
} from "@t3tools/contracts/speech";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { BearerConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import { createEnvironmentReadAloud } from "../readAloud.ts";
import {
  mistralReadAloudFromLegacy,
  mistralReadAloudSidecarRawPresent,
} from "../readAloudMistral.fork.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { AudioGrant } from "./destination.ts";
import {
  requireCloudSpeechKey,
  setCloudSpeechKey,
  startSpeechSynthesis,
  transcribeCloudPcm,
} from "./environment.ts";
import { getSpeechSynthesisModels } from "./environment.ts";
import {
  activeMistralAudioChoice,
  cloudSpeechProvidersForSurface,
  deriveSpeechAudioChoice,
  isCloudSpeechProviderSupported,
  isMistralSpeechProvider,
  mistralAudioSidecarRawPresent,
  readCloudSpeechKeyPresence,
  readLegacyCloudSpeechCredential,
  type MistralAudioGrant,
} from "./index.fork.ts";
import { deriveSpeechReadAloudSettings } from "../readAloudMistral.fork.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-mistral");
const prepared = (providers?: ReadonlyArray<CloudSpeechProvider>): PreparedConnection => ({
  environmentId: ENVIRONMENT_ID,
  label: "Remote environment",
  httpBaseUrl: "https://remote.example.test",
  socketUrl: "wss://remote.example.test/ws",
  httpAuthorization: { _tag: "Bearer", token: "token" },
  target: new BearerConnectionTarget({
    environmentId: ENVIRONMENT_ID,
    label: "Remote environment",
    connectionId: "connection-mistral",
  }),
  descriptor: {
    environmentId: ENVIRONMENT_ID,
    label: "Remote environment",
    platform: { os: "unknown", arch: "other" },
    serverVersion: "1.0.0",
    capabilities: {
      repositoryIdentity: true,
      ...(providers ? { extensions: { cloudSpeechProviders: [...providers] } } : {}),
    },
  },
});

const legacyGrant: AudioGrant = {
  id: "legacy-grant",
  destination: { kind: "cloud", environmentId: ENVIRONMENT_ID, provider: "xai" },
};
const mistralGrant: MistralAudioGrant = {
  id: "mistral-grant",
  destination: { kind: "cloud", environmentId: ENVIRONMENT_ID, provider: "mistral" },
};

describe("Mistral client availability and derived state", () => {
  it("requires a web surface and an explicit descriptor for Mistral only", () => {
    expect(isCloudSpeechProviderSupported("mistral", "web", undefined)).toBe(false);
    expect(
      isCloudSpeechProviderSupported("mistral", "web", {
        extensions: { cloudSpeechProviders: ["mistral"] },
      }),
    ).toBe(true);
    expect(
      isCloudSpeechProviderSupported("mistral", "mobile", {
        extensions: { cloudSpeechProviders: ["mistral"] },
      }),
    ).toBe(false);
    expect(isCloudSpeechProviderSupported("xai", "mobile", undefined)).toBe(true);
    expect(
      cloudSpeechProvidersForSurface(["xai", "mistral"] as const, "mobile", {
        extensions: { cloudSpeechProviders: ["xai", "mistral"] },
      }),
    ).toEqual(["xai"]);
  });

  it("keeps Mistral credentials out of legacy settings reads", () => {
    const credentials = { xai: "xai-key", mistral: "mistral-key" };
    expect(readLegacyCloudSpeechCredential(credentials, "mistral")).toBeUndefined();
    expect(readLegacyCloudSpeechCredential(credentials, "xai")).toBe("xai-key");
    expect(isMistralSpeechProvider("mistral")).toBe(true);
    expect(isMistralSpeechProvider("xai")).toBe(false);
  });

  it("distinguishes old, missing, present, and malformed key-presence extensions", () => {
    expect(readCloudSpeechKeyPresence({ openai: false, xai: false }, "mistral")).toBeUndefined();
    expect(
      readCloudSpeechKeyPresence(
        { openai: false, xai: false, extensions: { mistral: false } },
        "mistral",
      ),
    ).toBe(false);
    expect(
      readCloudSpeechKeyPresence(
        { openai: false, xai: false, extensions: { mistral: true } },
        "mistral",
      ),
    ).toBe(true);
    expect(
      readCloudSpeechKeyPresence(
        {
          openai: false,
          xai: false,
          extensions: { mistral: "invalid" },
        } as unknown as CloudSpeechKeys,
        "mistral",
      ),
    ).toBeUndefined();
    expect(readCloudSpeechKeyPresence({ openai: true, xai: false }, "openai")).toBe(true);
  });

  it("derives Mistral read aloud only from a valid sidecar beside legacy off", () => {
    const mistral = mistralReadAloudFromLegacy(DEFAULT_READ_ALOUD_SETTINGS, {
      environmentId: ENVIRONMENT_ID,
      model: "model",
      voice: "voice",
    });
    const active = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "xai" as const };
    expect(deriveSpeechReadAloudSettings(active, { status: "absent" })).toBe(active);
    expect(
      deriveSpeechReadAloudSettings(DEFAULT_READ_ALOUD_SETTINGS, {
        status: "valid",
        settings: mistral,
      }),
    ).toBe(mistral);
    expect(deriveSpeechReadAloudSettings(active, { status: "valid", settings: mistral })).toEqual(
      DEFAULT_READ_ALOUD_SETTINGS,
    );
    expect(deriveSpeechReadAloudSettings(active, { status: "invalid" })).toEqual(
      DEFAULT_READ_ALOUD_SETTINGS,
    );
  });

  it("fails closed for conflicting grants while allowing a pending previous grant", () => {
    expect(
      deriveSpeechAudioChoice(
        { status: "valid", choice: "off" },
        { status: "valid", choice: mistralGrant },
      ),
    ).toBe(mistralGrant);
    expect(
      deriveSpeechAudioChoice(
        { status: "valid", choice: legacyGrant },
        { status: "valid", choice: mistralGrant },
      ),
    ).toBe("off");
    expect(
      deriveSpeechAudioChoice({ status: "valid", choice: legacyGrant }, { status: "invalid" }),
    ).toBe("off");
    const pending = activeMistralAudioChoice(
      { pending: mistralGrant, previous: legacyGrant },
      null,
    );
    expect(pending).toBe(legacyGrant);
    expect(
      deriveSpeechAudioChoice(
        { status: "valid", choice: legacyGrant },
        { status: "valid", choice: pending },
      ),
    ).toBe(legacyGrant);
    expect(
      deriveSpeechAudioChoice(
        { status: "valid", choice: "off" },
        { status: "valid", choice: pending },
      ),
    ).toBe("off");
    expect(activeMistralAudioChoice({ pending: mistralGrant, previous: "off" }, "true")).toBe(
      mistralGrant,
    );
  });

  it("treats present or corrupt sidecar raw values as closed, not as absent", () => {
    expect(mistralReadAloudSidecarRawPresent(null)).toBe(false);
    expect(mistralReadAloudSidecarRawPresent("null")).toBe(false);
    expect(mistralReadAloudSidecarRawPresent("{")).toBe(true);
    expect(mistralAudioSidecarRawPresent(null, "")).toBe(false);
    expect(mistralAudioSidecarRawPresent("null", "grant-id")).toBe(true);
    expect(mistralAudioSidecarRawPresent("{", null)).toBe(true);
  });
});

const expectBlocked = <A, E>(effect: Effect.Effect<A, E, never>) =>
  Effect.gen(function* () {
    const result = yield* Effect.result(effect);
    expect(Result.isFailure(result)).toBe(true);
  });

describe("Mistral request guards", () => {
  it.effect("blocks every low-level request when the descriptor omits Mistral", () =>
    Effect.gen(function* () {
      let calls = 0;
      const layer = RpcHttp.layerRemoteHttpClient(() => {
        calls += 1;
        return Promise.resolve(Response.json({}));
      });
      const old = prepared();
      yield* expectBlocked(
        requireCloudSpeechKey(old, "mistral", "web").pipe(Effect.provide(layer)),
      );
      yield* expectBlocked(
        setCloudSpeechKey(old, "mistral", "secret", "web").pipe(Effect.provide(layer)),
      );
      yield* expectBlocked(
        transcribeCloudPcm(
          old,
          "mistral",
          new Uint8Array([0, 0]),
          DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          () => true,
          undefined,
          "web",
        ).pipe(Effect.provide(layer)),
      );
      yield* expectBlocked(
        getSpeechSynthesisModels(old, "mistral", "web").pipe(Effect.provide(layer)),
      );
      yield* expectBlocked(
        startSpeechSynthesis(
          old,
          "mistral",
          {
            text: "Hello",
            model: "model",
            voice: "voice",
            speed: 1,
            language: "en",
          },
          "web",
        ).pipe(Effect.provide(layer)),
      );
      expect(calls).toBe(0);
    }),
  );

  it.effect("allows a described Mistral server and blocks mobile before the first run", () =>
    Effect.gen(function* () {
      let calls = 0;
      const layer = RpcHttp.layerRemoteHttpClient(() => {
        calls += 1;
        return Promise.resolve(
          Response.json({ openai: false, xai: false, extensions: { mistral: true } }),
        );
      });
      yield* requireCloudSpeechKey(prepared(["mistral"]), "mistral", "web").pipe(
        Effect.provide(layer),
      );
      expect(calls).toBe(1);

      const mobile = prepared(["mistral"]);
      yield* expectBlocked(requireCloudSpeechKey(mobile, "mistral").pipe(Effect.provide(layer)));
      yield* expectBlocked(
        setCloudSpeechKey(mobile, "mistral", "secret").pipe(Effect.provide(layer)),
      );
      yield* expectBlocked(
        transcribeCloudPcm(
          mobile,
          "mistral",
          new Uint8Array([0, 0]),
          DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          () => true,
        ).pipe(Effect.provide(layer)),
      );
      yield* expectBlocked(getSpeechSynthesisModels(mobile, "mistral").pipe(Effect.provide(layer)));
      yield* expectBlocked(
        startSpeechSynthesis(mobile, "mistral", {
          text: "Hello",
          model: "model",
          voice: "voice",
          speed: 1,
          language: "en",
        }).pipe(Effect.provide(layer)),
      );
      expect(calls).toBe(1);

      let runs = 0;
      const readAloud = createEnvironmentReadAloud({
        connection: () => prepared(["mistral"]),
        run: () => {
          runs += 1;
          return Promise.reject(new Error("must not run"));
        },
      });
      const outcome = yield* Effect.promise(() =>
        readAloud
          .start(
            "Hello",
            mistralReadAloudFromLegacy(DEFAULT_READ_ALOUD_SETTINGS, {
              environmentId: ENVIRONMENT_ID,
              model: "",
              voice: "",
            }),
            new AbortController().signal,
            undefined,
          )
          .then(
            () => "started" as const,
            () => "blocked" as const,
          ),
      );
      expect(outcome).toBe("blocked");
      expect(runs).toBe(0);
    }),
  );
});
