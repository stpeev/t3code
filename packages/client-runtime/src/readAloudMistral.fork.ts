import { DEFAULT_READ_ALOUD_SETTINGS, ReadAloudSettings } from "@t3tools/contracts/readAloud";
import * as Schema from "effect/Schema";

export const MISTRAL_READ_ALOUD_STORAGE_KEY = "t3code:read-aloud-mistral:v1";

export const mistralReadAloudSidecarRawPresent = (raw: string | null | undefined) =>
  raw !== null && raw !== undefined && raw !== "null";

export const MistralReadAloudSettings = Schema.Struct({
  ...ReadAloudSettings.fields,
  provider: Schema.Literal("mistral"),
});
export type MistralReadAloudSettings = typeof MistralReadAloudSettings.Type;

export const SpeechReadAloudSettings = Schema.Union([ReadAloudSettings, MistralReadAloudSettings]);
export type SpeechReadAloudSettings = typeof SpeechReadAloudSettings.Type;

export const MistralReadAloudDocument = Schema.Struct({
  version: Schema.Literal(1),
  settings: MistralReadAloudSettings,
});
export type MistralReadAloudDocument = typeof MistralReadAloudDocument.Type;

export type MistralReadAloudSidecar =
  | { readonly status: "absent" }
  | { readonly status: "invalid" }
  | { readonly status: "valid"; readonly settings: MistralReadAloudSettings };

/** A valid Mistral choice requires legacy off; every conflicting or corrupt state fails closed. */
export function deriveSpeechReadAloudSettings(
  legacy: ReadAloudSettings,
  sidecar: MistralReadAloudSidecar,
): SpeechReadAloudSettings {
  if (sidecar.status === "absent") return legacy;
  if (sidecar.status === "invalid") return DEFAULT_READ_ALOUD_SETTINGS;
  return legacy.provider === "off" ? sidecar.settings : DEFAULT_READ_ALOUD_SETTINGS;
}

export function mistralReadAloudFromLegacy(
  legacy: ReadAloudSettings,
  selection: Pick<ReadAloudSettings, "environmentId" | "model" | "voice">,
): MistralReadAloudSettings {
  return { ...legacy, ...selection, provider: "mistral" };
}

export function legacyReadAloudOff(legacy: ReadAloudSettings): ReadAloudSettings {
  return { ...legacy, provider: "off", environmentId: null, model: "", voice: "" };
}
