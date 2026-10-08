import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  applyTerminalAttachStreamEvent,
  INITIAL_TERMINAL_OUTPUT_CURSOR,
  nextTerminalAttachSeedState,
} from "@t3tools/client-runtime/state/terminal";
import { synchronizeTerminalSession } from "../../components/ThreadTerminalDrawer";
import { webGhosttyHost } from "./host";
import { GhosttyTerminalCore } from "@t3tools/terminal-ghostty/core";
import {
  GhosttyTerminalSurface,
  type GhosttyTerminalSurfaceOptions,
} from "@t3tools/terminal-ghostty/surface";
import ghosttyWasmInline from "@t3tools/terminal-ghostty/vendor/ghostty-vt.wasm?inline";
import ghosttyWritePtyWasmInline from "@t3tools/terminal-ghostty/vendor/ghostty-write-pty.wasm?inline";

describe("GhosttyTerminalSurface visibility", () => {
  const surfaces = new Set<GhosttyTerminalSurface>();

  function key(
    surface: GhosttyTerminalSurface,
    key: string,
    code: string,
    modifiers: Partial<
      Pick<
        KeyboardEvent,
        | "altKey"
        | "ctrlKey"
        | "metaKey"
        | "shiftKey"
        | "isComposing"
        | "repeat"
        | "keyCode"
        | "getModifierState"
      >
    > = {},
    type = "keydown",
    target: EventTarget = surface.input,
  ) {
    const event = Object.assign(new Event(type, { cancelable: true }), {
      key,
      code,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
      repeat: false,
      keyCode: 0,
      getModifierState: () => false,
      ...modifiers,
    });
    target.dispatchEvent(event);
    return event;
  }

  function createHarness() {
    vi.useFakeTimers();
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("ghostty-write-pty.wasm")) {
        return realFetch(ghosttyWritePtyWasmInline, init);
      }
      if (url.includes("ghostty-vt.wasm")) return realFetch(ghosttyWasmInline, init);
      return realFetch(input, init);
    }) satisfies typeof fetch);
    const frames = new Map<number, FrameRequestCallback>();
    const resizeTargets = new Map<(entries: { target: Element }[]) => void, Set<Element>>();
    const paint = vi.fn((_operation: string, _args: ReadonlyArray<unknown>) => {});
    let frameId = 0;
    const requestFrame = vi.fn((callback: FrameRequestCallback) => {
      frames.set(++frameId, callback);
      return frameId;
    });

    class TerminalTestElement extends EventTarget {
      style: Record<string, string> = {};
      parentElement: TerminalTestElement | null = null;
      clientWidth = 168;
      clientHeight = 104;
      width = 300;
      height = 150;
      value = "";
      children: TerminalTestElement[] = [];
      ownerDocument: unknown = null;
      private readonly captures = new Set<number>();

      setAttribute() {}
      append(...children: TerminalTestElement[]) {
        for (const child of children) child.parentElement = this;
      }
      replaceChildren(...children: TerminalTestElement[]) {
        this.children = children;
        this.append(...children);
      }
      remove() {
        this.parentElement = null;
      }
      getContext() {
        return context;
      }
      focus() {
        fakeDocument.activeElement = this;
        this.dispatchEvent(new Event("focus"));
      }
      setPointerCapture(pointerId: number) {
        this.captures.add(pointerId);
      }
      hasPointerCapture(pointerId: number) {
        return this.captures.has(pointerId);
      }
      releasePointerCapture(pointerId: number) {
        this.captures.delete(pointerId);
      }
      getBoundingClientRect() {
        return { left: 0, top: 0, right: 168, bottom: 104, width: 168, height: 104 };
      }
    }

    const canvas = new TerminalTestElement();
    const mount = new TerminalTestElement();
    const context = {
      canvas,
      beginPath() {},
      clip() {},
      getTransform: () => ({ a: 1, d: 1 }),
      rect() {},
      resetTransform() {},
      restore() {},
      save() {},
      setTransform() {},
      fillRect: (...args: number[]) => paint("fillRect", args),
      strokeRect: (...args: number[]) => paint("strokeRect", args),
      fillText: (...args: [string, number, number, number?]) => paint("fillText", args),
      measureText: (text: string) => ({
        width: text.length * 8,
        actualBoundingBoxAscent: 9,
        actualBoundingBoxDescent: 3,
      }),
    };
    const TestResizeObserver = class {
      constructor(private readonly callback: (entries: { target: Element }[]) => void) {
        resizeTargets.set(callback, new Set());
      }
      observe(target: Element) {
        resizeTargets.get(this.callback)?.add(target);
      }
      unobserve(target: Element) {
        resizeTargets.get(this.callback)?.delete(target);
      }
      disconnect() {
        resizeTargets.delete(this.callback);
      }
    };
    const testWindow = Object.assign(new EventTarget(), {
      devicePixelRatio: 1,
      innerHeight: 104,
      requestAnimationFrame: requestFrame,
      cancelAnimationFrame: (id: number) => frames.delete(id),
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
      ResizeObserver: TestResizeObserver,
    });
    Object.defineProperty(testWindow, "navigator", { get: () => globalThis.navigator });
    const fakeDocument = {
      defaultView: testWindow,
      activeElement: null as TerminalTestElement | null,
      createElement: (tag: string) => {
        const element = tag === "canvas" ? canvas : new TerminalTestElement();
        element.ownerDocument = fakeDocument;
        return element;
      },
      fonts: Object.assign(new EventTarget(), { load: async () => [], add() {} }),
    };
    canvas.ownerDocument = fakeDocument;
    mount.ownerDocument = fakeDocument;
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("window", testWindow);
    vi.stubGlobal("ResizeObserver", TestResizeObserver);
    const snapshot = vi.spyOn(GhosttyTerminalCore.prototype, "snapshot");
    const onData = vi.fn<(data: string) => void>();

    return {
      canvas,
      mount,
      frames,
      paint,
      requestFrame,
      snapshot,
      onData,
      get renderedSnapshot() {
        const result = snapshot.mock.results.at(-1);
        if (result?.type !== "return") throw new Error("No terminal snapshot was rendered");
        return result.value;
      },
      flushFrame() {
        const queued = [...frames.values()];
        frames.clear();
        for (const callback of queued) callback(0);
      },
      resize() {
        for (const [callback, targets] of resizeTargets) {
          callback([...targets].map((target) => ({ target })));
        }
      },
      pointer(
        type: string,
        clientX: number,
        buttons: number,
        modifiers: boolean | Partial<Pick<MouseEvent, "ctrlKey" | "metaKey" | "shiftKey">> = {},
        button = 0,
        clientY = 5,
      ) {
        canvas.dispatchEvent(
          Object.assign(new Event(type, { cancelable: true }), {
            clientX,
            clientY,
            pointerId: 1,
            button,
            buttons,
            ...(typeof modifiers === "boolean" ? { shiftKey: modifiers } : modifiers),
          }),
        );
      },
      touch(type: string, clientY: number, pointerId = 2) {
        canvas.dispatchEvent(
          Object.assign(new Event(type, { cancelable: true }), {
            clientX: 40,
            clientY,
            pointerId,
            pointerType: "touch",
            isPrimary: pointerId === 2,
            button: 0,
            buttons: type === "pointerup" ? 0 : 1,
            shiftKey: false,
          }),
        );
      },
      async create(options: Partial<GhosttyTerminalSurfaceOptions> = {}) {
        const surface = await GhosttyTerminalSurface.create(mount as unknown as HTMLElement, {
          host: webGhosttyHost,
          theme: {
            foreground: { r: 255, g: 255, b: 255 },
            background: { r: 0, g: 0, b: 0 },
            cursor: { r: 255, g: 255, b: 255 },
          },
          onData,
          onBinary() {},
          onReply: onData,
          onResize() {},
          onSelectionChange() {},
          beforeKey: () => false,
          onLinkActivate() {},
          ...options,
          get visible() {
            return options.visible ?? true;
          },
        });
        surfaces.add(surface);
        return surface;
      },
    };
  }

  afterEach(() => {
    for (const surface of surfaces) surface.dispose();
    surfaces.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("works entirely through the mount's window and document, as in a popped-out panel", async () => {
    const harness = createHarness();
    const mainWindowFrame = vi.fn();
    vi.stubGlobal("window", { requestAnimationFrame: mainWindowFrame });
    vi.stubGlobal("document", {});
    vi.stubGlobal("ResizeObserver", undefined);

    const surface = await harness.create();
    surface.write("hello");
    harness.flushFrame();
    harness.mount.clientWidth = 248;
    harness.resize();

    expect(harness.requestFrame).toHaveBeenCalled();
    expect(mainWindowFrame).not.toHaveBeenCalled();
    expect(harness.paint).toHaveBeenCalledWith("fillText", expect.anything());
    expect(surface.cols).toBe(30);
  });

  it("preserves shell Ctrl+A and ordinary application navigation", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    key(surface, "a", "KeyA", { ctrlKey: true });
    key(surface, "PageUp", "PageUp");
    key(surface, "PageDown", "PageDown");
    key(surface, "Home", "Home");
    key(surface, "End", "End");
    expect(harness.onData.mock.calls.map(([data]) => data)).toEqual([
      "\x01",
      "\x1b[5~",
      "\x1b[6~",
      "\x1b[H",
      "\x1b[F",
    ]);
    expect(surface.hasSelection()).toBe(false);
  });

  it("copies on Ctrl+Shift+C when a non-Latin layout reports another letter on KeyC", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    Object.assign(surface.input, { select() {} });
    const execCommand = vi.fn(() => true);
    Object.assign(document, { execCommand });
    surface.write("SELECTED_OUTPUT");
    surface.selectAll();
    // Russian layout: Cyrillic Es (U+0421) on the physical C key.
    key(surface, "С", "KeyC", { ctrlKey: true, shiftKey: true });
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(harness.onData).not.toHaveBeenCalled();
  });

  it("sends nothing for Ctrl+Shift+C or Ctrl+Insert without a selection but keeps Ctrl+C", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    key(surface, "C", "KeyC", { ctrlKey: true, shiftKey: true });
    key(surface, "Insert", "Insert", { ctrlKey: true });
    expect(harness.onData).not.toHaveBeenCalled();
    key(surface, "c", "KeyC", { ctrlKey: true });
    key(surface, "Insert", "Insert", { ctrlKey: true, altKey: true });
    expect(harness.onData.mock.calls.map(([data]) => data)).toEqual(["\x03", "\x1b[2;7~"]);
  });

  it("sends nothing for Cmd+C on macOS without a selection", async () => {
    vi.stubGlobal("navigator", { platform: "MacIntel" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    key(surface, "c", "KeyC", { metaKey: true });
    expect(harness.onData).not.toHaveBeenCalled();
  });

  it("reports Kitty releases only for presses encoded by this surface", async () => {
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    surface.write("\x1b[>11u");

    key(surface, "a", "KeyA");
    key(surface, "a", "KeyA", {}, "keyup");
    key(surface, "Control", "ControlLeft", { ctrlKey: true });
    // App capture stops Ctrl+D before it reaches the terminal input.
    key(surface, "d", "KeyD", { ctrlKey: true }, "keydown", window);
    key(surface, "d", "KeyD", { ctrlKey: true }, "keyup");
    key(surface, "Control", "ControlLeft", {}, "keyup");

    expect(harness.onData.mock.calls.map(([data]) => data)).toEqual([
      "\x1b[97u",
      "\x1b[97;1:3u",
      "\x1b[57442;5u",
      "\x1b[57442;1:3u",
    ]);
  });

  it("reports focus transitions only while DEC 1004 is enabled", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create();
    const blur = () => surface.input.dispatchEvent(new Event("blur"));
    const reports = () => harness.onData.mock.calls.map(([data]) => data);

    surface.write("\x1b[?1004h");
    surface.focus();
    surface.focus();
    blur();
    blur();
    expect(reports()).toEqual(["\x1b[I", "\x1b[O"]);

    harness.onData.mockClear();
    surface.write("\x1b[?1004l");
    surface.focus();
    blur();
    expect(reports()).toEqual([]);
  });

  function paste(surface: GhosttyTerminalSurface, text: string) {
    surface.input.dispatchEvent(
      Object.assign(new Event("paste", { cancelable: true }), {
        clipboardData: { getData: () => text },
      }),
    );
  }

  it.each(["native", "clipboard"])("pastes once when %s arrives first", async (first) => {
    const harness = createHarness();
    const read = Promise.resolve("echo hi");
    vi.stubGlobal("navigator", {
      platform: "MacIntel",
      clipboard: { readText: () => read },
      permissions: { query: async () => ({ state: "granted" }) },
    });
    const surface = await harness.create({ beforeKey: () => true });

    key(surface, "v", "KeyV", { metaKey: true });
    if (first === "native") paste(surface, "echo hi");
    await vi.advanceTimersByTimeAsync(0);
    await read;
    if (first === "clipboard") paste(surface, "echo hi");

    expect(harness.onData.mock.calls).toEqual([["echo hi"]]);
  });

  it.each(["V keyup", "Meta keyup without V keyup"])(
    "accepts a later identical menu paste after %s",
    async (end) => {
      const harness = createHarness();
      const read = Promise.resolve("echo hi");
      vi.stubGlobal("navigator", {
        platform: "MacIntel",
        clipboard: { readText: () => read },
        permissions: { query: () => Promise.resolve({ state: "granted" }) },
      });
      const surface = await harness.create({ beforeKey: () => true });

      key(surface, "v", "KeyV", { metaKey: true });
      await vi.advanceTimersByTimeAsync(0);
      await read;
      expect(harness.onData.mock.calls).toEqual([["echo hi"]]);
      if (end === "blur") surface.input.dispatchEvent(new Event("blur"));
      else if (end === "V keyup") key(surface, "v", "KeyV", { metaKey: true }, "keyup");
      // macOS can omit V keyup while Command is held.
      else key(surface, "Meta", "MetaLeft", {}, "keyup");
      paste(surface, "echo hi");

      expect(harness.onData.mock.calls).toEqual([["echo hi"], ["echo hi"]]);
    },
  );

  it("keeps a selection through redraws until the selected text changes", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    const seed = nextTerminalAttachSeedState();
    let state = applyTerminalAttachStreamEvent(seed, {
      type: "snapshot",
      snapshot: {
        threadId: "thread",
        terminalId: "term-1",
        cwd: "/repo",
        worktreePath: null,
        status: "running",
        pid: 123,
        history: "* Working |",
        exitCode: null,
        exitSignal: null,
        label: "Terminal",
        updatedAt: "2026-10-20T00:00:00.000Z",
      },
    });
    let cursor = synchronizeTerminalSession(surface, seed, state, INITIAL_TERMINAL_OUTPUT_CURSOR);
    harness.flushFrame();
    harness.pointer("pointerdown", 5, 1);
    harness.pointer("pointermove", 85, 1);
    harness.pointer("pointerup", 85, 0);
    expect(surface.getSelection()).toBe("* Working |");

    // A TUI repaints its spinner line in place, the way Claude Code redraws.
    const redraw = (data: string) => {
      const previous = state;
      state = applyTerminalAttachStreamEvent(state, {
        type: "output",
        threadId: "thread",
        terminalId: "term-1",
        data,
      });
      cursor = synchronizeTerminalSession(surface, previous, state, cursor);
    };
    redraw("\r\x1b[2K* Working |");
    expect(surface.getSelection()).toBe("* Working |");

    redraw("\r\x1b[2K* Working /");
    expect(surface.getSelection()).toBe("");
    expect(surface.getSelectionPosition()).toBeNull();
  });

  it("keeps a drag anchored to its text when output scrolls it mid-drag", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    const rows = Array.from({ length: 10 }, (_, index) => `row ${index}`);
    surface.write(`\x1b[?1049h\x1b[H${rows.join("\r\n")}`);
    harness.flushFrame();
    harness.pointer("pointerdown", 5, 1, {}, 0, 50);
    harness.pointer("pointermove", 45, 1, {}, 0, 50);
    expect(surface.getSelection()).toBe("row 6");

    // The pointer stays over the row that output scrolls "row 8" into.
    surface.write("\r\nrow 10\r\nrow 11");
    harness.pointer("pointermove", 53, 1, {}, 0, 50);
    expect(surface.getSelection()).toBe("row 6\nrow 7\nrow 8");
  });

  it.each([
    { scenario: "missing", exists: false },
    { scenario: "file", exists: true },
    { scenario: "dragged", exists: true },
  ])(
    "validates a quick click without waiting for hover: $scenario",
    async ({ scenario, exists }) => {
      vi.stubGlobal("navigator", { platform: "Linux x86_64" });
      const harness = createHarness();
      let resolveValidation!: (exists: boolean) => void;
      const validation = new Promise<boolean>((resolve) => {
        resolveValidation = resolve;
      });
      const validateLink = vi.fn(() => validation);
      const onLinkActivate = vi.fn();
      const surface = await harness.create({
        beforeKey: () => true,
        canActivateLink: () => false,
        validateLink,
        onLinkActivate,
      });
      surface.write("src/main.ts");
      harness.flushFrame();
      surface.selectAll();
      expect(surface.getSelection()).toBe("src/main.ts");
      harness.pointer("pointerdown", 5, 1);
      expect(validateLink).toHaveBeenCalledWith("src/main.ts");
      if (scenario === "dragged") harness.pointer("pointermove", 45, 1);
      harness.pointer("pointerup", 5, 0);
      expect(onLinkActivate).not.toHaveBeenCalled();
      if (scenario === "replaced") {
        surface.write("\r\x1b[2Ksrc/other.ts");
        harness.flushFrame();
      }
      if (scenario === "superseded") harness.pointer("pointerdown", 5, 1);
      if (scenario === "hidden") {
        surface.setVisible(false);
        surface.setVisible(true);
      }
      if (scenario === "keyboard-selected")
        key(surface, "a", "KeyA", { ctrlKey: true, shiftKey: true });
      if (scenario === "selection-cleared") surface.clearSelection();
      if (scenario === "output-cleaned") surface.clearSelection({ source: "output" });
      resolveValidation(exists);
      await validation;
      expect(onLinkActivate).toHaveBeenCalledTimes(
        scenario === "file" || scenario === "output-cleaned" ? 1 : 0,
      );
      if (scenario === "missing" || scenario === "selection-cleared")
        expect(surface.getSelection()).toBe("");
      if (
        scenario === "file" ||
        scenario === "hidden" ||
        scenario === "superseded" ||
        scenario === "keyboard-selected"
      ) {
        expect(surface.getSelection()).not.toBe("");
      }
    },
  );
});
