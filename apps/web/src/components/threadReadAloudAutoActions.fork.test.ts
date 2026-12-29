import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import {
  readAutoThreadOverride,
  writeAutoConsent,
  writeAutoThreadOverride,
} from "../speech/readAloudAutoStorage.fork";
import { readLocalStorageValue } from "../hooks/useLocalStorage";
import { READ_ALOUD_AUTO_STORAGE_KEY } from "@t3tools/client-runtime/read-aloud-auto";
import * as Schema from "effect/Schema";

// main-fork no longer exports readAutoConsent; read the key directly in tests.
const readAutoConsent = () =>
  readLocalStorageValue(
    `${READ_ALOUD_AUTO_STORAGE_KEY}:consent`,
    null,
    Schema.NullOr(Schema.String),
  );
import { buildThreadActionMenuItems, type ThreadActionMenuState } from "./threadActionMenu.logic";
import {
  readThreadReadAloudAutoMenuState,
  runReadAloudAutoMenuAction,
  type ThreadReadAloudAutoMenuState,
} from "./threadReadAloudAutoActions.fork";

// Per-thread auto read-aloud menu cases, kept out of upstream test files (fork convention).

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  projectFilter: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

const menu = (readAloudAuto: ThreadActionMenuState["readAloudAuto"]) =>
  buildThreadActionMenuItems({ ...baseState, readAloudAuto }).filter((item) =>
    item.id.startsWith("read-aloud-auto"),
  );

const state = (
  overrides: Partial<ThreadReadAloudAutoMenuState> = {},
): ThreadReadAloudAutoMenuState => ({
  supported: true,
  globalEnabled: true,
  override: null,
  effectiveEnabled: true,
  provider: "mistral",
  environmentId: "env-1",
  consented: true,
  ...overrides,
});

describe("buildThreadActionMenuItems read-aloud-auto entries", () => {
  it("omits the entry when no state is provided", () => {
    expect(menu(undefined)).toEqual([]);
  });

  it("follows the global setting with the global child checked", () => {
    const items = menu(state({ globalEnabled: true }));
    expect(items).toHaveLength(1);
    const parent = items[0]!;
    expect(parent.label).toBe("Automatic read-aloud");
    expect(parent.detail).toBe("Following the global setting (on)");
    expect(parent.disabled).toBe(false);
    const children = parent.children ?? [];
    expect(children.map((child) => child.id)).toEqual([
      "read-aloud-auto:global",
      "read-aloud-auto:on",
      "read-aloud-auto:off",
    ]);
    expect(children[0]!.checked).toBe(true);
    expect(children[0]!.detail).toBe("Currently on");
    expect(children[1]!.checked).toBe(false);
    expect(children[2]!.checked).toBe(false);
  });

  it("checks the on or off child when an override exists", () => {
    const on = menu(state({ globalEnabled: false, override: true, effectiveEnabled: true }));
    expect(on[0]!.detail).toBe("On for this thread");
    expect(on[0]!.children?.[1]?.checked).toBe(true);
    const off = menu(state({ globalEnabled: true, override: false, effectiveEnabled: false }));
    expect(off[0]!.detail).toBe("Off for this thread");
    expect(off[0]!.children?.[2]?.checked).toBe(true);
  });

  it("disables the entry with a hint when the provider is off", () => {
    const items = menu(state({ supported: false, provider: "off" }));
    expect(items[0]!.disabled).toBe(true);
    expect(items[0]!.detail).toBe("Choose a read-aloud provider in Settings first");
    expect(items[0]!.children?.every((child) => child.disabled === true)).toBe(true);
  });

  it("shows a consent hint when hosted consent is missing", () => {
    const items = menu(state({ consented: false }));
    expect(items[0]!.detail).toBe("Hosted consent required");
    expect(items[0]!.disabled).toBe(false);
  });
});

const threadRef = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
};
const threadKey = "env-1:thread-1";
const confirmYes = async () => true;

const hostedState = (consented: boolean): ThreadReadAloudAutoMenuState =>
  state({ globalEnabled: false, effectiveEnabled: false, consented });

describe("runReadAloudAutoMenuAction", () => {
  it("writes and clears the per-thread override", async () => {
    await runReadAloudAutoMenuAction(
      "read-aloud-auto:on",
      threadRef,
      undefined,
      confirmYes,
      mSource,
    );
    expect(readAutoThreadOverride(threadKey)).toBe(true);
    await runReadAloudAutoMenuAction(
      "read-aloud-auto:off",
      threadRef,
      undefined,
      confirmYes,
      mSource,
    );
    expect(readAutoThreadOverride(threadKey)).toBe(false);
    await runReadAloudAutoMenuAction(
      "read-aloud-auto:global",
      threadRef,
      undefined,
      confirmYes,
      mSource,
    );
    expect(readAutoThreadOverride(threadKey)).toBeNull();
  });

  it("ignores null thread refs and unrelated actions", async () => {
    await runReadAloudAutoMenuAction("read-aloud-auto:on", null, undefined, confirmYes, mSource);
    expect(readAutoThreadOverride(threadKey)).toBeNull();
    await runReadAloudAutoMenuAction("rename", threadRef, undefined, confirmYes, mSource);
    expect(readAutoThreadOverride(threadKey)).toBeNull();
  });

  it("prompts for hosted consent and writes consent + override on grant", async () => {
    let asked = 0;
    const confirm = async (message: string) => {
      asked += 1;
      expect(message).toContain("Read replies aloud automatically with mistral?");
      expect(message).toContain("sends unfinished reply text to mistral");
      return true;
    };
    await runReadAloudAutoMenuAction(
      "read-aloud-auto:on",
      threadRef,
      hostedState(false),
      confirm,
      mSource,
    );
    expect(asked).toBe(1);
    expect(readAutoConsent()).toBe("mistral:env-1:auto");
    expect(readAutoThreadOverride(threadKey)).toBe(true);
    writeAutoConsent(null);
    writeAutoThreadOverride(threadKey, null);
  });

  it("writes neither consent nor override when the prompt is declined", async () => {
    const confirm = async () => false;
    await runReadAloudAutoMenuAction(
      "read-aloud-auto:on",
      threadRef,
      hostedState(false),
      confirm,
      mSource,
    );
    expect(readAutoConsent()).toBeNull();
    expect(readAutoThreadOverride(threadKey)).toBeNull();
  });

  it("skips the prompt when consent already matches", async () => {
    writeAutoConsent({ provider: "mistral", environmentId: "env-1", mode: "auto" });
    let asked = 0;
    const confirm = async () => {
      asked += 1;
      return true;
    };
    await runReadAloudAutoMenuAction(
      "read-aloud-auto:on",
      threadRef,
      hostedState(true),
      confirm,
      mSource,
    );
    expect(asked).toBe(0);
    expect(readAutoThreadOverride(threadKey)).toBe(true);
    writeAutoConsent(null);
    writeAutoThreadOverride(threadKey, null);
  });

  it("never prompts for local providers or off/global actions", async () => {
    let asked = 0;
    const confirm = async () => {
      asked += 1;
      return true;
    };
    const systemState = { ...hostedState(false), provider: "system" as const, consented: true };
    await runReadAloudAutoMenuAction(
      "read-aloud-auto:on",
      threadRef,
      systemState,
      confirm,
      mSource,
    );
    await runReadAloudAutoMenuAction(
      "read-aloud-auto:off",
      threadRef,
      hostedState(false),
      confirm,
      mSource,
    );
    await runReadAloudAutoMenuAction(
      "read-aloud-auto:global",
      threadRef,
      hostedState(false),
      confirm,
      mSource,
    );
    expect(asked).toBe(0);
    writeAutoThreadOverride(threadKey, null);
  });
});

describe("readThreadReadAloudAutoMenuState", () => {
  it("reads global, override and effective state imperatively", async () => {
    const before = readThreadReadAloudAutoMenuState(threadRef, undefined);
    expect(before.override).toBeNull();
    expect(before.effectiveEnabled).toBe(before.globalEnabled);
    await runReadAloudAutoMenuAction(
      "read-aloud-auto:on",
      threadRef,
      undefined,
      confirmYes,
      mSource,
    );
    const after = readThreadReadAloudAutoMenuState(threadRef, undefined);
    expect(after.override).toBe(true);
    expect(after.effectiveEnabled).toBe(true);
    await runReadAloudAutoMenuAction(
      "read-aloud-auto:global",
      threadRef,
      undefined,
      confirmYes,
      mSource,
    );
  });
});
