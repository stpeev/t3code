import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import {
  AudioDestination,
  AudioGrant,
  SavedAudioChoice,
  type AudioGrant as LegacyAudioGrant,
} from "./destination.ts";

export const MISTRAL_AUDIO_GRANT_STORAGE_KEY = "t3code:voice-mistral-audio-grant:v1";
export const mistralVoiceAudioGrantSavedKey = (id: string) =>
  `${MISTRAL_AUDIO_GRANT_STORAGE_KEY}:saved:${id}`;

export const mistralAudioSidecarRawPresent = (
  raw: string | null | undefined,
  marker: string | null | undefined,
) =>
  (raw !== null && raw !== undefined && raw !== "null") ||
  (marker !== null && marker !== undefined && marker !== "");

export const MistralAudioDestination = Schema.Struct({
  kind: Schema.Literal("cloud"),
  environmentId: EnvironmentId,
  provider: Schema.Literal("mistral"),
});
export type MistralAudioDestination = typeof MistralAudioDestination.Type;

export const MistralAudioGrant = Schema.Struct({
  id: Schema.String,
  destination: MistralAudioDestination,
});
export type MistralAudioGrant = typeof MistralAudioGrant.Type;

export const MistralSavedAudioChoice = Schema.Union([
  Schema.NullOr(MistralAudioGrant),
  Schema.Literal("off"),
]);
export type MistralSavedAudioChoice = typeof MistralSavedAudioChoice.Type;

export const SpeechSavedAudioChoice = Schema.Union([SavedAudioChoice, MistralAudioGrant]);
export type SpeechSavedAudioChoice = typeof SpeechSavedAudioChoice.Type;

export const MistralAudioChoice = Schema.Union([
  MistralSavedAudioChoice,
  Schema.Struct({ pending: MistralAudioGrant, previous: SpeechSavedAudioChoice }),
]);
export type MistralAudioChoice = typeof MistralAudioChoice.Type;

export const SpeechAudioDestination = Schema.Union([AudioDestination, MistralAudioDestination]);
export type SpeechAudioDestination = typeof SpeechAudioDestination.Type;

export const SpeechAudioGrant = Schema.Union([AudioGrant, MistralAudioGrant]);
export type SpeechAudioGrant = typeof SpeechAudioGrant.Type;

export const pendingMistralAudioGrant = (choice: MistralAudioChoice): MistralAudioGrant | null =>
  choice && choice !== "off" && "pending" in choice ? choice.pending : null;

export function activeMistralAudioChoice(
  choice: MistralAudioChoice,
  marker: string | null | undefined,
): SpeechSavedAudioChoice {
  if (!choice || choice === "off" || !("pending" in choice)) return choice;
  if (marker === null) return choice.previous;
  return marker === "true" ? choice.pending : "off";
}

export type LegacyAudioChoiceRead =
  | { readonly status: "valid"; readonly choice: SavedAudioChoice }
  | { readonly status: "invalid" };
export type MistralAudioChoiceRead =
  | { readonly status: "absent" }
  | { readonly status: "invalid" }
  | { readonly status: "valid"; readonly choice: SpeechSavedAudioChoice };

const isMistralGrant = Schema.is(MistralAudioGrant);
const sameLegacyGrant = Schema.toEquivalence(Schema.NullOr(AudioGrant));
const isLegacyGrant = (choice: SpeechSavedAudioChoice): choice is LegacyAudioGrant =>
  choice !== null && choice !== "off" && !isMistralGrant(choice);

/** Pending previous grants still apply; an active Mistral grant exists only beside legacy off. */
export function deriveSpeechAudioChoice(
  legacy: LegacyAudioChoiceRead,
  mistral: MistralAudioChoiceRead,
): SpeechSavedAudioChoice {
  if (legacy.status === "invalid" || mistral.status === "invalid") return "off";
  if (mistral.status === "absent") return legacy.choice;
  const choice = mistral.choice;
  if (choice === "off") return "off";
  if (choice === null) return legacy.choice === null ? null : "off";
  if (isMistralGrant(choice)) return legacy.choice === "off" ? choice : "off";
  if (isLegacyGrant(choice) && legacy.choice !== null && legacy.choice !== "off") {
    return sameLegacyGrant(choice, legacy.choice) ? choice : "off";
  }
  return "off";
}
