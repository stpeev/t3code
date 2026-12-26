import { expect, it } from "@effect/vitest";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import {
  MISTRAL_CREDENTIAL_SECRET_NAME,
  mistralCredentialPatch,
} from "@t3tools/shared/mistralSpeech";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe } from "vite-plus/test";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  prepareMistralSidecarWrite,
  readMistralCredential,
  writeMistralCredential,
} from "./MistralCredentialStore.fork.ts";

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

describe("Mistral credential store", () => {
  it.effect("round-trips literals and references, and removes the whole document on delete", () =>
    Effect.gen(function* () {
      const { store, values } = makeStore();
      yield* writeMistralCredential(store, "literal");
      expect(yield* readMistralCredential(store)).toBe("literal");
      expect([...values.keys()]).toEqual([MISTRAL_CREDENTIAL_SECRET_NAME]);
      const document = JSON.parse(
        new TextDecoder().decode(values.get(MISTRAL_CREDENTIAL_SECRET_NAME)),
      );
      expect(document).toEqual({ version: 1, credential: "literal" });
      const reference = {
        provider: SecretProviderId.make("work"),
        reference: "op://Work/Voice/mistral",
      };
      yield* writeMistralCredential(store, reference);
      expect(yield* readMistralCredential(store)).toEqual(reference);
      yield* writeMistralCredential(store, null);
      expect(yield* readMistralCredential(store)).toBeUndefined();
      expect(values.size).toBe(0);
    }),
  );

  it.effect("fails closed on an invalid document without deleting it", () =>
    Effect.gen(function* () {
      const { store, values } = makeStore();
      values.set(MISTRAL_CREDENTIAL_SECRET_NAME, new TextEncoder().encode("not json"));
      yield* Effect.flip(readMistralCredential(store));
      expect(values.has(MISTRAL_CREDENTIAL_SECRET_NAME)).toBe(true);
    }),
  );

  it.effect("rolls a write or removal back to the exact previous document", () =>
    Effect.gen(function* () {
      const { store } = makeStore();
      yield* writeMistralCredential(store, "old");
      const write = yield* prepareMistralSidecarWrite(store, mistralCredentialPatch("new"));
      yield* write.write;
      expect(yield* readMistralCredential(store)).toBe("new");
      yield* write.rollback;
      expect(yield* readMistralCredential(store)).toBe("old");
      const remove = yield* prepareMistralSidecarWrite(store, mistralCredentialPatch(""));
      yield* remove.write;
      expect(yield* readMistralCredential(store)).toBeUndefined();
      yield* remove.rollback;
      expect(yield* readMistralCredential(store)).toBe("old");
    }),
  );

  it.effect("diverts marker-less patches and rejects an undefined credential", () =>
    Effect.gen(function* () {
      const { store } = makeStore();
      const write = yield* prepareMistralSidecarWrite(store, {
        cloudSpeechCredentials: { mistral: "marker-less" },
      } as unknown as ServerSettingsPatch);
      yield* write.write;
      expect(yield* readMistralCredential(store)).toBe("marker-less");
      const error = yield* Effect.flip(
        prepareMistralSidecarWrite(store, {
          cloudSpeechCredentials: { mistral: undefined },
        } as unknown as ServerSettingsPatch),
      );
      expect(error._tag).toBe("InvalidMistralSidecarPatchError");
      expect(yield* readMistralCredential(store)).toBe("marker-less");
    }),
  );

  it.effect("rejects a malformed internal patch before writing", () =>
    Effect.gen(function* () {
      const { store, values } = makeStore();
      const error = yield* Effect.flip(
        prepareMistralSidecarWrite(store, {
          mistralSidecar: true,
        } as unknown as ServerSettingsPatch),
      );
      expect(error._tag).toBe("InvalidMistralSidecarPatchError");
      expect(values.size).toBe(0);
    }),
  );
});
