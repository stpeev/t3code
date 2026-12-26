import { expect, it } from "@effect/vitest";
import { SpeechSynthesisError, type SpeechSynthesisCatalog } from "@t3tools/contracts/readAloud";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe, vi } from "vite-plus/test";
import {
  MISTRAL_DEFAULT_MODEL,
  MISTRAL_DEFAULT_VOICE,
  decodeMistralSpeechResponse,
  fetchMistralSynthesisModels,
  mistralBaseLanguage,
  suppressMistralWordTimingModel,
} from "./MistralSpeech.fork.ts";

const encoder = new TextEncoder();
const modelsUrl = "https://api.mistral.ai/v1/models";
const voicesUrl = "https://api.mistral.ai/v2/audio/voices";

const model = (id: string, modes = ["offline"], formats = ["mp3"]) => ({
  id,
  name: `Name ${id}`,
  capabilities: { audio_speech: true },
  audio_speech_capabilities: { modes, response_formats: formats },
});
const voice = (id: string, slug: string | null, languages: ReadonlyArray<string>) => ({
  id,
  name: `Voice ${id}`,
  slug,
  languages,
  type: "preset",
});

const expectUnavailable = (effect: Effect.Effect<unknown, SpeechSynthesisError>) =>
  Effect.gen(function* () {
    const result = yield* Effect.result(effect);
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toMatchObject({ provider: "mistral", reason: "unavailable" });
    }
  });

describe("Mistral catalogs", () => {
  it.effect("filters offline MP3 models and maps cursor-paginated account voices", () =>
    Effect.gen(function* () {
      const get = vi.fn((url: string, _limit?: number) => {
        if (url === modelsUrl) {
          return Effect.succeed(
            JSON.stringify({
              data: [
                model("aaa"),
                model("realtime", ["realtime"]),
                model("wav-only", ["offline"], ["wav"]),
                { id: "chat", capabilities: { audio_speech: false } },
                model(MISTRAL_DEFAULT_MODEL),
              ],
            }),
          );
        }
        const token = new URL(url).searchParams.get("page_token");
        return Effect.succeed(
          JSON.stringify(
            token === null
              ? {
                  data: [
                    voice("uuid-1", MISTRAL_DEFAULT_VOICE, ["en-US", "fr-FR"]),
                    voice("voice-id-2", null, ["en", "fr"]),
                  ],
                  next_page_token: "next cursor",
                }
              : {
                  data: [voice("uuid-3", "third", ["en-GB", "fr"])],
                  next_page_token: null,
                },
          ),
        );
      });
      const catalog = yield* fetchMistralSynthesisModels(get);
      expect(catalog.models.map((entry) => entry.id)).toEqual([MISTRAL_DEFAULT_MODEL, "aaa"]);
      expect(catalog.models[0]).toMatchObject({
        voices: [MISTRAL_DEFAULT_VOICE, "voice-id-2", "third"],
        languages: ["en", "fr"],
        voiceNames: {
          [MISTRAL_DEFAULT_VOICE]: "Voice uuid-1",
          "voice-id-2": "Voice voice-id-2",
          third: "Voice uuid-3",
        },
      });
      expect(get).toHaveBeenCalledWith(modelsUrl, 1024 * 1024);
      const voiceCalls = get.mock.calls.filter(([url]) => url.startsWith(voicesUrl));
      expect(voiceCalls).toHaveLength(2);
      expect(new URL(voiceCalls[0]![0]).searchParams.get("page_size")).toBe("100");
      expect(new URL(voiceCalls[1]![0]).searchParams.get("page_token")).toBe("next cursor");
    }),
  );

  it.effect("fails instead of looping on a repeated cursor", () => {
    const get = vi.fn((url: string) =>
      Effect.succeed(
        url === modelsUrl
          ? JSON.stringify({ data: [model(MISTRAL_DEFAULT_MODEL)] })
          : JSON.stringify({ data: [voice("id", "slug", ["en"])], next_page_token: "same" }),
      ),
    );
    return expectUnavailable(fetchMistralSynthesisModels(get));
  });

  it.effect("bounds catalog pages even when every cursor is new", () =>
    Effect.gen(function* () {
      let page = 0;
      const get = vi.fn((url: string) => {
        if (url === modelsUrl) {
          return Effect.succeed(JSON.stringify({ data: [model(MISTRAL_DEFAULT_MODEL)] }));
        }
        page += 1;
        return Effect.succeed(
          JSON.stringify({
            data: [voice(`id-${page}`, `slug-${page}`, ["en"])],
            next_page_token: `cursor-${page}`,
          }),
        );
      });
      yield* expectUnavailable(fetchMistralSynthesisModels(get));
      expect(get.mock.calls.filter(([url]) => url.startsWith(voicesUrl))).toHaveLength(5);
    }),
  );

  it.effect("bounds voices, models, and total catalog bytes", () =>
    Effect.gen(function* () {
      const manyVoices = Array.from({ length: 201 }, (_, index) =>
        voice(`id-${index}`, `slug-${index}`, ["en"]),
      );
      const get = vi.fn((url: string) =>
        Effect.succeed(
          url === modelsUrl
            ? JSON.stringify({ data: [model(MISTRAL_DEFAULT_MODEL)] })
            : JSON.stringify({ data: manyVoices, next_page_token: null }),
        ),
      );
      yield* expectUnavailable(fetchMistralSynthesisModels(get));

      const manyModels = Array.from({ length: 101 }, (_, index) => model(`model-${index}`));
      const modelGet = vi.fn((url: string) =>
        Effect.succeed(
          url === modelsUrl
            ? JSON.stringify({ data: manyModels })
            : JSON.stringify({ data: [voice("id", "slug", ["en"])] }),
        ),
      );
      yield* expectUnavailable(fetchMistralSynthesisModels(modelGet));

      const largeGet = vi.fn((url: string) =>
        Effect.succeed(
          url === modelsUrl
            ? JSON.stringify({ data: [model(MISTRAL_DEFAULT_MODEL)] })
            : " ".repeat(4 * 1024 * 1024 + 1),
        ),
      );
      yield* expectUnavailable(fetchMistralSynthesisModels(largeGet));
    }),
  );

  it("uses base languages and leaves automatic or unsupported forcing unset", () => {
    expect(mistralBaseLanguage("en-GB")).toBe("en");
    expect(mistralBaseLanguage("PT_br")).toBe("pt");
    expect(mistralBaseLanguage("auto")).toBeUndefined();
    expect(mistralBaseLanguage("ur-PK")).toBeUndefined();
    expect(mistralBaseLanguage("lb-LU")).toBeUndefined();
  });

  it("suppresses the local word-timing model only for bytes-only Mistral", () => {
    const catalog: SpeechSynthesisCatalog = {
      defaultModel: MISTRAL_DEFAULT_MODEL,
      apiKeyProvider: "mistral",
      supportsModelSelection: true,
      supportsVoiceSelection: true,
      speedAppliedByProvider: false,
      wordTimingModel: { state: "installed", size: 1 },
      models: [],
    };
    expect(suppressMistralWordTimingModel(catalog)).not.toHaveProperty("wordTimingModel");
    const other = { ...catalog, apiKeyProvider: "elevenlabs" as const };
    expect(suppressMistralWordTimingModel(other)).toBe(other);
  });
});

const sseResponse = (chunks: ReadonlyArray<Uint8Array>) =>
  ({
    headers: { "content-type": "text/event-stream; charset=utf-8" },
    stream: Stream.fromIterable(chunks),
  }) as unknown as HttpClientResponse.HttpClientResponse;

const splitBytes = (bytes: Uint8Array, size: number) =>
  Array.from({ length: Math.ceil(bytes.byteLength / size) }, (_, index) =>
    bytes.slice(index * size, (index + 1) * size),
  );

const collectBytes = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.gen(function* () {
    const collected = yield* Stream.runCollect(decodeMistralSpeechResponse(response));
    const parts = [...collected];
    const bytes = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.byteLength;
    }
    return bytes;
  });

const expectDecodeFailure = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.gen(function* () {
    const result = yield* Effect.result(Stream.runDrain(decodeMistralSpeechResponse(response)));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) expect(result.failure._tag).toBe("MistralSpeechDecodeError");
  });

describe("Mistral speech response decoding", () => {
  it.effect("preserves base64 audio through CRLF and arbitrary network fragmentation", () =>
    Effect.gen(function* () {
      const text =
        ": comment\r\n" +
        "event: speech.audio.delta\r\n" +
        'data: {"type":"speech.audio.delta","audio_data":"AQID"}\r\n\r\n' +
        "event: speech.audio.delta\r\n" +
        'data: {"audio_data":"BAUG"}\r\n\r\n' +
        "event: speech.audio.done\r\n" +
        'data: {"type":"speech.audio.done","usage":{}}\r\n\r\n';
      for (const size of [1, 2, 3, 7, 64]) {
        const bytes = yield* collectBytes(sseResponse(splitBytes(encoder.encode(text), size)));
        expect([...bytes]).toEqual([1, 2, 3, 4, 5, 6]);
      }
    }),
  );

  it.effect("accepts the payload type when the SSE event field is absent", () =>
    Effect.gen(function* () {
      const text =
        'data: {"type":"speech.audio.delta","audio_data":"AQID"}\n\n' +
        'data: {"type":"speech.audio.done","usage":{}}\n\n';
      const bytes = yield* collectBytes(sseResponse([encoder.encode(text)]));
      expect([...bytes]).toEqual([1, 2, 3]);
    }),
  );

  it.effect("decodes the non-streaming JSON response", () =>
    Effect.gen(function* () {
      const response = HttpClientResponse.fromWeb(
        HttpClientRequest.get("http://test"),
        Response.json({ audio_data: "AQID" }),
      );
      const bytes = yield* collectBytes(response);
      expect([...bytes]).toEqual([1, 2, 3]);
    }),
  );

  it.effect("fails on a missing done event, unknown events, and invalid base64", () =>
    Effect.gen(function* () {
      yield* expectDecodeFailure(
        sseResponse([encoder.encode('event: speech.audio.delta\ndata: {"audio_data":"AQID"}\n\n')]),
      );
      yield* expectDecodeFailure(
        sseResponse([encoder.encode('event: error\ndata: {"message":"no"}\n\n')]),
      );
      yield* expectDecodeFailure(
        sseResponse([
          encoder.encode(
            'event: speech.audio.delta\ndata: {"audio_data":"!!!"}\n\n' +
              'event: speech.audio.done\ndata: {"usage":{}}\n\n',
          ),
        ]),
      );
    }),
  );
});
