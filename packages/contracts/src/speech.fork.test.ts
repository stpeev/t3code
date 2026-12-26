import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { ExecutionEnvironmentCapabilities } from "./environment.ts";
import { DEFAULT_READ_ALOUD_SETTINGS, READ_ALOUD_LABELS, ReadAloudSettings } from "./readAloud.ts";
import {
  CLOUD_SPEECH_LABELS,
  CLOUD_SPEECH_PROVIDER_NAMES,
  CloudSpeechKeys,
  CloudSpeechProvider,
} from "./speech.ts";

const decodeKeys = Schema.decodeSync(CloudSpeechKeys);
const decodeCapabilities = Schema.decodeUnknownSync(ExecutionEnvironmentCapabilities);
const decodeReadAloudSettings = Schema.decodeUnknownSync(ReadAloudSettings);
const decodeValidReadAloudSettings = Schema.decodeSync(ReadAloudSettings);
const legacyCapabilities = Schema.Struct({
  cloudVoiceTranscription: Schema.optionalKey(Schema.Boolean),
});
const decodeLegacyCapabilities = Schema.decodeUnknownSync(legacyCapabilities);
const legacyProvider = Schema.Literals(["openai", "xai", "openrouter", "elevenlabs"]);
const isLegacyProvider = Schema.is(legacyProvider);
const legacyKeys = Schema.Struct({
  openai: Schema.Boolean,
  xai: Schema.Boolean,
  openrouter: Schema.optionalKey(Schema.Boolean),
  elevenlabs: Schema.optionalKey(Schema.Boolean),
});
const decodeLegacyKeys = Schema.decodeUnknownSync(legacyKeys);

describe("Mistral speech contracts", () => {
  it("adds one logical provider through the fork append points", () => {
    expect(CloudSpeechProvider.literals).toEqual([
      "openai",
      "xai",
      "openrouter",
      "elevenlabs",
      "mistral",
    ]);
    expect(CLOUD_SPEECH_LABELS.mistral).toBe("Mistral Voice Transcribe");
    expect(CLOUD_SPEECH_PROVIDER_NAMES.mistral).toBe("Mistral AI");
    expect(READ_ALOUD_LABELS.mistral).toBe("Mistral TTS");
  });

  it("distinguishes an old key-presence response from a missing Mistral key", () => {
    expect(decodeKeys({ openai: false, xai: false })).toEqual({ openai: false, xai: false });
    expect(
      decodeKeys({ openai: false, xai: false, extensions: { mistral: true, other: "kept" } }),
    ).toMatchObject({ extensions: { mistral: true, other: "kept" } });
    expect(decodeKeys({ openai: false, xai: false, extensions: { mistral: false } })).toMatchObject(
      { extensions: { mistral: false } },
    );
  });

  it("keeps Mistral out of legacy read-aloud settings and fails closed", () => {
    expect(() =>
      decodeReadAloudSettings({
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider: "mistral",
      }),
    ).toThrow();
    expect(decodeValidReadAloudSettings(DEFAULT_READ_ALOUD_SETTINGS)).toEqual(
      DEFAULT_READ_ALOUD_SETTINGS,
    );
  });

  it("advertises providers only when the server descriptor includes them", () => {
    expect(decodeCapabilities({}).extensions).toBeUndefined();
    expect(
      decodeCapabilities({
        extensions: { cloudSpeechProviders: ["openai", "mistral"], other: "kept" },
      }).extensions,
    ).toMatchObject({ cloudSpeechProviders: ["openai", "mistral"], other: "kept" });
    expect(
      decodeLegacyCapabilities({
        cloudVoiceTranscription: true,
        extensions: { cloudSpeechProviders: ["mistral"] },
      }),
    ).toEqual({ cloudVoiceTranscription: true });
  });

  it("rejects Mistral in the released provider and key-presence shapes", () => {
    expect(isLegacyProvider("mistral")).toBe(false);
    expect(
      decodeLegacyKeys({
        openai: false,
        xai: false,
        mistral: true,
      }),
    ).toEqual({ openai: false, xai: false });
  });
});
