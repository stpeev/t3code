import type { DesktopBridgeFork } from "@t3tools/contracts/ipc.fork";
import { ipcRenderer } from "electron";

import * as IpcChannels from "./channels.fork.ts";

/** Fork-added bridge members, spread into the desktopBridge object in preload.ts. */
export const mistralSpeechSidecarBridge: Pick<
  DesktopBridgeFork,
  "getMistralSpeechSidecar" | "setMistralSpeechSidecar" | "onMistralSpeechSidecarChange"
> = {
  getMistralSpeechSidecar: () => ipcRenderer.invoke(IpcChannels.GET_MISTRAL_SPEECH_SIDECAR_CHANNEL),
  setMistralSpeechSidecar: (document) =>
    ipcRenderer.invoke(IpcChannels.SET_MISTRAL_SPEECH_SIDECAR_CHANNEL, document),
  onMistralSpeechSidecarChange: (listener) => {
    const handler = () => listener();
    ipcRenderer.on(IpcChannels.MISTRAL_SPEECH_SIDECAR_CHANGE_CHANNEL, handler);
    return () =>
      ipcRenderer.removeListener(IpcChannels.MISTRAL_SPEECH_SIDECAR_CHANGE_CHANNEL, handler);
  },
};
