import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts/speech";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Base64 from "effect/encoding/Base64";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import { readMistralCredential, writeMistralCredential } from "./MistralCredentialStore.fork.ts";
import {
  MISTRAL_DEFAULT_MODEL,
  MISTRAL_DEFAULT_VOICE,
  MISTRAL_TRANSCRIPTION_MODEL,
} from "./MistralSpeech.fork.ts";
import { MAX_SYNTHESIS_BYTES } from "./synthesisAudio.ts";

const makeStore = () => {
  const values = new Map<string, Uint8Array>();
  const write = (name: string, value: Uint8Array) =>
    Effect.sync(() => {
      values.set(name, Uint8Array.from(value));
    });
  const store: ServerSecretStore.ServerSecretStore["Service"] = {
    get: (name) => Effect.sync(() => Option.fromUndefinedOr(values.get(name))),
    set: write,
    create: write,
    getOrCreateRandom: () => Effect.die(new Error("not used by this test")),
    remove: (name) =>
      Effect.sync(() => {
        values.delete(name);
      }),
  };
  return { store, values };
};

const resolver = (read?: SecretResolver.SecretResolver["Service"]["read"]) =>
  SecretResolver.SecretResolver.of({
    read: read ?? (() => Effect.succeed(["resolved"])),
    label: () => Effect.succeed("Work"),
    invalidate: () => Effect.void,
  });

const cloudLayer = (
  store: ServerSecretStore.ServerSecretStore["Service"],
  secrets: SecretResolver.SecretResolver["Service"] = resolver(),
) =>
  CloudSpeech.layer.pipe(
    Layer.provide(NodeServices.layer),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
    Layer.provide(Layer.succeed(ServerSecretStore.ServerSecretStore, store)),
    Layer.provide(Layer.succeed(SecretResolver.SecretResolver, secrets)),
  );

const pcm = () => new Uint8Array(new Float32Array([0, 0.5]).buffer);
const authorization = (init: RequestInit | undefined) =>
  new Headers(init?.headers).get("authorization");

it.effect("sends Mistral dictation as WAV with its own key and bounded context", () =>
  Effect.gen(function* () {
    const { store } = makeStore();
    yield* writeMistralCredential(store, "chosen");
    const service = yield* CloudSpeech.CloudSpeech.pipe(Effect.provide(cloudLayer(store)));
    yield* service.setKey("xai", Redacted.make("other"));
    const upstream = vi.fn<typeof fetch>(async () => Response.json({ text: " hello " }));
    const transcribe = () =>
      service
        .transcribe("mistral", pcm(), {
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          speechLanguage: "en",
          speechCustomWords: [{ term: "T3 Code", aliases: [] }],
          speechHints: ["Server"],
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(yield* transcribe()).toBe("hello");
    expect(yield* service.configured()).toMatchObject({ extensions: { mistral: true }, xai: true });
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe("https://api.mistral.ai/v1/audio/transcriptions");
    expect(authorization(init)).toBe("Bearer chosen");
    const form = init?.body as FormData;
    expect(form.get("model")).toBe(MISTRAL_TRANSCRIPTION_MODEL);
    expect(form.get("language")).toBe("en");
    expect(form.getAll("context_bias")).toEqual(["Server", "T3 Code"]);
    expect([...form.keys()].at(-1)).toBe("file");
    const file = form.get("file") as File;
    expect(file.name).toBe("dictation.wav");
    expect(file.type).toBe("audio/wav");
    const wav = new DataView(yield* Effect.promise(() => file.arrayBuffer()));
    expect(wav.getUint32(24, true)).toBe(16_000);
    expect(wav.getInt16(46, true)).toBe(16384);

    upstream.mockResolvedValueOnce(new Response("private diagnostic", { status: 401 }));
    const rejected = yield* Effect.flip(transcribe());
    expect(rejected).toMatchObject({ provider: "mistral", reason: "rejected-key" });
    expect(rejected.message).not.toContain("private diagnostic");

    const calls = upstream.mock.calls.length;
    const invalid = yield* Effect.flip(
      service
        .transcribe(
          "mistral",
          new TextEncoder().encode("....ftypM4A"),
          DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          undefined,
          "m4a",
        )
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(invalid._tag).toBe("SpeechInvalidAudioError");
    expect(upstream).toHaveBeenCalledTimes(calls);
  }),
);

it.effect("fails closed for missing, unreadable, and rotated Mistral credentials", () =>
  Effect.gen(function* () {
    const missing = makeStore();
    const missingService = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(cloudLayer(missing.store)),
    );
    const upstream = vi.fn<typeof fetch>(async () => Response.json({ text: "no" }));
    const missingError = yield* Effect.flip(
      missingService
        .transcribe("mistral", pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(missingError).toMatchObject({ reason: "missing-key" });
    expect(upstream).not.toHaveBeenCalled();

    const rotated = makeStore();
    const reference = {
      provider: SecretProviderId.make("work"),
      reference: "op://Work/Voice/mistral",
    };
    yield* writeMistralCredential(rotated.store, reference);
    const rotatingResolver = resolver(() =>
      writeMistralCredential(rotated.store, "new-key").pipe(
        Effect.map(() => ["resolved"] as ReadonlyArray<string | undefined>),
        Effect.orElseSucceed(() => [undefined]),
      ),
    );
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(cloudLayer(rotated.store, rotatingResolver)),
    );
    const rotatedError = yield* Effect.flip(
      service
        .transcribe("mistral", pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(rotatedError).toMatchObject({ reason: "key-changed" });
    expect(upstream).not.toHaveBeenCalled();

    rotated.values.set("voice-cloud-mistral", new TextEncoder().encode("invalid"));
    expect(yield* service.configured()).toMatchObject({ extensions: { mistral: false } });
    expect(yield* Effect.flip(readMistralCredential(rotated.store))).toBeDefined();
  }),
);

const speechModel = {
  id: MISTRAL_DEFAULT_MODEL,
  name: "Mistral speech",
  capabilities: { audio_speech: true },
  audio_speech_capabilities: { modes: ["offline"], response_formats: ["mp3"] },
};
const speechVoice = {
  id: "voice-uuid",
  name: "Jane",
  slug: MISTRAL_DEFAULT_VOICE,
  languages: ["en-GB"],
  type: "preset",
};

it.effect("caches Mistral catalogs and streams MP3 SSE without provider speed", () =>
  Effect.gen(function* () {
    const { store } = makeStore();
    yield* writeMistralCredential(store, "chosen");
    const service = yield* CloudSpeech.CloudSpeech.pipe(Effect.provide(cloudLayer(store)));
    const upstream = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === "https://api.mistral.ai/v1/models") {
        return Response.json({ data: [speechModel] });
      }
      if (url.startsWith("https://api.mistral.ai/v2/audio/voices")) {
        return Response.json({ data: [speechVoice], next_page_token: null });
      }
      expect(url).toBe("https://api.mistral.ai/v1/audio/speech");
      expect(authorization(init)).toBe("Bearer chosen");
      const body = JSON.parse(String(init?.body));
      expect(body).toEqual({
        model: MISTRAL_DEFAULT_MODEL,
        input: "Read this reply.",
        voice_id: MISTRAL_DEFAULT_VOICE,
        response_format: "mp3",
        stream: true,
        language: "en",
      });
      expect(body).not.toHaveProperty("speed");
      return new Response(
        'event: speech.audio.delta\ndata: {"audio_data":"AQID"}\n\n' +
          'event: speech.audio.done\ndata: {"usage":{}}\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    const withFetch = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    const first = yield* withFetch(service.synthesisModels("mistral"));
    const second = yield* withFetch(service.synthesisModels("mistral"));
    expect(first.defaultModel).toBe(MISTRAL_DEFAULT_MODEL);
    expect(first.models[0]?.voices).toEqual([MISTRAL_DEFAULT_VOICE]);
    expect(second).toEqual(first);
    expect(
      upstream.mock.calls.filter(([url]) => String(url) === "https://api.mistral.ai/v1/models"),
    ).toHaveLength(1);
    expect(
      upstream.mock.calls.filter(([url]) =>
        String(url).startsWith("https://api.mistral.ai/v2/audio/voices"),
      ),
    ).toHaveLength(1);

    const parts = yield* withFetch(
      Stream.runCollect(
        service.stream("mistral", {
          text: "Read this reply.",
          model: first.defaultModel,
          voice: first.models[0]!.voices[0]!,
          speed: 1,
          language: "en-GB",
        }),
      ),
    );
    expect(parts.every((part) => part instanceof Uint8Array)).toBe(true);
    expect(parts.flatMap((part) => [...(part as Uint8Array)])).toEqual([1, 2, 3]);
  }),
);

it.effect("uses the documented static catalog only when the live catalog fails", () =>
  Effect.gen(function* () {
    const { store } = makeStore();
    yield* writeMistralCredential(store, "chosen");
    const service = yield* CloudSpeech.CloudSpeech.pipe(Effect.provide(cloudLayer(store)));
    const upstream = vi.fn<typeof fetch>(async () => new Response("no", { status: 500 }));
    const catalog = yield* service
      .synthesisModels("mistral")
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(catalog.defaultModel).toBe(MISTRAL_DEFAULT_MODEL);
    expect(catalog.models[0]?.voices).toEqual([MISTRAL_DEFAULT_VOICE]);
    expect(catalog.error).toBeDefined();
  }),
);

it.effect("fails a stalled Mistral SSE body at the existing 30-second boundary", () =>
  Effect.gen(function* () {
    const { store } = makeStore();
    yield* writeMistralCredential(store, "chosen");
    const service = yield* CloudSpeech.CloudSpeech.pipe(Effect.provide(cloudLayer(store)));
    const reading = Promise.withResolvers<void>();
    const upstream = vi.fn<typeof fetch>(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: () => {
              reading.resolve();
              return new Promise(() => {});
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const stalled = yield* Effect.forkChild(
      Effect.flip(
        Stream.runDrain(
          service.stream("mistral", {
            text: "Read this reply.",
            model: MISTRAL_DEFAULT_MODEL,
            voice: MISTRAL_DEFAULT_VOICE,
            speed: 1,
            language: "en",
          }),
        ).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
      ),
    );
    yield* Effect.promise(() => reading.promise);
    yield* TestClock.adjust("30 seconds");
    expect(yield* Fiber.join(stalled)).toMatchObject({
      provider: "mistral",
      reason: "unavailable",
    });
  }),
);

it.effect("enforces the existing synthesis byte cap after Mistral base64 decoding", () =>
  Effect.gen(function* () {
    const { store } = makeStore();
    yield* writeMistralCredential(store, "chosen");
    const service = yield* CloudSpeech.CloudSpeech.pipe(Effect.provide(cloudLayer(store)));
    const encoded = Base64.encode(new Uint8Array(MAX_SYNTHESIS_BYTES + 1));
    const upstream = vi.fn<typeof fetch>(
      async () =>
        new Response(
          `event: speech.audio.delta\ndata: {"audio_data":"${encoded}"}\n\n` +
            'event: speech.audio.done\ndata: {"usage":{}}\n\n',
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const error = yield* Effect.flip(
      Stream.runDrain(
        service.stream("mistral", {
          text: "Read this reply.",
          model: MISTRAL_DEFAULT_MODEL,
          voice: MISTRAL_DEFAULT_VOICE,
          speed: 1,
          language: "en",
        }),
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(error).toMatchObject({ provider: "mistral", reason: "unavailable" });
  }),
);
