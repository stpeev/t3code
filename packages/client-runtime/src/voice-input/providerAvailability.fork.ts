import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import { SpeechSynthesisError, type SpeechSynthesisProvider } from "@t3tools/contracts/readAloud";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import { CloudSpeechProvider, type CloudSpeechKeys } from "@t3tools/contracts/speech";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-i18n";
import type { PreparedConnection } from "../connection/model.ts";
import { VoiceTranscriptionError } from "./transcription.ts";

export type SpeechClientSurface = "web" | "mobile";

type Capabilities = Pick<ExecutionEnvironmentCapabilities, "extensions"> | undefined;

const CloudSpeechProviderExtensions = Schema.Struct({
  cloudSpeechProviders: Schema.optionalKey(Schema.Array(CloudSpeechProvider)),
});
const decodeCloudSpeechProviderExtensions = Schema.decodeUnknownOption(
  CloudSpeechProviderExtensions,
);
const CloudSpeechKeyExtensions = Schema.Struct({
  mistral: Schema.optionalKey(Schema.Boolean),
});
const decodeCloudSpeechKeyExtensions = Schema.decodeUnknownOption(CloudSpeechKeyExtensions);

const readCloudSpeechProviders = (capabilities: Capabilities) => {
  const decoded = decodeCloudSpeechProviderExtensions(capabilities?.extensions);
  return Option.isSome(decoded) ? decoded.value.cloudSpeechProviders : undefined;
};

/** Mistral needs both a web surface and an explicit descriptor; older servers omit the list. */
export function isCloudSpeechProviderSupported(
  provider: CloudSpeechProvider,
  surface: SpeechClientSurface,
  capabilities: Capabilities,
): boolean {
  return (
    provider !== "mistral" ||
    (surface === "web" && readCloudSpeechProviders(capabilities)?.includes("mistral") === true)
  );
}

export function cloudSpeechProvidersForSurface<P extends CloudSpeechProvider>(
  providers: ReadonlyArray<P>,
  surface: SpeechClientSurface,
  capabilities: Capabilities,
): ReadonlyArray<P> {
  return providers.filter((provider) =>
    isCloudSpeechProviderSupported(provider, surface, capabilities),
  );
}

export const isMistralSpeechProvider = (provider: string): provider is "mistral" =>
  provider === "mistral";

export const readLegacyCloudSpeechCredential = (
  credentials: Readonly<Partial<Record<CloudSpeechProvider, SettingsSecretValue>>> | undefined,
  provider: CloudSpeechProvider,
): SettingsSecretValue | undefined =>
  provider === "mistral" ? undefined : credentials?.[provider];

export const readCloudSpeechKeyPresence = (
  keys: CloudSpeechKeys | null | undefined,
  provider: CloudSpeechProvider,
): boolean | undefined => {
  if (provider !== "mistral") return keys?.[provider];
  const decoded = decodeCloudSpeechKeyExtensions(keys?.extensions);
  return Option.isSome(decoded) ? decoded.value.mistral : undefined;
};

export const requireCloudSpeechProvider = (
  prepared: PreparedConnection,
  provider: CloudSpeechProvider,
  surface: SpeechClientSurface,
): Effect.Effect<void, VoiceTranscriptionError> =>
  isCloudSpeechProviderSupported(provider, surface, prepared.descriptor?.capabilities)
    ? Effect.void
    : Effect.fail(
        new VoiceTranscriptionError({
          code: "unavailable",
          message: mSource(msg`This speech provider is unavailable on this client or environment.`),
        }),
      );

export const requireSynthesisProvider = (
  prepared: PreparedConnection,
  provider: SpeechSynthesisProvider,
  surface: SpeechClientSurface,
): Effect.Effect<void, SpeechSynthesisError> =>
  provider === "local" ||
  isCloudSpeechProviderSupported(provider, surface, prepared.descriptor?.capabilities)
    ? Effect.void
    : Effect.fail(new SpeechSynthesisError({ provider, reason: "unavailable" }));
