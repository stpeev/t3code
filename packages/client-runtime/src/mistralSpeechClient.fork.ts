import * as Schema from "effect/Schema";
import { MistralReadAloudSettings } from "./readAloudMistral.fork.ts";
import { MistralAudioChoice } from "./voice-input/mistralDestination.fork.ts";

export const MISTRAL_SPEECH_DESKTOP_FILE_NAME = "mistral-speech-settings.json";

/** One desktop file; web uses the separate versioned localStorage keys instead. */
export const MistralSpeechClientDocument = Schema.Struct({
  version: Schema.Literal(1),
  readAloud: Schema.optionalKey(MistralReadAloudSettings),
  audioChoice: Schema.optionalKey(MistralAudioChoice),
  audioGrantMarkers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)),
});
export type MistralSpeechClientDocument = typeof MistralSpeechClientDocument.Type;

export const EMPTY_MISTRAL_SPEECH_CLIENT_DOCUMENT: MistralSpeechClientDocument = { version: 1 };
