import {
  SpeechSynthesisError,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisRequest,
} from "@t3tools/contracts/readAloud";
import type { SpeechTranscriptionOptions } from "@t3tools/contracts/speech";
import * as Base64 from "effect/encoding/Base64";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { speechRecognitionWords } from "./customWords.ts";

const MISTRAL_SPEECH_URL = "https://api.mistral.ai/v1/audio/speech";
export const MISTRAL_TRANSCRIPTION_URL = "https://api.mistral.ai/v1/audio/transcriptions";
export const MISTRAL_TRANSCRIPTION_MODEL = "voxtral-mini-transcribe-3";
export const MISTRAL_DEFAULT_MODEL = "voxtral-mini-tts-3-0";
export const MISTRAL_DEFAULT_VOICE = "gb_jane_neutral";

const MISTRAL_MODELS_URL = "https://api.mistral.ai/v1/models";
const MISTRAL_VOICES_URL = "https://api.mistral.ai/v2/audio/voices";
const CATALOG_PAGE_BYTES = 1024 * 1024;
const CATALOG_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_CATALOG_PAGES = 5;
const MAX_MODELS = 100;
const MAX_VOICES = 200;
const encoder = new TextEncoder();

const isSynthesisError = Schema.is(SpeechSynthesisError);
const unavailable = (cause?: unknown) =>
  isSynthesisError(cause)
    ? cause
    : new SpeechSynthesisError({ provider: "mistral", reason: "unavailable", cause });

export class MistralSpeechDecodeError extends Schema.TaggedError<MistralSpeechDecodeError>()(
  "MistralSpeechDecodeError",
  { detail: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message() {
    return this.detail;
  }
}

const isDecodeError = Schema.is(MistralSpeechDecodeError);
const decodeError = (cause: unknown) =>
  isDecodeError(cause)
    ? cause
    : new MistralSpeechDecodeError({ detail: "Invalid Mistral speech response.", cause });

export function mistralBaseLanguage(language: string): string | undefined {
  if (language === "auto") return undefined;
  const base = language.split(/[-_]/, 1)[0]?.toLowerCase();
  return base && /^[a-z]{2,3}$/.test(base) && base !== "ur" && base !== "lb" ? base : undefined;
}

export function mistralAudioBody(
  audio: File,
  language: string,
  options: SpeechTranscriptionOptions,
) {
  const form = new FormData();
  form.set("model", MISTRAL_TRANSCRIPTION_MODEL);
  const baseLanguage = mistralBaseLanguage(language);
  if (baseLanguage) form.set("language", baseLanguage);
  for (const term of speechRecognitionWords(
    options.speechHints,
    options.speechCustomWords.map(({ term }) => term),
    (term) => term.length <= 200 && !/[\r\n]/.test(term),
  )) {
    form.append("context_bias", term);
  }
  form.set("file", audio);
  return HttpClientRequest.bodyFormData(form);
}

export function mistralSpeechRequest(
  input: SpeechSynthesisRequest,
): HttpClientRequest.HttpClientRequest {
  const language = mistralBaseLanguage(input.language);
  return HttpClientRequest.post(MISTRAL_SPEECH_URL).pipe(
    HttpClientRequest.bodyJsonUnsafe({
      model: input.model || MISTRAL_DEFAULT_MODEL,
      input: input.text,
      voice_id: input.voice || MISTRAL_DEFAULT_VOICE,
      response_format: "mp3",
      stream: true,
      ...(language ? { language } : {}),
    }),
  );
}

const ModelCard = Schema.Struct({
  id: Schema.String,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  capabilities: Schema.optionalKey(
    Schema.Struct({ audio_speech: Schema.optionalKey(Schema.Boolean) }),
  ),
  audio_speech_capabilities: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        modes: Schema.optionalKey(Schema.Array(Schema.String)),
        response_formats: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ),
  ),
});
const ModelList = Schema.Struct({ data: Schema.Array(ModelCard) });
const Voice = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  slug: Schema.optionalKey(Schema.NullOr(Schema.String)),
  languages: Schema.optionalKey(Schema.Array(Schema.String)),
  type: Schema.optionalKey(Schema.Literals(["preset", "custom"])),
});
const VoicePage = Schema.Struct({
  data: Schema.Array(Voice),
  next_page_token: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const decodeModelList = Schema.decodeUnknownEffect(Schema.fromJsonString(ModelList));
const decodeVoicePage = Schema.decodeUnknownEffect(Schema.fromJsonString(VoicePage));

type CatalogGet = (url: string, limit?: number) => Effect.Effect<string, SpeechSynthesisError>;
type Model = typeof ModelCard.Type;
type VoiceEntry = typeof Voice.Type;

function speechModels(value: typeof ModelList.Type): ReadonlyArray<Model> {
  return value.data.filter((model) => {
    if (model.capabilities?.audio_speech !== true) return false;
    const capabilities = model.audio_speech_capabilities;
    if (!capabilities?.modes?.includes("offline")) return false;
    return (
      capabilities.response_formats === undefined || capabilities.response_formats.includes("mp3")
    );
  });
}

const fetchModels = (get: CatalogGet): Effect.Effect<ReadonlyArray<Model>, SpeechSynthesisError> =>
  get(MISTRAL_MODELS_URL, CATALOG_PAGE_BYTES).pipe(
    Effect.flatMap(decodeModelList),
    Effect.map(speechModels),
    Effect.filterOrFail(
      (models) => models.length > 0 && models.length <= MAX_MODELS,
      () => unavailable(),
    ),
    Effect.mapError(unavailable),
  );

const fetchVoices: (
  get: CatalogGet,
) => Effect.Effect<ReadonlyArray<VoiceEntry>, SpeechSynthesisError> = Effect.fn(
  "MistralSpeech.fetchVoices",
)(function* (get: CatalogGet) {
  const voices: VoiceEntry[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let totalBytes = 0;
  for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
    const query = new URLSearchParams({ page_size: "100", type: "all" });
    if (cursor) query.set("page_token", cursor);
    const body = yield* get(`${MISTRAL_VOICES_URL}?${query}`, CATALOG_PAGE_BYTES);
    totalBytes += encoder.encode(body).byteLength;
    if (totalBytes > CATALOG_TOTAL_BYTES) return yield* unavailable();
    const decoded = yield* decodeVoicePage(body).pipe(Effect.mapError(unavailable));
    voices.push(...decoded.data);
    if (voices.length > MAX_VOICES) return yield* unavailable();
    const next = decoded.next_page_token?.trim();
    if (!next) return voices;
    if (cursors.has(next)) return yield* unavailable();
    cursors.add(next);
    cursor = next;
  }
  return yield* unavailable();
});

const preferredFirst = <T>(
  values: ReadonlyArray<T>,
  preferred: string,
  id: (value: T) => string,
): ReadonlyArray<T> => {
  const index = values.findIndex((value) => id(value) === preferred);
  const value = index > 0 ? values[index] : undefined;
  return value === undefined
    ? values
    : [value, ...values.slice(0, index), ...values.slice(index + 1)];
};

const commonVoiceLanguages = (
  voices: ReadonlyArray<VoiceEntry>,
): ReadonlyArray<string> | undefined => {
  const sets = voices.map(
    (voice) =>
      new Set(
        (voice.languages ?? []).flatMap((language) => {
          const base = mistralBaseLanguage(language);
          return base ? [base] : [];
        }),
      ),
  );
  const [first, ...rest] = sets;
  if (!first) return undefined;
  const common = [...first].filter((language) =>
    rest.every((languages) => languages.has(language)),
  );
  return common.length > 0 ? common : undefined;
};

/** Account-global voices are copied onto each model; per-voice language differences stay out of the model-wide field. */
export const fetchMistralSynthesisModels = (
  get: CatalogGet,
): Effect.Effect<{ models: SpeechSynthesisCatalog["models"] }, SpeechSynthesisError> =>
  Effect.all([fetchModels(get), fetchVoices(get)], { concurrency: "unbounded" }).pipe(
    Effect.flatMap(([models, voices]) => {
      if (voices.length === 0) return Effect.fail(unavailable());
      const voiceIds = preferredFirst(
        voices.map((voice) => voice.slug?.trim() || voice.id),
        MISTRAL_DEFAULT_VOICE,
        (id) => id,
      );
      const voiceNames = Object.fromEntries(
        voices.map((voice) => [voice.slug?.trim() || voice.id, voice.name]),
      );
      const languages = commonVoiceLanguages(voices);
      const catalogModels = preferredFirst(
        models.map((model): SpeechSynthesisCatalog["models"][number] => ({
          id: model.id,
          name: model.name?.trim() || model.id,
          voices: voiceIds,
          voiceNames,
          ...(languages ? { languages } : {}),
        })),
        MISTRAL_DEFAULT_MODEL,
        (model) => model.id,
      );
      return Effect.succeed({ models: catalogModels });
    }),
    Effect.mapError(unavailable),
  );

export const MISTRAL_SYNTHESIS_FALLBACK = {
  defaultModel: MISTRAL_DEFAULT_MODEL,
  models: [
    {
      id: MISTRAL_DEFAULT_MODEL,
      name: MISTRAL_DEFAULT_MODEL,
      voices: [MISTRAL_DEFAULT_VOICE],
      voiceNames: { [MISTRAL_DEFAULT_VOICE]: MISTRAL_DEFAULT_VOICE },
      recommended: true,
    },
  ],
} satisfies Pick<SpeechSynthesisCatalog, "defaultModel" | "models">;

export function suppressMistralWordTimingModel(
  catalog: SpeechSynthesisCatalog,
): SpeechSynthesisCatalog {
  if (catalog.apiKeyProvider !== "mistral") return catalog;
  const { wordTimingModel: _wordTimingModel, ...bytesOnly } = catalog;
  return bytesOnly;
}

const SpeechResponse = Schema.Struct({ audio_data: Schema.String });
const AudioDelta = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  audio_data: Schema.String,
});
const decodeSpeechResponse = HttpClientResponse.schemaBodyJson(SpeechResponse);
const decodeAudioDelta = Schema.decodeUnknownEffect(Schema.fromJsonString(AudioDelta));
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const decodeBase64 = (value: string): Effect.Effect<Uint8Array, MistralSpeechDecodeError> =>
  Effect.fromResult(Base64.decode(value)).pipe(
    Effect.map((bytes) => Uint8Array.from(bytes)),
    Effect.mapError(
      (cause) =>
        new MistralSpeechDecodeError({ detail: "Invalid base64 Mistral audio data.", cause }),
    ),
  );

type SseEvent = { readonly event: string; readonly data: string };
type SseState = { readonly event: string; readonly data: ReadonlyArray<string> };
const emptySseState: SseState = { event: "", data: [] };

function pushSseLine(state: SseState, line: string): readonly [SseState, ReadonlyArray<SseEvent>] {
  if (line === "") {
    if (state.data.length === 0) return [emptySseState, []];
    return [emptySseState, [{ event: state.event, data: state.data.join("\n") }]];
  }
  if (line.startsWith(":")) return [state, []];
  const colon = line.indexOf(":");
  const field = colon < 0 ? line : line.slice(0, colon);
  const rawValue = colon < 0 ? "" : line.slice(colon + 1);
  const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
  if (field === "event") return [{ ...state, event: value }, []];
  if (field === "data") return [{ ...state, data: [...state.data, value] }, []];
  return [state, []];
}

const sseEvents = (response: HttpClientResponse.HttpClientResponse) =>
  response.stream.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.mapAccum(
      () => emptySseState,
      (state, line): readonly [SseState, ReadonlyArray<SseEvent>] => {
        const [next, emitted] = pushSseLine(state, line);
        return [next, emitted];
      },
    ),
  );

/** Decodes both the documented SSE envelope and the non-streaming JSON response. */
export function decodeMistralSpeechResponse(
  response: HttpClientResponse.HttpClientResponse,
): Stream.Stream<Uint8Array, MistralSpeechDecodeError> {
  const contentType = response.headers["content-type"] ?? "";
  if (!/^text\/event-stream\b/i.test(contentType)) {
    return Stream.unwrap(
      decodeSpeechResponse(response).pipe(
        Effect.mapError(decodeError),
        Effect.flatMap(({ audio_data }) => decodeBase64(audio_data)),
        Effect.map((bytes) => Stream.succeed(bytes)),
      ),
    ).pipe(Stream.mapError(decodeError));
  }
  let done = false;
  return sseEvents(response).pipe(
    Stream.mapEffect((event): Effect.Effect<Uint8Array | null, MistralSpeechDecodeError> =>
      Effect.gen(function* () {
        if (event.event === "speech.audio.done") {
          done = true;
          return null;
        }
        const data = yield* decodeJson(event.data).pipe(Effect.mapError(decodeError));
        const type =
          event.event ||
          (data !== null &&
          typeof data === "object" &&
          "type" in data &&
          typeof data.type === "string"
            ? data.type
            : "");
        if (type === "speech.audio.done") {
          done = true;
          return null;
        }
        if (type !== "speech.audio.delta") {
          return yield* new MistralSpeechDecodeError({
            detail: `Unsupported Mistral speech event: ${type || "missing"}.`,
          });
        }
        const delta = yield* decodeAudioDelta(event.data).pipe(Effect.mapError(decodeError));
        return yield* decodeBase64(delta.audio_data);
      }),
    ),
    Stream.takeUntil((bytes) => bytes === null),
    Stream.filter((bytes): bytes is Uint8Array => bytes !== null),
    Stream.concat(
      Stream.suspend(() =>
        done
          ? Stream.empty
          : Stream.fail(
              new MistralSpeechDecodeError({
                detail: "Mistral speech stream ended before its done event.",
              }),
            ),
      ),
    ),
    Stream.mapError(decodeError),
  );
}
