import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { SecretProviderKind, type ServerSettingsPatch } from "@t3tools/contracts/settings";
import {
  MISTRAL_CREDENTIAL_SECRET_NAME,
  mistralCredentialPatch,
} from "@t3tools/shared/mistralSpeech";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ServerSettingsModule from "./serverSettings.ts";
import { readMistralCredential } from "./speech/MistralCredentialStore.fork.ts";

const layerServerSettings = (
  policy?: ManagedPolicyDocument,
  store?: ServerSecretStore.ServerSecretStore["Service"],
) =>
  ServerSettingsModule.layer.pipe(
    Layer.provideMerge(
      store ? Layer.succeed(ServerSecretStore.ServerSecretStore, store) : ServerSecretStore.layer,
    ),
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-mistral-settings-test-",
        }),
      ),
    ),
  );

const memoryStore = () => {
  const values = new Map<string, Uint8Array>();
  let failGet: ((name: string) => boolean) | undefined;
  const write = (name: string, value: Uint8Array) =>
    Effect.sync(() => {
      values.set(name, Uint8Array.from(value));
    });
  const store: ServerSecretStore.ServerSecretStore["Service"] = {
    get: (name) =>
      failGet?.(name)
        ? Effect.fail(
            new ServerSecretStore.SecretStoreReadError({
              resource: `secret ${name}`,
              cause: new Error("Forced secret read failure."),
            }),
          )
        : Effect.sync(() => Option.fromUndefinedOr(values.get(name))),
    set: write,
    create: write,
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const existing = values.get(name);
        if (existing) return existing;
        const created = new Uint8Array(bytes).fill(7);
        values.set(name, created);
        return created;
      }),
    remove: (name) =>
      Effect.sync(() => {
        values.delete(name);
      }),
  };
  return {
    store,
    values,
    failGet: (predicate: (name: string) => boolean) => {
      failGet = predicate;
    },
  };
};

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "Mistral credential sidecar settings",
  (it) => {
    it.effect(
      "writes and removes secretsDir/voice-cloud-mistral.bin without touching settings.json",
      () =>
        Effect.gen(function* () {
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          const secrets = yield* ServerSecretStore.ServerSecretStore;
          const config = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sidecarPath = path.join(config.secretsDir, `${MISTRAL_CREDENTIAL_SECRET_NAME}.bin`);
          yield* settings.updateSettings(mistralCredentialPatch("sidecar-secret"));
          expect(yield* readMistralCredential(secrets)).toBe("sidecar-secret");
          expect(yield* fs.exists(sidecarPath)).toBe(true);
          const saved = yield* fs.readFileString(config.settingsPath);
          expect(saved).not.toContain("sidecar-secret");
          expect(saved).not.toContain("mistral");
          expect(saved).not.toContain("mistralSidecar");
          yield* settings.updateSettings(mistralCredentialPatch(""));
          expect(yield* readMistralCredential(secrets)).toBeUndefined();
          expect(yield* fs.exists(sidecarPath)).toBe(false);
          expect(yield* fs.readFileString(config.settingsPath)).not.toContain("mistral");
        }).pipe(Effect.provide(layerServerSettings())),
    );

    it.effect("diverts a marker-less Mistral patch instead of dropping it", () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsModule.ServerSettingsService;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* settings.updateSettings({
          cloudSpeechCredentials: { mistral: "marker-less" },
        } as unknown as ServerSettingsPatch);
        expect(yield* readMistralCredential(secrets)).toBe("marker-less");
        const saved = yield* fs.readFileString(config.settingsPath);
        expect(saved).not.toContain("marker-less");
        expect(saved).not.toContain("mistral");
      }).pipe(Effect.provide(layerServerSettings())),
    );

    it.effect("removes a sidecar reference when its secret provider is removed", () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsModule.ServerSettingsService;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const provider = SecretProviderId.make("personal");
        const reference = { provider, reference: "op://Personal/Voice/mistral" };
        yield* settings.updateSettings({
          secretProviders: {
            [provider]: {
              kind: SecretProviderKind.make("one_password"),
              label: "Personal",
              config: { account: "my" },
            },
          },
        });
        yield* settings.updateSettings(mistralCredentialPatch(reference));
        expect(yield* readMistralCredential(secrets)).toEqual(reference);
        yield* settings.updateSettings({ secretProviders: { [provider]: null } });
        expect(yield* readMistralCredential(secrets)).toBeUndefined();
      }).pipe(Effect.provide(layerServerSettings())),
    );

    it.effect("rolls the sidecar back when the settings file commit fails", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let failRename = false;
        let settingsPath = "";
        const failure = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "rename",
          description: "Forced settings write failure.",
        });
        const failingFs = FileSystem.FileSystem.of({
          ...fs,
          rename: (fromPath, toPath) =>
            failRename && toPath === settingsPath
              ? Effect.fail(failure)
              : fs.rename(fromPath, toPath),
        });
        yield* Effect.gen(function* () {
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          const secrets = yield* ServerSecretStore.ServerSecretStore;
          const config = yield* ServerConfig.ServerConfig;
          const path = yield* Path.Path;
          settingsPath = config.settingsPath;
          yield* settings.updateSettings(mistralCredentialPatch("old"));
          const sidecarPath = path.join(config.secretsDir, `${MISTRAL_CREDENTIAL_SECRET_NAME}.bin`);
          const previous = yield* fs.readFile(sidecarPath);
          failRename = true;
          const result = yield* Effect.result(
            settings.updateSettings(mistralCredentialPatch("new")),
          );
          expect(Result.isFailure(result)).toBe(true);
          expect(yield* readMistralCredential(secrets)).toBe("old");
          expect([...(yield* fs.readFile(sidecarPath))]).toEqual([...previous]);
        }).pipe(
          Effect.provide(
            layerServerSettings().pipe(
              Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, failingFs)),
            ),
          ),
        );
      }),
    );

    it.effect("rolls the sidecar back when secret materialization fails", () =>
      Effect.gen(function* () {
        const memory = memoryStore();
        yield* Effect.gen(function* () {
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          const secrets = yield* ServerSecretStore.ServerSecretStore;
          yield* settings.updateSettings({ cloudSpeechCredentials: { xai: "xai-old" } });
          yield* settings.updateSettings(mistralCredentialPatch("old"));
          const previous = memory.values.get(MISTRAL_CREDENTIAL_SECRET_NAME);
          memory.failGet((name) => name === "voice-cloud-xai");
          const result = yield* Effect.result(
            settings.updateSettings(mistralCredentialPatch("new")),
          );
          expect(Result.isFailure(result)).toBe(true);
          expect(yield* readMistralCredential(secrets)).toBe("old");
          expect(memory.values.get(MISTRAL_CREDENTIAL_SECRET_NAME)).toEqual(previous);
          expect(new TextDecoder().decode(memory.values.get("voice-cloud-xai"))).toBe("xai-old");
        }).pipe(Effect.provide(layerServerSettings(undefined, memory.store)));
      }),
    );

    it.effect("keeps an existing cloud-credential policy lock authoritative", () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsModule.ServerSettingsService;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const error = yield* Effect.flip(
          settings.updateSettings(mistralCredentialPatch("forbidden")),
        );
        expect(error).toMatchObject({
          operation: "write-managed-setting",
          managedSetting: "cloudSpeechCredentials",
        });
        expect(yield* readMistralCredential(secrets)).toBeUndefined();
        expect(
          yield* fs.exists(path.join(config.secretsDir, `${MISTRAL_CREDENTIAL_SECRET_NAME}.bin`)),
        ).toBe(false);
      }).pipe(
        Effect.provide(
          layerServerSettings({
            schemaVersion: 1,
            organization: "Example Corp",
            settings: {
              cloudSpeechCredentials: {
                value: { openai: "", xai: "", openrouter: "", elevenlabs: "" },
                locked: true,
              },
            },
          }),
        ),
      ),
    );
  },
);
