import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  MISTRAL_SPEECH_DESKTOP_FILE_NAME,
  MistralSpeechClientDocument,
} from "@t3tools/client-runtime/mistral-speech-client";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopMistralSpeechSidecar from "./DesktopMistralSpeechSidecar.fork.ts";

const document: MistralSpeechClientDocument = {
  version: 1,
  readAloud: {
    provider: "mistral",
    environmentId: EnvironmentId.make("env-1"),
    model: "mistral-tts",
    voice: "voice-1",
    speed: 1,
    language: "auto",
    skipCodeBlocks: true,
    backgroundPlayback: true,
  },
  audioChoice: {
    id: "grant-1",
    destination: {
      kind: "cloud",
      environmentId: EnvironmentId.make("env-1"),
      provider: "mistral",
    },
  },
  audioGrantMarkers: { "grant-1": true },
};

function layer(baseDir: string) {
  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "x64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        DesktopConfig.layerTest({ T3CODE_HOME: baseDir }),
      ),
    ),
  );

  return DesktopMistralSpeechSidecar.layer.pipe(
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
}

const withSidecar = <A, E, R>(
  effect: Effect.Effect<A, E, R | DesktopMistralSpeechSidecar.DesktopMistralSpeechSidecar>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-desktop-mistral-speech-sidecar-test-",
    });
    return yield* effect.pipe(Effect.provide(layer(baseDir)));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const sidecarPath = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const path = yield* Path.Path;
  return path.join(environment.stateDir, MISTRAL_SPEECH_DESKTOP_FILE_NAME);
});

describe("DesktopMistralSpeechSidecar", () => {
  it.effect("returns none when the sidecar file is missing", () =>
    withSidecar(
      Effect.gen(function* () {
        const sidecar = yield* DesktopMistralSpeechSidecar.DesktopMistralSpeechSidecar;
        assert.deepEqual(yield* sidecar.get, Option.none());
      }),
    ),
  );

  it.effect("round-trips a document through the sidecar file", () =>
    withSidecar(
      Effect.gen(function* () {
        const sidecar = yield* DesktopMistralSpeechSidecar.DesktopMistralSpeechSidecar;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* sidecarPath;

        yield* sidecar.set(document);

        assert.deepEqual(yield* sidecar.get, Option.some(document));
        const raw = yield* fileSystem.readFileString(path);
        assert.deepEqual(JSON.parse(raw), JSON.parse(JSON.stringify(document)));
      }),
    ),
  );

  it.effect("atomically replaces a previous document without leaving temp files", () =>
    withSidecar(
      Effect.gen(function* () {
        const sidecar = yield* DesktopMistralSpeechSidecar.DesktopMistralSpeechSidecar;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* sidecarPath;
        const environment = yield* DesktopEnvironment.DesktopEnvironment;

        yield* sidecar.set(document);
        const updated: MistralSpeechClientDocument = {
          version: 1,
          audioGrantMarkers: { "grant-2": false },
        };
        yield* sidecar.set(updated);

        assert.deepEqual(yield* sidecar.get, Option.some(updated));
        const raw = yield* fileSystem.readFileString(path);
        assert.deepEqual(JSON.parse(raw), { version: 1, audioGrantMarkers: { "grant-2": false } });

        const entries = yield* fileSystem.readDirectory(environment.stateDir);
        assert.isFalse(entries.some((entry) => entry.endsWith(".tmp")));
      }),
    ),
  );

  it.effect(
    "reports invalid JSON as a typed decode error without treating the file as absent",
    () =>
      withSidecar(
        Effect.gen(function* () {
          const sidecar = yield* DesktopMistralSpeechSidecar.DesktopMistralSpeechSidecar;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* sidecarPath;
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
          yield* fileSystem.writeFileString(path, "{not-json");

          const error = yield* sidecar.get.pipe(Effect.flip);
          assert.instanceOf(
            error,
            DesktopMistralSpeechSidecar.DesktopMistralSpeechSidecarReadError,
          );
          assert.equal(error.operation, "decode-document");
          assert.equal(error.path, path);
          assert.instanceOf(error.cause, Schema.SchemaError);
          assert.equal(yield* fileSystem.readFileString(path), "{not-json");
        }),
      ),
  );

  it.effect("reports a schema-invalid document as a typed decode error", () =>
    withSidecar(
      Effect.gen(function* () {
        const sidecar = yield* DesktopMistralSpeechSidecar.DesktopMistralSpeechSidecar;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* sidecarPath;
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(path, JSON.stringify({ version: 2 }));

        const error = yield* sidecar.get.pipe(Effect.flip);
        assert.instanceOf(error, DesktopMistralSpeechSidecar.DesktopMistralSpeechSidecarReadError);
        assert.equal(error.operation, "decode-document");
      }),
    ),
  );

  it.effect("leaves client-settings.json untouched", () =>
    withSidecar(
      Effect.gen(function* () {
        const sidecar = yield* DesktopMistralSpeechSidecar.DesktopMistralSpeechSidecar;
        const fileSystem = yield* FileSystem.FileSystem;
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        const clientSettingsContents = JSON.stringify({ settings: { timestampFormat: "12-hour" } });
        yield* fileSystem.writeFileString(environment.clientSettingsPath, clientSettingsContents);

        yield* sidecar.set(document);

        assert.equal(
          yield* fileSystem.readFileString(environment.clientSettingsPath),
          clientSettingsContents,
        );
      }),
    ),
  );

  it.effect("notifies subscribers only after a successful set", () =>
    withSidecar(
      Effect.gen(function* () {
        const sidecar = yield* DesktopMistralSpeechSidecar.DesktopMistralSpeechSidecar;
        let notified = 0;
        yield* sidecar.subscribeChanges(() =>
          Effect.sync(() => {
            notified += 1;
          }),
        );
        assert.equal(notified, 0);

        yield* sidecar.set(document);
        assert.equal(notified, 1);

        yield* sidecar.set(document);
        assert.equal(notified, 2);
      }),
    ),
  );
});
