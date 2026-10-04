import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

import * as Electron from "electron";

export class ElectronDisplay extends Context.Service<
  ElectronDisplay,
  {
    readonly getAllDisplays: () => readonly Electron.Display[];
    readonly getDisplayMatching: (bounds: Electron.Rectangle) => Electron.Display;
  }
>()("@t3tools/desktop/electron/ElectronDisplay") {}

const make = ElectronDisplay.of({
  getAllDisplays: () => Electron.screen.getAllDisplays(),
  getDisplayMatching: (bounds) => Electron.screen.getDisplayMatching(bounds),
});

export const layer = Layer.succeed(ElectronDisplay, make);
