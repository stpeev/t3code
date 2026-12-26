import { describe, expect, it } from "@effect/vitest";
import { MISTRAL_READ_ALOUD_STORAGE_KEY } from "@t3tools/client-runtime/read-aloud-mistral";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import * as Effect from "effect/Effect";
import type * as MobileSecureStorage from "./mobile-secure-storage";
import {
  hasMistralReadAloudSelection,
  removeMistralReadAloudSidecar,
} from "./mobilePreferencesMistral.fork";

const storageError = (
  operation: "read" | "delete",
  key: string,
): MobileSecureStorage.MobileSecureStorageError =>
  Object.assign(new Error("denied"), {
    _tag: "MobileSecureStorageError",
    operation,
    key,
    cause: new Error("denied"),
  }) as MobileSecureStorage.MobileSecureStorageError;

const storage = (
  getItem: (
    key: string,
  ) => Effect.Effect<string | null, MobileSecureStorage.MobileSecureStorageError>,
  removeItem: (
    key: string,
  ) => Effect.Effect<void, MobileSecureStorage.MobileSecureStorageError> = () => Effect.void,
): MobileSecureStorage.MobileSecureStorage["Service"] => ({
  getItem,
  setItem: () => Effect.void,
  removeItem,
});

describe("mobile Mistral read-aloud preferences", () => {
  it.effect("honors a legacy Mistral selection without reading the sidecar", () =>
    Effect.gen(function* () {
      const reads: string[] = [];
      const secureStorage = storage((key) =>
        Effect.sync(() => {
          reads.push(key);
          return null;
        }),
      );
      expect(
        yield* hasMistralReadAloudSelection(
          { readAloud: DEFAULT_READ_ALOUD_SETTINGS },
          "mistral",
          secureStorage,
        ),
      ).toBe(true);
      expect(reads).toEqual([]);
    }),
  );

  it.effect("does not read the sidecar for absent or off legacy choices", () =>
    Effect.gen(function* () {
      const reads: string[] = [];
      const secureStorage = storage((key) =>
        Effect.sync(() => {
          reads.push(key);
          return "present";
        }),
      );
      expect(yield* hasMistralReadAloudSelection({}, undefined, secureStorage)).toBe(false);
      expect(
        yield* hasMistralReadAloudSelection(
          { readAloud: DEFAULT_READ_ALOUD_SETTINGS },
          undefined,
          secureStorage,
        ),
      ).toBe(false);
      expect(reads).toEqual([]);
    }),
  );

  it.effect("treats only present or corrupt sidecar values as a Mistral selection", () =>
    Effect.gen(function* () {
      for (const [raw, expected] of [
        [null, false],
        ["null", false],
        ["{", true],
        ['{"version":1}', true],
      ] as const) {
        expect(
          yield* hasMistralReadAloudSelection(
            { readAloud: { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "xai" } },
            "xai",
            storage(() => Effect.succeed(raw)),
          ),
        ).toBe(expected);
      }
    }),
  );

  it.effect("fails closed when the sidecar cannot be read", () =>
    Effect.gen(function* () {
      const secureStorage = storage((key) => Effect.fail(storageError("read", key)));
      expect(
        yield* hasMistralReadAloudSelection(
          { readAloud: { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "xai" } },
          "xai",
          secureStorage,
        ),
      ).toBe(true);
    }),
  );

  it.effect("cleans the sidecar only for read-aloud writes and ignores removal errors", () =>
    Effect.gen(function* () {
      const removals: string[] = [];
      const secureStorage = storage(
        () => Effect.succeed(null),
        (key) =>
          Effect.sync(() => {
            removals.push(key);
          }),
      );
      yield* removeMistralReadAloudSidecar({}, secureStorage);
      yield* removeMistralReadAloudSidecar(
        { readAloud: DEFAULT_READ_ALOUD_SETTINGS },
        secureStorage,
      );
      expect(removals).toEqual([MISTRAL_READ_ALOUD_STORAGE_KEY]);

      const failing = storage(
        () => Effect.succeed(null),
        (key) => Effect.fail(storageError("delete", key)),
      );
      yield* removeMistralReadAloudSidecar({ readAloud: DEFAULT_READ_ALOUD_SETTINGS }, failing);
    }),
  );
});
