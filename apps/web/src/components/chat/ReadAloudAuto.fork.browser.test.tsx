import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { READ_ALOUD_AUTO_STORAGE_KEY } from "@t3tools/client-runtime/read-aloud-auto";
import { splitMarkdownStreamBlocks } from "@t3tools/shared/markdownStreamBlocks";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import {
  writeAutoConsent,
  writeAutoPreference,
  writeAutoThreadOverride,
} from "../../speech/readAloudAutoStorage.fork";
import { emitManualReadAloudAction } from "../../speech/readAloudManualEvents.fork";
import { ReadAloudAutoConsentDialog } from "../settings/ReadAloudAutoConsentDialog.fork";
import { ReadAloudAutoBar } from "./ReadAloudAutoBar.fork";
import { useReadAloudAuto } from "./useReadAloudAuto.fork";

const entitiesState = vi.hoisted(() => ({
  items: [] as Array<{
    item: { id: string; type: string; messageId: string; status: string };
  }>,
  text: null as string | null,
  textArgs: [] as Array<string | undefined>,
}));
const controllerState = vi.hoisted(() => ({
  snapshot: { id: null as string | null, status: "idle" as string },
  listeners: new Set<() => void>(),
  starts: [] as Array<{ id: string; markdown: string; from: number }>,
  stops: 0,
  primes: 0,
  failNextStart: false,
}));
const settingsState = vi.hoisted(() => ({
  current: { provider: "mistral", environmentId: "env-1", model: "m", voice: "v" },
}));

vi.mock("../../state/entities", () => ({
  useTimelineVisibleTurnItems: () => entitiesState.items,
  useAssistantMessageText: (_ref: unknown, itemId: string | undefined) => {
    entitiesState.textArgs.push(itemId);
    return itemId === undefined ? null : entitiesState.text;
  },
}));
vi.mock("../../speech/readAloud", () => ({
  primeAudio: () => {
    controllerState.primes += 1;
  },
  readAloudController: {
    getSnapshot: () => controllerState.snapshot,
    subscribe: (listener: () => void) => {
      controllerState.listeners.add(listener);
      return () => {
        controllerState.listeners.delete(listener);
      };
    },
    start: (id: string, markdown: string, _settings: unknown, from?: number) => {
      if (controllerState.failNextStart) {
        // Silent rejection: no state publish, no recording — the worst case for banner publishing.
        controllerState.failNextStart = false;
        return Promise.reject(new Error("autoplay blocked"));
      }
      controllerState.starts.push({ id, markdown, from: from ?? 0 });
      controllerState.snapshot = { id, status: "playing" };
      for (const listener of controllerState.listeners) listener();
      return Promise.resolve();
    },
    stop: () => {
      controllerState.stops += 1;
      controllerState.snapshot = { id: null, status: "idle" };
      for (const listener of controllerState.listeners) listener();
    },
  },
}));
vi.mock("../../speech/readAloudSettings.fork", () => ({
  useSpeechReadAloudSettings: () => settingsState.current,
}));

const threadRef = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
};
const KEY = "env-1:thread-1:msg-1";
const CONSENT_STORAGE_KEY = `${READ_ALOUD_AUTO_STORAGE_KEY}:consent`;

const harnessProps: { onRequestComposerFocus: () => void } = {
  onRequestComposerFocus: () => {},
};

function Harness() {
  useReadAloudAuto(threadRef);
  return <ReadAloudAutoBar onRequestComposerFocus={harnessProps.onRequestComposerFocus} />;
}

type Screen = Awaited<ReturnType<typeof render>>;

const assistantItems = (status: string) => [
  { item: { id: "item-1", type: "assistant_message", messageId: "msg-1", status } },
];

const setStream = async (screen: Screen, text: string, status = "running") => {
  entitiesState.items = assistantItems(status);
  entitiesState.text = text;
  await screen.rerender(<Harness />);
};

const publishController = (id: string | null, status: string) => {
  controllerState.snapshot = { id, status };
  for (const listener of controllerState.listeners) listener();
};

/** Genuine completion: playing -> idle, dispatched after a microtask. */
const controllerIdle = () =>
  act(async () => {
    publishController(null, "idle");
    await Promise.resolve();
  });

/** Autoplay block: the controller's real release()-then-catch publish sequence. */
const controllerError = (key: string) =>
  act(async () => {
    publishController(null, "idle");
    publishController(key, "error");
    await Promise.resolve();
  });

const enableAuto = (consent: boolean) => {
  writeAutoPreference(true);
  if (consent) {
    writeAutoConsent({ provider: "mistral", environmentId: "env-1", mode: "auto" });
  }
};

const TEXT_A = "Alpha beta.\n\nGamma delta";
const TEXT_B = "Alpha beta.\n\nGamma delta.\n\nEpsilon zeta";
const TEXT_C = "Alpha beta.\n\nGamma delta.\n\nEpsilon zeta.\n\nEta theta";
const finishedLength = (text: string) => splitMarkdownStreamBlocks(text)?.finishedLength ?? -1;

const resetState = () => {
  localStorage.clear();
  entitiesState.items = [];
  entitiesState.text = null;
  entitiesState.textArgs = [];
  controllerState.snapshot = { id: null, status: "idle" };
  controllerState.starts = [];
  controllerState.stops = 0;
  controllerState.primes = 0;
  controllerState.failNextStart = false;
  harnessProps.onRequestComposerFocus = () => {};
};

describe("automatic read-aloud coordinator (browser wiring)", () => {
  it("flag off: no narration and no live-text subscription", async () => {
    resetState();
    entitiesState.items = assistantItems("running");
    entitiesState.text = TEXT_A;
    await using screen = await render(<Harness />);
    await setStream(screen, TEXT_B);
    expect(controllerState.starts).toHaveLength(0);
    expect(entitiesState.textArgs.length).toBeGreaterThan(0);
    expect(entitiesState.textArgs.every((arg) => arg === undefined)).toBe(true);
  });

  it("hosted consent missing: preference on but no consent narrates nothing; consent unlocks the continuation", async () => {
    resetState();
    enableAuto(false);
    entitiesState.items = assistantItems("running");
    entitiesState.text = "";
    await using screen = await render(<Harness />);
    await setStream(screen, TEXT_A);
    expect(controllerState.starts).toHaveLength(0);

    await act(async () => {
      writeAutoConsent({ provider: "mistral", environmentId: "env-1", mode: "auto" });
      window.dispatchEvent(new StorageEvent("storage", { key: CONSENT_STORAGE_KEY }));
    });
    await screen.rerender(<Harness />); // consent now active: seeds the current text as baseline
    await setStream(screen, TEXT_B);
    expect(controllerState.starts).toHaveLength(1);
    expect(controllerState.starts[0]!.id).toBe(KEY);
    expect(controllerState.starts[0]!.from).toBe(finishedLength(TEXT_A)); // backlog baselined, continuation narrates
  });

  it("streaming narration starts block-aligned through the real coordinator", async () => {
    resetState();
    enableAuto(true);
    entitiesState.items = assistantItems("running");
    entitiesState.text = "";
    await using screen = await render(<Harness />);
    await setStream(screen, TEXT_A);
    expect(controllerState.starts.map((start) => start.from)).toEqual([0]);
    expect(controllerState.starts[0]!.id).toBe(KEY);

    await controllerIdle();
    await setStream(screen, TEXT_B);
    expect(controllerState.starts.map((start) => start.from)).toEqual([0, finishedLength(TEXT_A)]);
  });

  it("manual reading blocks auto start, manual end releases it, manual Read stops auto playback", async () => {
    resetState();
    enableAuto(true);
    entitiesState.items = assistantItems("running");
    entitiesState.text = "";
    await using screen = await render(<Harness />);
    await act(async () => {
      publishController("manual-msg", "playing");
    });
    await setStream(screen, TEXT_A);
    expect(controllerState.starts).toHaveLength(0); // manual reading wins

    await controllerIdle(); // the manual reading ends
    expect(controllerState.starts).toHaveLength(1); // pending auto work released

    await act(async () => {
      emitManualReadAloudAction({ kind: "read", readAloudId: KEY, stopPlayback: true });
      await Promise.resolve();
    });
    expect(controllerState.stops).toBe(1); // auto playback stopped before the manual toggle
    await setStream(screen, TEXT_B);
    expect(controllerState.starts).toHaveLength(1); // seen: no auto restart
  });

  it("autoplay block shows the banner; Allow audio re-speaks from the frontier; Stop clears it", async () => {
    resetState();
    enableAuto(true);
    const focusComposer = vi.fn();
    harnessProps.onRequestComposerFocus = focusComposer;
    entitiesState.items = assistantItems("running");
    entitiesState.text = "";
    await using screen = await render(<Harness />);
    await setStream(screen, TEXT_A);
    await controllerIdle();
    await setStream(screen, TEXT_B); // block 2 in flight, frontier at finishedLength(TEXT_A)
    expect(controllerState.starts).toHaveLength(2);

    await controllerError(KEY);
    const allowButton = screen.getByRole("button", { name: "Allow audio" });
    await expect.element(allowButton).toBeVisible();

    await allowButton.click();
    expect(controllerState.primes).toBe(1); // user gesture primes the shared element first
    expect(controllerState.starts).toHaveLength(3);
    expect(controllerState.starts[2]!.from).toBe(finishedLength(TEXT_A)); // re-speak from frontier
    await expect
      .element(screen.getByRole("button", { name: "Allow audio" }))
      .not.toBeInTheDocument();

    await controllerError(KEY);
    await expect.element(screen.getByRole("button", { name: "Allow audio" })).toBeVisible();
    await screen.getByRole("button", { name: "Stop" }).click();
    expect(focusComposer).toHaveBeenCalled();
    await expect
      .element(screen.getByRole("button", { name: "Allow audio" }))
      .not.toBeInTheDocument();
    await setStream(screen, TEXT_C);
    expect(controllerState.starts).toHaveLength(3); // pending work cleared, identity seen
  });

  it("start failure latches and shows the banner without waiting for more deltas", async () => {
    resetState();
    enableAuto(true);
    entitiesState.items = assistantItems("running");
    entitiesState.text = "";
    await using screen = await render(<Harness />);
    controllerState.failNextStart = true;
    await setStream(screen, TEXT_A); // the only delta: start rejects, no further deltas come
    await act(async () => {
      await Promise.resolve();
    });
    expect(controllerState.starts).toHaveLength(0);
    await expect.element(screen.getByRole("button", { name: "Allow audio" })).toBeVisible();

    await screen.getByRole("button", { name: "Allow audio" }).click(); // gesture: retry succeeds
    expect(controllerState.starts).toHaveLength(1);
    expect(controllerState.starts[0]!.from).toBe(0);
  });

  it("fresh answer first observed completed narrates from 0 instead of baselining", async () => {
    resetState();
    enableAuto(true);
    entitiesState.items = [];
    entitiesState.text = null;
    await using screen = await render(<Harness />); // mount with no target
    entitiesState.items = assistantItems("completed");
    entitiesState.text = TEXT_A;
    await screen.rerender(<Harness />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(controllerState.starts.length).toBeGreaterThan(0);
    expect(controllerState.starts[0]!.from).toBe(0);
    await controllerIdle();
    expect(controllerState.starts.map((start) => start.from)).toEqual([0, finishedLength(TEXT_A)]);
  });

  it("idle bar adds no child to the banner column (live region is portaled)", async () => {
    resetState();
    enableAuto(true);
    entitiesState.items = assistantItems("running");
    entitiesState.text = "";
    await using screen = await render(<Harness />);
    // Regression: an inline live region took :last-child from the context meter, which then kept
    // its negative tuck margin and got clipped by the composer surface.
    expect(screen.container.querySelector('[role="status"]')).toBeNull();
    expect(document.body.querySelector('[role="status"]')).not.toBeNull();
  });

  it("per-thread override off mutes the thread while the global toggle is on", async () => {
    resetState();
    enableAuto(true);
    writeAutoThreadOverride("env-1:thread-1", false);
    entitiesState.items = assistantItems("running");
    entitiesState.text = "";
    await using screen = await render(<Harness />);
    await setStream(screen, TEXT_A);
    expect(controllerState.starts).toHaveLength(0);
  });

  it("per-thread override on narrates while the global toggle is off", async () => {
    resetState();
    writeAutoConsent({ provider: "mistral", environmentId: "env-1", mode: "auto" });
    writeAutoThreadOverride("env-1:thread-1", true);
    entitiesState.items = assistantItems("running");
    entitiesState.text = "";
    await using screen = await render(<Harness />);
    await setStream(screen, TEXT_A);
    expect(controllerState.starts.length).toBeGreaterThan(0);
    expect(controllerState.starts[0]!.from).toBe(0);
  });

  it("clearing the override falls back to the global toggle without narrating backlog", async () => {
    resetState();
    enableAuto(true);
    writeAutoThreadOverride("env-1:thread-1", false);
    entitiesState.items = assistantItems("running");
    entitiesState.text = "";
    await using screen = await render(<Harness />);
    await setStream(screen, TEXT_A);
    expect(controllerState.starts).toHaveLength(0);
    await act(async () => {
      writeAutoThreadOverride("env-1:thread-1", null);
    });
    await setStream(screen, TEXT_B);
    expect(controllerState.starts).toHaveLength(1);
    expect(controllerState.starts[0]!.from).toBe(finishedLength(TEXT_A));
  });

  it("consent dialog: cost copy and both actions", async () => {
    resetState();
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    await using _screen = await render(
      <ReadAloudAutoConsentDialog
        open
        providerName="Mistral"
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );
    await expect
      .element(page.getByText(/Read replies aloud automatically with Mistral/))
      .toBeVisible();
    await expect.element(page.getByText(/additional requests/)).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();
    expect(onCancel).toHaveBeenCalled();
    await page.getByRole("button", { name: "Enable automatic read-aloud" }).click();
    expect(onConfirm).toHaveBeenCalled();
  });
});
