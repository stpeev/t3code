import { assert, it } from "@effect/vitest";
import { MistralSpeechClientDocument } from "@t3tools/client-runtime/mistral-speech-client";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import * as DesktopMistralSpeechSidecar from "../../settings/DesktopMistralSpeechSidecar.fork.ts";
import { getMistralSpeechSidecar, setMistralSpeechSidecar } from "./mistralSpeech.fork.ts";

const document: MistralSpeechClientDocument = {
  version: 1,
  audioGrantMarkers: { "grant-1": true },
};

const withSidecar = <A, E, R>(
  initial: Option.Option<MistralSpeechClientDocument>,
  effect: Effect.Effect<A, E, R | DesktopMistralSpeechSidecar.DesktopMistralSpeechSidecar>,
) => effect.pipe(Effect.provide(DesktopMistralSpeechSidecar.layerTest(initial)));

it.effect("get returns null when the sidecar document is missing", () =>
  withSidecar(
    Option.none(),
    Effect.gen(function* () {
      const result = yield* getMistralSpeechSidecar.handler(undefined);
      assert.isNull(result);
    }),
  ),
);

it.effect("get returns the stored document", () =>
  withSidecar(
    Option.some(document),
    Effect.gen(function* () {
      const result = yield* getMistralSpeechSidecar.handler(undefined);
      assert.deepEqual(result, document);
    }),
  ),
);

it.effect("set persists the document so a follow-up get returns it", () =>
  withSidecar(
    Option.none(),
    Effect.gen(function* () {
      yield* setMistralSpeechSidecar.handler(document);
      const result = yield* getMistralSpeechSidecar.handler(undefined);
      assert.deepEqual(result, document);
    }),
  ),
);

it.effect("set rejects an invalid document", () =>
  withSidecar(
    Option.none(),
    Effect.gen(function* () {
      const exit = yield* setMistralSpeechSidecar.handler({ version: 2 }).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(exit));
    }),
  ),
);

it.effect("set notifies change subscribers after persisting", () =>
  withSidecar(
    Option.none(),
    Effect.gen(function* () {
      const sidecar = yield* DesktopMistralSpeechSidecar.DesktopMistralSpeechSidecar;
      let notified = 0;
      yield* sidecar.subscribeChanges(() =>
        Effect.sync(() => {
          notified += 1;
        }),
      );

      yield* setMistralSpeechSidecar.handler(document);

      assert.equal(notified, 1);
    }),
  ),
);
