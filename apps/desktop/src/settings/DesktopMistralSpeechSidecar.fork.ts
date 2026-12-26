import {
  MISTRAL_SPEECH_DESKTOP_FILE_NAME,
  MistralSpeechClientDocument,
} from "@t3tools/client-runtime/mistral-speech-client";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

const MistralSpeechClientDocumentJson = fromLenientJson(MistralSpeechClientDocument);
const decodeMistralSpeechClientDocumentJson = Schema.decodeEffect(MistralSpeechClientDocumentJson);
const encodeMistralSpeechClientDocumentJson = Schema.encodeEffect(MistralSpeechClientDocumentJson);

export class DesktopMistralSpeechSidecarReadError extends Schema.TaggedError<DesktopMistralSpeechSidecarReadError>()(
  "DesktopMistralSpeechSidecarReadError",
  {
    operation: Schema.Literals(["read-file", "decode-document"]),
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop Mistral speech sidecar read failed during ${this.operation} at ${this.path}.`;
  }
}

const DesktopMistralSpeechSidecarWriteOperation = Schema.Literals([
  "resolve-symlink",
  "encode-document",
  "create-directory",
  "write-temporary-file",
  "replace-settings-file",
]);

export class DesktopMistralSpeechSidecarWriteError extends Schema.TaggedError<DesktopMistralSpeechSidecarWriteError>()(
  "DesktopMistralSpeechSidecarWriteError",
  {
    operation: DesktopMistralSpeechSidecarWriteOperation,
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop Mistral speech sidecar write failed during ${this.operation} at ${this.path}.`;
  }
}

export class DesktopMistralSpeechSidecar extends Context.Service<
  DesktopMistralSpeechSidecar,
  {
    readonly get: Effect.Effect<
      Option.Option<MistralSpeechClientDocument>,
      DesktopMistralSpeechSidecarReadError
    >;
    readonly set: (
      document: MistralSpeechClientDocument,
    ) => Effect.Effect<void, DesktopMistralSpeechSidecarWriteError>;
    /** Runs the listener after every successful `set`, so windows can re-read the document. */
    readonly subscribeChanges: (
      listener: () => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/settings/DesktopMistralSpeechSidecar.fork/DesktopMistralSpeechSidecar") {}

const makeChangeNotifier = Effect.gen(function* () {
  const listenersRef = yield* Ref.make<ReadonlySet<() => Effect.Effect<void>>>(new Set());
  const subscribeChanges = (
    listener: () => Effect.Effect<void>,
  ): Effect.Effect<void, never, Scope.Scope> =>
    Effect.acquireRelease(
      Ref.update(listenersRef, (listeners) => new Set([...listeners, listener])),
      () =>
        Ref.update(listenersRef, (listeners) => {
          const next = new Set(listeners);
          next.delete(listener);
          return next;
        }),
    ).pipe(Effect.asVoid);
  const notify: Effect.Effect<void> = Effect.gen(function* () {
    const listeners = yield* Ref.get(listenersRef);
    yield* Effect.forEach(
      listeners,
      (listener) =>
        Effect.suspend(listener).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterrupts(cause),
            (cause) =>
              Effect.logWarning("Desktop Mistral speech sidecar change listener failed.", {
                cause,
              }),
          ),
        ),
      { discard: true },
    );
  });
  return { subscribeChanges, notify };
});

const readSidecar = (
  fileSystem: FileSystem.FileSystem,
  sidecarPath: string,
): Effect.Effect<
  Option.Option<MistralSpeechClientDocument>,
  DesktopMistralSpeechSidecarReadError
> =>
  fileSystem.readFileString(sidecarPath).pipe(
    Effect.asSome,
    Effect.catchTags({
      PlatformError: (cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeed(Option.none<string>())
          : Effect.logWarning("Could not read desktop Mistral speech sidecar.", cause).pipe(
              Effect.annotateLogs({ sidecarPath }),
              Effect.andThen(
                Effect.fail(
                  new DesktopMistralSpeechSidecarReadError({
                    operation: "read-file",
                    path: sidecarPath,
                    cause,
                  }),
                ),
              ),
            ),
    }),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(Option.none<MistralSpeechClientDocument>()),
        onSome: (raw) =>
          decodeMistralSpeechClientDocumentJson(raw).pipe(
            Effect.asSome,
            Effect.catchTags({
              SchemaError: (cause) =>
                Effect.logWarning("Could not decode desktop Mistral speech sidecar.", cause).pipe(
                  Effect.annotateLogs({ sidecarPath }),
                  Effect.andThen(
                    Effect.fail(
                      new DesktopMistralSpeechSidecarReadError({
                        operation: "decode-document",
                        path: sidecarPath,
                        cause,
                      }),
                    ),
                  ),
                ),
            }),
          ),
      }),
    ),
  );

const writeSidecar = Effect.fnUntraced(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly sidecarPath: string;
  readonly document: MistralSpeechClientDocument;
  readonly suffix: string;
}): Effect.fn.Return<void, DesktopMistralSpeechSidecarWriteError> {
  const targetPath = yield* resolveSymlinkTarget(input.sidecarPath).pipe(
    Effect.provideService(FileSystem.FileSystem, input.fileSystem),
    Effect.provideService(Path.Path, input.path),
    Effect.mapError(
      (cause) =>
        new DesktopMistralSpeechSidecarWriteError({
          operation: "resolve-symlink",
          path: input.sidecarPath,
          cause,
        }),
    ),
  );
  const directory = input.path.dirname(targetPath);
  const tempPath = `${targetPath}.${process.pid}.${input.suffix}.tmp`;
  const encoded = yield* encodeMistralSpeechClientDocumentJson(input.document).pipe(
    Effect.mapError(
      (cause) =>
        new DesktopMistralSpeechSidecarWriteError({
          operation: "encode-document",
          path: input.sidecarPath,
          cause,
        }),
    ),
  );
  yield* input.fileSystem.makeDirectory(directory, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new DesktopMistralSpeechSidecarWriteError({
          operation: "create-directory",
          path: directory,
          cause,
        }),
    ),
  );
  yield* Effect.gen(function* () {
    yield* input.fileSystem.writeFileString(tempPath, `${encoded}\n`).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopMistralSpeechSidecarWriteError({
            operation: "write-temporary-file",
            path: tempPath,
            cause,
          }),
      ),
    );
    yield* input.fileSystem.rename(tempPath, targetPath).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopMistralSpeechSidecarWriteError({
            operation: "replace-settings-file",
            path: input.sidecarPath,
            cause,
          }),
      ),
    );
  }).pipe(Effect.ensuring(input.fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)));
});

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const sidecarPath = path.join(environment.stateDir, MISTRAL_SPEECH_DESKTOP_FILE_NAME);
  const { subscribeChanges, notify } = yield* makeChangeNotifier;

  return DesktopMistralSpeechSidecar.of({
    get: readSidecar(fileSystem, sidecarPath).pipe(
      Effect.withSpan("desktop.mistralSpeechSidecar.get"),
    ),
    set: Effect.fn("desktop.mistralSpeechSidecar.set")(function (document) {
      return random.uuidV4().pipe(
        Effect.map((uuid) => uuid.replace(/-/g, "")),
        Effect.flatMap((suffix) =>
          writeSidecar({ fileSystem, path, sidecarPath, document, suffix }),
        ),
        Effect.andThen(notify),
      );
    }),
    subscribeChanges,
  });
});

export const layer = Layer.effect(DesktopMistralSpeechSidecar, make);

export const layerTest = (
  initialDocument: Option.Option<MistralSpeechClientDocument> = Option.none(),
) =>
  Layer.effect(
    DesktopMistralSpeechSidecar,
    Effect.gen(function* () {
      const documentRef = yield* Ref.make(initialDocument);
      const { subscribeChanges, notify } = yield* makeChangeNotifier;
      return DesktopMistralSpeechSidecar.of({
        get: Ref.get(documentRef),
        set: Effect.fn("DesktopMistralSpeechSidecar.set")(function (document) {
          return Ref.set(documentRef, Option.some(document)).pipe(Effect.andThen(notify));
        }),
        subscribeChanges,
      });
    }),
  );
