import type { SecretReference } from "@t3tools/contracts/secretReference";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { SettingsSecretValue, isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import {
  MISTRAL_CREDENTIAL_SECRET_NAME,
  hasMistralSidecarPatch,
  mistralSidecarCredential,
} from "@t3tools/shared/mistralSpeech";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

const MistralCredentialDocument = Schema.Struct({
  version: Schema.Literal(1),
  credential: SettingsSecretValue,
});

const decodeDocument = Schema.decodeUnknownEffect(Schema.fromJsonString(MistralCredentialDocument));
const encodeDocument = Schema.encodeEffect(Schema.fromJsonString(MistralCredentialDocument));
const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Store = ServerSecretStore.ServerSecretStore["Service"];
type StoreError = ServerSecretStore.SecretStoreError | Schema.SchemaError;

/** Invalid documents stay in place for recovery and fail closed instead of being deleted. */
export function readMistralCredential(
  store: Store,
): Effect.Effect<SettingsSecretValue | undefined, StoreError> {
  return store.get(MISTRAL_CREDENTIAL_SECRET_NAME).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.undefined,
        onSome: (bytes) =>
          decodeDocument(decoder.decode(bytes)).pipe(
            Effect.map((document) =>
              document.credential === "" ? undefined : document.credential,
            ),
          ),
      }),
    ),
  );
}

/** Removing the key removes the whole sidecar, so an explicit delete leaves no orphan document. */
export function writeMistralCredential(
  store: Store,
  credential: SettingsSecretValue | null,
): Effect.Effect<void, StoreError> {
  if (credential === null || credential === "") {
    return store.remove(MISTRAL_CREDENTIAL_SECRET_NAME);
  }
  return encodeDocument({ version: 1, credential }).pipe(
    Effect.flatMap((json) => store.set(MISTRAL_CREDENTIAL_SECRET_NAME, encoder.encode(json))),
  );
}

export function mistralCredentialReferences(
  credential: SettingsSecretValue | undefined,
): ReadonlyArray<SecretReference> {
  return credential !== undefined && isSecretReference(credential) ? [credential] : [];
}

export class InvalidMistralSidecarPatchError extends Schema.TaggedError<InvalidMistralSidecarPatchError>()(
  "InvalidMistralSidecarPatchError",
  {},
) {
  override get message() {
    return "The internal Mistral credential patch is malformed.";
  }
}

export interface PreparedMistralSidecarWrite {
  readonly operation: "write-secret" | "remove-secret";
  readonly write: Effect.Effect<void, StoreError>;
  readonly rollback: Effect.Effect<void, ServerSecretStore.SecretStoreError>;
}

const noSidecarWrite: PreparedMistralSidecarWrite = {
  operation: "write-secret",
  write: Effect.void,
  rollback: Effect.void,
};

const prepareWrite = (store: Store, credential: SettingsSecretValue | null) =>
  store.get(MISTRAL_CREDENTIAL_SECRET_NAME).pipe(
    Effect.map((previous) => ({
      operation: credential === null ? ("remove-secret" as const) : ("write-secret" as const),
      write: writeMistralCredential(store, credential),
      rollback: Option.isSome(previous)
        ? store.set(MISTRAL_CREDENTIAL_SECRET_NAME, previous.value)
        : store.remove(MISTRAL_CREDENTIAL_SECRET_NAME),
    })),
  );

/** Captures the previous bytes before the surrounding settings transaction writes anything. */
export function prepareMistralSidecarWrite(
  store: Store,
  patch: ServerSettingsPatch,
  removedProviders: ReadonlySet<string> = new Set(),
): Effect.Effect<PreparedMistralSidecarWrite, StoreError | InvalidMistralSidecarPatchError> {
  if (hasMistralSidecarPatch(patch)) {
    const credential = mistralSidecarCredential(patch);
    return credential === undefined
      ? Effect.fail(new InvalidMistralSidecarPatchError())
      : prepareWrite(store, credential);
  }
  if (removedProviders.size === 0) return Effect.succeed(noSidecarWrite);
  return readMistralCredential(store).pipe(
    Effect.flatMap((current) =>
      current !== undefined && isSecretReference(current) && removedProviders.has(current.provider)
        ? prepareWrite(store, null)
        : Effect.succeed(noSidecarWrite),
    ),
  );
}
