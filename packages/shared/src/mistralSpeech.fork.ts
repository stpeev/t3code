import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import type { CloudSpeechProvider } from "@t3tools/contracts/speech";
import { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import * as Schema from "effect/Schema";

export const MISTRAL_CREDENTIAL_SECRET_NAME = "voice-cloud-mistral";
const MISTRAL_SIDECAR_PATCH_KEY = "mistralSidecar" as const;

const isSettingsSecretValue = Schema.is(SettingsSecretValue);

type MistralPatch = ServerSettingsPatch & {
  readonly [MISTRAL_SIDECAR_PATCH_KEY]?: true;
  readonly cloudSpeechCredentials?: {
    readonly mistral?: SettingsSecretValue;
  };
};

const isMistralPatch = (patch: ServerSettingsPatch): patch is MistralPatch => {
  const candidate = patch as Readonly<Record<string, unknown>>;
  if (candidate[MISTRAL_SIDECAR_PATCH_KEY] === true) return true;
  const credentials = candidate.cloudSpeechCredentials;
  return (
    typeof credentials === "object" &&
    credentials !== null &&
    !Array.isArray(credentials) &&
    Object.hasOwn(credentials, "mistral")
  );
};

export const hasMistralSidecarPatch = isMistralPatch;

/** Internal only: policy sees the credential path, while the settings merge diverts its value. */
export function mistralCredentialPatch(credential: SettingsSecretValue): ServerSettingsPatch {
  return {
    cloudSpeechCredentials: { mistral: credential },
    [MISTRAL_SIDECAR_PATCH_KEY]: true,
  } as unknown as ServerSettingsPatch;
}

export function cloudSpeechCredentialPatch(
  provider: CloudSpeechProvider,
  credential: SettingsSecretValue,
): ServerSettingsPatch {
  return provider === "mistral"
    ? mistralCredentialPatch(credential)
    : { cloudSpeechCredentials: { [provider]: credential } };
}

export function stripMistralSidecarPatch(patch: ServerSettingsPatch): ServerSettingsPatch {
  if (!isMistralPatch(patch)) return patch;
  const { [MISTRAL_SIDECAR_PATCH_KEY]: _marker, cloudSpeechCredentials, ...rest } = patch;
  if (cloudSpeechCredentials === undefined) return rest;
  const { mistral: _mistral, ...others } = cloudSpeechCredentials;
  return {
    ...rest,
    ...(Object.keys(others).length === 0 ? {} : { cloudSpeechCredentials: others }),
  } as ServerSettingsPatch;
}

/** `undefined` means no sidecar write, or a malformed internal patch that must not write. */
export function mistralSidecarCredential(
  patch: ServerSettingsPatch,
): SettingsSecretValue | null | undefined {
  if (!isMistralPatch(patch)) return undefined;
  const credential = patch.cloudSpeechCredentials?.mistral;
  if (credential === "" || credential === null) return null;
  return credential !== undefined && isSettingsSecretValue(credential) ? credential : undefined;
}
