import { assert, describe, it } from "vite-plus/test";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import {
  type KeybindingCommand,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts/keybindings";
import {
  effectiveShortcutsForCommand,
  isDiffFindShortcut,
  isRightPanelTabCycleShortcut,
  resolveShortcutCommand,
  type ShortcutEventLike,
} from "./keybindings";

function event(overrides: Partial<ShortcutEventLike> = {}): ShortcutEventLike {
  return {
    key: "j",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...overrides,
  };
}

function modShortcut(
  key: string,
  overrides: Partial<Omit<KeybindingShortcut, "key">> = {},
): KeybindingShortcut {
  return {
    key,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    modKey: true,
    ...overrides,
  };
}

function whenIdentifier(name: string): KeybindingWhenNode {
  return { type: "identifier", name };
}

function whenNot(node: KeybindingWhenNode): KeybindingWhenNode {
  return { type: "not", node };
}

function whenAnd(left: KeybindingWhenNode, right: KeybindingWhenNode): KeybindingWhenNode {
  return { type: "and", left, right };
}

interface TestBinding {
  shortcut: KeybindingShortcut;
  command: KeybindingCommand;
  whenAst?: KeybindingWhenNode;
}

function compile(bindings: TestBinding[]): ResolvedKeybindingsConfig {
  return bindings.map((binding) => ({
    command: binding.command,
    shortcut: binding.shortcut,
    ...(binding.whenAst ? { whenAst: binding.whenAst } : {}),
  }));
}

const DEFAULT_BINDINGS = compile([
  { shortcut: modShortcut("b"), command: "sidebar.toggle" },
  { shortcut: modShortcut("j"), command: "terminal.toggle" },
  { shortcut: modShortcut("b", { altKey: true }), command: "rightPanel.toggle" },
  {
    shortcut: modShortcut("d"),
    command: "terminal.split",
    whenAst: whenIdentifier("terminalFocus"),
  },
  {
    shortcut: modShortcut("d", { shiftKey: true }),
    command: "terminal.splitVertical",
    whenAst: whenIdentifier("terminalFocus"),
  },
  {
    shortcut: modShortcut("n"),
    command: "terminal.new",
    whenAst: whenIdentifier("terminalFocus"),
  },
  {
    shortcut: modShortcut("w"),
    command: "terminal.close",
    whenAst: whenIdentifier("terminalFocus"),
  },
  {
    shortcut: modShortcut("w"),
    command: "rightPanel.close",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  {
    shortcut: modShortcut("d"),
    command: "diff.toggle",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  {
    shortcut: modShortcut("k"),
    command: "commandPalette.toggle",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  {
    shortcut: modShortcut("p"),
    command: "filePicker.toggle",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  {
    shortcut: modShortcut("f", { shiftKey: true }),
    command: "projectSearch.toggle",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  {
    shortcut: modShortcut("t", { altKey: true, shiftKey: true }),
    command: "themeEditor.toggle",
  },
  {
    shortcut: modShortcut("f"),
    command: "chat.find",
    whenAst: whenAnd(
      whenNot(whenIdentifier("terminalFocus")),
      whenNot(whenIdentifier("previewFocus")),
    ),
  },
  {
    shortcut: modShortcut("m", { shiftKey: true }),
    command: "modelPicker.toggle",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  { shortcut: modShortcut("o", { shiftKey: true }), command: "chat.new" },
  { shortcut: modShortcut("n", { shiftKey: true }), command: "chat.newLocal" },
  { shortcut: modShortcut("o"), command: "editor.openFavorite" },
  { shortcut: modShortcut("[", { shiftKey: true }), command: "thread.previous" },
  { shortcut: modShortcut("]", { shiftKey: true }), command: "thread.next" },
  {
    shortcut: modShortcut("c", { shiftKey: true }),
    command: "thread.copyReference",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  {
    shortcut: modShortcut("s", { shiftKey: true }),
    command: "thread.settle",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  { shortcut: modShortcut("1"), command: "thread.jump.1" },
  { shortcut: modShortcut("2"), command: "thread.jump.2" },
  { shortcut: modShortcut("3"), command: "thread.jump.3" },
  {
    shortcut: modShortcut("1"),
    command: "modelPicker.jump.1",
    whenAst: whenIdentifier("modelPickerOpen"),
  },
  {
    shortcut: modShortcut("2"),
    command: "modelPicker.jump.2",
    whenAst: whenIdentifier("modelPickerOpen"),
  },
  {
    shortcut: modShortcut("3"),
    command: "modelPicker.jump.3",
    whenAst: whenIdentifier("modelPickerOpen"),
  },
]);

describe("effectiveShortcutsForCommand", () => {
  it("passes only effective preview shortcuts to the desktop bridge", () => {
    const reopen = modShortcut("t", { shiftKey: true });
    const second = modShortcut("y", { shiftKey: true });
    const keybindings = compile([
      { shortcut: reopen, command: "view.reopenClosed" },
      {
        shortcut: second,
        command: "view.reopenClosed",
        whenAst: whenIdentifier("previewFocus"),
      },
      {
        shortcut: reopen,
        command: "preview.toggle",
        whenAst: whenIdentifier("previewFocus"),
      },
    ]);
    assert.deepEqual(
      effectiveShortcutsForCommand(keybindings, "view.reopenClosed", {
        platform: "MacIntel",
        context: { previewFocus: true, previewOpen: true },
      }),
      [second],
    );
    assert.deepEqual(
      effectiveShortcutsForCommand(keybindings, "view.reopenClosed", {
        platform: "MacIntel",
        context: { previewFocus: false },
      }),
      [reopen],
    );
  });
});

describe("diff find shortcut", () => {
  it("claims mod+f only while a diff viewer has the keyboard", () => {
    const find = event({ key: "f", metaKey: true });
    const options = { platform: "MacIntel" } as const;
    assert.isTrue(
      isDiffFindShortcut(find, DEFAULT_RESOLVED_KEYBINDINGS, {
        ...options,
        context: { diffFocus: true },
      }),
    );
    assert.isFalse(isDiffFindShortcut(find, DEFAULT_RESOLVED_KEYBINDINGS, options));
  });
});

describe("settle thread shortcut", () => {
  it("does not intercept the terminal", () => {
    assert.isNull(
      resolveShortcutCommand(event({ key: "s", ctrlKey: true, shiftKey: true }), DEFAULT_BINDINGS, {
        platform: "Win32",
        context: { terminalFocus: true },
      }),
    );
  });
});

describe("resolveShortcutCommand", () => {
  it.each(["shift+İ", "shift+'"])("keeps %s ahead of the dotted-I fallback", (key) => {
    const input = event({ key: "İ", code: "Quote", shiftKey: true });
    const competing = { key, command: "rightPanel.toggle" } as const;
    const fallback = { key: "shift+i", command: "sidebar.toggle" } as const;
    const options = { platform: "Linux" };
    assert.strictEqual(
      resolveShortcutCommand(
        input,
        compileResolvedKeybindingsConfig([competing, fallback]),
        options,
      ),
      "rightPanel.toggle",
    );
    assert.strictEqual(
      resolveShortcutCommand(input, compileResolvedKeybindingsConfig([fallback]), options),
      "sidebar.toggle",
    );
  });

  it.each(["constructor", "!constructor"])(
    "treats inherited object properties in when-condition %s as unset",
    (when) => {
      const keybindings = compileResolvedKeybindingsConfig([
        { key: "mod+j", command: "terminal.toggle", when },
      ]);
      assert.strictEqual(
        resolveShortcutCommand(event({ code: "KeyJ", ctrlKey: true }), keybindings, {
          platform: "Linux",
        }),
        when.startsWith("!") ? "terminal.toggle" : null,
      );
    },
  );

  it("routes mod+w to the terminal while focused and to the right panel otherwise", () => {
    const closeEvent = event({ key: "w", metaKey: true });
    assert.strictEqual(
      resolveShortcutCommand(closeEvent, DEFAULT_BINDINGS, {
        platform: "MacIntel",
        context: { terminalFocus: true },
      }),
      "terminal.close",
    );
    assert.strictEqual(
      resolveShortcutCommand(closeEvent, DEFAULT_BINDINGS, {
        platform: "MacIntel",
        context: { terminalFocus: false },
      }),
      "rightPanel.close",
    );
  });

  it("maximizes the right panel with mod+alt+e by default", () => {
    // macOS reports Option+E as the dead key "´", so the physical key decides.
    const mac = event({ key: "´", code: "KeyE", metaKey: true, altKey: true });
    const linux = event({ key: "e", code: "KeyE", ctrlKey: true, altKey: true });
    assert.strictEqual(
      resolveShortcutCommand(mac, DEFAULT_RESOLVED_KEYBINDINGS, { platform: "MacIntel" }),
      "rightPanel.toggleMaximized",
    );
    assert.strictEqual(
      resolveShortcutCommand(linux, DEFAULT_RESOLVED_KEYBINDINGS, { platform: "Linux" }),
      "rightPanel.toggleMaximized",
    );
  });

  it("uses terminal cycling shortcuts without changing bracket history shortcuts", () => {
    const back = event({ key: "[", code: "BracketLeft", metaKey: true });
    const forward = event({ key: "]", code: "BracketRight", ctrlKey: true });
    assert.strictEqual(
      resolveShortcutCommand(back, DEFAULT_RESOLVED_KEYBINDINGS, { platform: "MacIntel" }),
      "navigation.back",
    );
    assert.strictEqual(
      resolveShortcutCommand(forward, DEFAULT_RESOLVED_KEYBINDINGS, { platform: "Linux" }),
      "navigation.forward",
    );
    for (const platform of ["MacIntel", "Win32", "Linux"]) {
      const mac = platform === "MacIntel";
      for (const [key, shiftedKey, code, direction] of [
        ["[", "{", "BracketLeft", "previous"],
        ["]", "}", "BracketRight", "next"],
      ] as const) {
        const shortcut = event({
          key: mac ? shiftedKey : key,
          code,
          metaKey: mac,
          ctrlKey: !mac,
          altKey: !mac,
          shiftKey: mac,
        });
        assert.strictEqual(
          resolveShortcutCommand(shortcut, DEFAULT_RESOLVED_KEYBINDINGS, {
            platform,
            context: { terminalFocus: true },
          }),
          `terminal.${direction}`,
        );
        if (mac) {
          assert.strictEqual(
            resolveShortcutCommand(shortcut, DEFAULT_RESOLVED_KEYBINDINGS, {
              platform,
              context: { terminalFocus: false },
            }),
            `thread.${direction}`,
          );
        }
      }
      if (mac) {
        for (const key of ["[", "]"]) {
          const command = resolveShortcutCommand(
            event({ key, metaKey: true }),
            DEFAULT_RESOLVED_KEYBINDINGS,
            {
              platform,
              context: { terminalFocus: true },
            },
          );
          assert.notStrictEqual(command, "terminal.previous");
          assert.notStrictEqual(command, "terminal.next");
        }
      }
      assert.isNull(
        resolveShortcutCommand(event({ key: "[", ctrlKey: true }), DEFAULT_RESOLVED_KEYBINDINGS, {
          platform,
          context: { terminalFocus: true },
        }),
      );
    }
  });

  it("routes Ctrl+Tab to right-panel tab cycling with and without Shift", () => {
    for (const platform of ["MacIntel", "Win32", "Linux"]) {
      assert.strictEqual(
        resolveShortcutCommand(
          event({ key: "Tab", code: "Tab", ctrlKey: true }),
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform },
        ),
        "rightPanel.nextTab",
      );
      assert.strictEqual(
        resolveShortcutCommand(
          event({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true }),
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform },
        ),
        "rightPanel.previousTab",
      );
      // The chords stay panel cycling even while a terminal owns focus.
      assert.strictEqual(
        resolveShortcutCommand(
          event({ key: "Tab", code: "Tab", ctrlKey: true }),
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform, context: { terminalFocus: true } },
        ),
        "rightPanel.nextTab",
      );
    }
  });

  it("lets the terminal key handler pass Ctrl+Tab through instead of sending it to the shell", () => {
    const options = { platform: "MacIntel", context: { terminalFocus: true, terminalOpen: true } };
    assert.isTrue(
      isRightPanelTabCycleShortcut(
        event({ key: "Tab", code: "Tab", ctrlKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        options,
      ),
    );
    assert.isTrue(
      isRightPanelTabCycleShortcut(
        event({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        options,
      ),
    );
    assert.isFalse(
      isRightPanelTabCycleShortcut(
        event({ key: "Tab", code: "Tab" }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        options,
      ),
    );
    assert.isFalse(
      isRightPanelTabCycleShortcut(
        event({ key: "b", code: "KeyB", ctrlKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        options,
      ),
    );
  });

  it("matches punctuation shortcuts by physical key across keyboard layouts", () => {
    const keybindings = compile([
      { shortcut: modShortcut("'", { shiftKey: true }), command: "diff.toggle" },
    ]);

    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "@", code: "Quote", metaKey: true, shiftKey: true }),
        keybindings,
        { platform: "MacIntel" },
      ),
      "diff.toggle",
    );
    assert.isNull(
      resolveShortcutCommand(
        event({ key: '"', code: "Digit2", metaKey: true, shiftKey: true }),
        keybindings,
        { platform: "MacIntel" },
      ),
    );
  });

  it("matches Option-modified letters using the physical key code on macOS", () => {
    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "∫", code: "KeyB", metaKey: true, altKey: true }),
        DEFAULT_BINDINGS,
        { platform: "MacIntel" },
      ),
      "rightPanel.toggle",
    );
  });

  it("matches non-Latin layout letters using the physical key code", () => {
    const keybindings = compile([{ shortcut: modShortcut("d"), command: "diff.toggle" }]);

    assert.strictEqual(
      resolveShortcutCommand(event({ key: "в", code: "KeyD", metaKey: true }), keybindings, {
        platform: "MacIntel",
      }),
      "diff.toggle",
    );
  });

  it("ignores the physical key code when the layout types a different Latin letter", () => {
    const keybindings = compile([{ shortcut: modShortcut("d"), command: "diff.toggle" }]);

    assert.isNull(
      resolveShortcutCommand(event({ key: "a", code: "KeyD", metaKey: true }), keybindings, {
        platform: "MacIntel",
      }),
    );
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "d", code: "KeyL", metaKey: true }), keybindings, {
        platform: "MacIntel",
      }),
      "diff.toggle",
    );
  });
});
