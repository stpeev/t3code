import { MistralSpeechClientDocument } from "@t3tools/client-runtime/mistral-speech-client";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopMistralSpeechSidecar from "../../settings/DesktopMistralSpeechSidecar.fork.ts";
import * as IpcChannels from "../channels.fork.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const getMistralSpeechSidecar = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_MISTRAL_SPEECH_SIDECAR_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(MistralSpeechClientDocument),
  handler: Effect.fn("desktop.ipc.mistralSpeech.get")(function* () {
    const sidecar = yield* DesktopMistralSpeechSidecar.DesktopMistralSpeechSidecar;
    return Option.getOrNull(yield* sidecar.get);
  }),
});

export const setMistralSpeechSidecar = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_MISTRAL_SPEECH_SIDECAR_CHANNEL,
  payload: MistralSpeechClientDocument,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.mistralSpeech.set")(function* (document) {
    const sidecar = yield* DesktopMistralSpeechSidecar.DesktopMistralSpeechSidecar;
    yield* sidecar.set(document);
  }),
});

/** Broadcasts every successful sidecar write to all windows, like the preview event forwarders. */
export const installMistralSpeechSidecarForwarding = Effect.fn(
  "desktop.ipc.mistralSpeech.installForwarding",
)(function* () {
  const sidecar = yield* DesktopMistralSpeechSidecar.DesktopMistralSpeechSidecar;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  yield* sidecar.subscribeChanges(() =>
    electronWindow.sendAll(IpcChannels.MISTRAL_SPEECH_SIDECAR_CHANGE_CHANNEL),
  );
});
