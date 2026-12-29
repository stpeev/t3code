import { describe, expect, it } from "vite-plus/test";
import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import { splitMarkdownStreamBlocks } from "@t3tools/shared/markdownStreamBlocks";

import type { ReadAloudState } from "./readAloud.ts";
import {
  autoConsentKey,
  autoConsentMatches,
  autoRunStatusFromItemStatus,
  requiresHostedConsent,
  type AutoStreamIdentity,
} from "./readAloudAuto.fork.ts";
import {
  createAutoControllerTransitionDispatcher,
  createAutoStreamingFeeder,
  type AutoPlayback,
} from "./readAloudAutoStreaming.fork.ts";

/** Scenario experiments: each replicates a condition the change addresses and verifies it under
 * the same setup, driving the real feeder, dispatcher and consent helpers with a faithful mock. */

const identity: AutoStreamIdentity = { threadId: "thread-1", messageId: "msg-1" };
const KEY = "thread-1:msg-1";

class ScenarioPlayback implements AutoPlayback {
  readonly starts: { key: string; markdown: string; from: number }[] = [];
  stops = 0;
  status: "idle" | "playing" | "paused" | "error" = "idle";
  activeKey: string | null = null;
  errorId: string | null = null;
  isIdle(): boolean {
    return this.status === "idle" && this.errorId === null;
  }
  canStart(key: string): boolean {
    if (this.status === "paused") return false; // a manual pause blocks auto start
    if (this.status === "playing") return this.activeKey === key; // manual reading of another message blocks
    if (this.status === "error") return this.errorId === key;
    return true;
  }
  start(key: string, markdown: string, from: number): void {
    this.starts.push({ key, markdown, from });
    this.status = "playing";
    this.activeKey = key;
    this.errorId = null;
  }
  stop(): void {
    this.stops += 1;
    this.status = "idle";
    this.activeKey = null;
    this.errorId = null;
  }
  simulateIdle(): void {
    this.status = "idle";
    this.activeKey = null;
    this.errorId = null;
  }
  simulateError(key: string): void {
    this.status = "error";
    this.errorId = key;
  }
  manualStart(key = "manual-msg"): void {
    this.status = "playing";
    this.activeKey = key;
  }
  manualPause(): void {
    this.status = "paused";
  }
}

const setup = () => {
  const playback = new ScenarioPlayback();
  const feeder = createAutoStreamingFeeder(playback);
  const dispatcher = createAutoControllerTransitionDispatcher((event) =>
    feeder.handle({ type: event }),
  );
  return { playback, feeder, dispatcher };
};

type Feeder = ReturnType<typeof createAutoStreamingFeeder>;
const delta = (feeder: Feeder, text: string, runStatus: OrchestrationV2RunStatus = "running") =>
  feeder.handle({ type: "delta", identity, text, runStatus });
const idle = (playback: ScenarioPlayback, feeder: Feeder) => {
  playback.simulateIdle();
  feeder.handle({ type: "playback-idle" });
};
const state = (status: ReadAloudState["status"], id: string | null): ReadAloudState => ({
  id,
  status,
});
const finishedLength = (text: string) => splitMarkdownStreamBlocks(text)?.finishedLength ?? -1;

// Block 1 closed + open tail, then two more blocks closing one at a time.
const TEXT_A = "Alpha beta.\n\nGamma delta";
const TEXT_B = "Alpha beta.\n\nGamma delta.\n\nEpsilon zeta";
const TEXT_C = "Alpha beta.\n\nGamma delta.\n\nEpsilon zeta.\n\nEta theta";

describe("scenario experiments — replicated conditions, verified against the change", () => {
  it("S1 live stream: stable blocks narrate mid-stream, block-aligned, each block spoken exactly once", () => {
    const { playback, feeder } = setup();
    const fA = finishedLength(TEXT_A);
    const fB = finishedLength(TEXT_B);
    delta(feeder, TEXT_A);
    idle(playback, feeder);
    delta(feeder, TEXT_B);
    idle(playback, feeder);
    delta(feeder, TEXT_C);
    expect(playback.starts.map((s) => s.from)).toEqual([0, fA, fB]);
    // No repeats: each start's spoken portion begins at the next unspoken block.
    expect(playback.starts[1]!.markdown.slice(fA)).toMatch(/^Gamma delta\./);
    expect(playback.starts[2]!.markdown.slice(fB)).toMatch(/^Epsilon zeta\./);
  });

  it("S2 autoplay block mid-stream: release()-then-error latches, deltas never retry, Allow audio re-speaks the interrupted block from its start", async () => {
    const { playback, feeder, dispatcher } = setup();
    const fA = finishedLength(TEXT_A);
    delta(feeder, TEXT_A);
    idle(playback, feeder);
    delta(feeder, TEXT_B); // block 2 now in flight; frontier at fA
    expect(playback.starts).toHaveLength(2);

    // The controller's real failure sequence (readAloud.ts release() then catch): idle publish
    // immediately followed by an error publish in the same synchronous task.
    dispatcher.handle(state("playing", KEY), KEY);
    playback.simulateError(KEY);
    dispatcher.handle(state("idle", null), KEY);
    dispatcher.handle(state("error", KEY), KEY);
    await Promise.resolve();

    expect(feeder.latched).toBe(true);
    expect(feeder.snapshot(identity)?.frontier).toBe(fA); // unspoken block NOT marked spoken
    delta(feeder, TEXT_C); // more deltas while latched: no per-delta retry
    await Promise.resolve();
    delta(feeder, TEXT_C);
    expect(playback.starts).toHaveLength(2);

    feeder.handle({ type: "allow-audio" }); // the user's Allow audio gesture
    expect(playback.starts).toHaveLength(3);
    expect(playback.starts[2]!.from).toBe(fA); // interrupted block re-spoken from its start
    expect(playback.starts[2]!.markdown.slice(fA)).toMatch(/^Gamma delta\./);
  });

  it("S3 manual reading and manual pause take precedence; pending auto work starts when manual playback ends", async () => {
    const { playback, feeder, dispatcher } = setup();
    playback.manualStart(); // the user is reading another message manually
    delta(feeder, TEXT_A);
    expect(playback.starts).toHaveLength(0); // auto start blocked by manual reading

    dispatcher.handle(state("playing", "manual-msg"), null);
    playback.simulateIdle(); // the manual reading ends
    dispatcher.handle(state("idle", null), null);
    await Promise.resolve();
    expect(playback.starts).toHaveLength(1); // pending auto work released
    expect(playback.starts[0]!.from).toBe(0);

    playback.manualPause(); // the user pauses from the manual bar mid-narration
    delta(feeder, TEXT_B);
    expect(playback.starts).toHaveLength(1); // paused: no auto restart
    feeder.handle({ type: "cancel", identityKey: KEY, stopPlayback: false });
    expect(playback.stops).toBe(0); // pause/settings cancel never stops the user's playback
  });

  it("S4 remount mid-stream: a live seed speaks only the continuation; an unseeded feeder would narrate the backlog from 0", () => {
    const fA = finishedLength(TEXT_A);
    const seeded = setup();
    seeded.feeder.seedBaseline(identity, TEXT_A, { live: true }); // what the coordinator does on mount
    delta(seeded.feeder, TEXT_B);
    expect(seeded.playback.starts).toHaveLength(1);
    expect(seeded.playback.starts[0]!.from).toBe(fA); // only the live continuation narrates
    expect(seeded.playback.starts[0]!.from).toBeGreaterThan(0); // backlog never re-spoken

    const unseeded = setup(); // replicates a coordinator that forgot the mount seed
    delta(unseeded.feeder, TEXT_A);
    expect(unseeded.playback.starts[0]!.from).toBe(0); // ...would narrate the whole backlog
  });

  it("S5 completion mid-flight: the tail is spoken before the stream retires", () => {
    const { playback, feeder } = setup();
    const fA = finishedLength(TEXT_A);
    delta(feeder, TEXT_A); // block 1 in flight
    delta(feeder, TEXT_B, "completed"); // completion arrives while block 1 still plays
    expect(playback.starts).toHaveLength(1); // pump blocked while in flight
    idle(playback, feeder);
    expect(playback.starts).toHaveLength(2); // tail flushed as one final start
    expect(playback.starts[1]!.from).toBe(fA);
    expect(playback.starts[1]!.markdown).toContain("Epsilon zeta");
    idle(playback, feeder);
    expect(playback.starts).toHaveLength(2); // retired: nothing left to say
  });

  it("S6 interrupted run: unspoken work is dropped and a later completion does not narrate it", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_A);
    expect(playback.starts).toHaveLength(1);
    delta(feeder, TEXT_B, autoRunStatusFromItemStatus("interrupted"));
    expect(playback.starts).toHaveLength(1); // no tail flush on drop
    delta(feeder, TEXT_B, "completed"); // a late completion must not resurrect the dropped stream
    expect(playback.starts).toHaveLength(1);
  });

  it("S7 consent gate: a hosted consent mismatch means zero narration requests; system/local/off are exempt", () => {
    expect(requiresHostedConsent("mistral")).toBe(true);
    expect(requiresHostedConsent("system")).toBe(false);
    expect(requiresHostedConsent("local")).toBe(false);
    expect(requiresHostedConsent("off")).toBe(false);
    const key = { provider: "mistral", environmentId: "env-1", mode: "auto" } as const;
    expect(autoConsentMatches(null, key)).toBe(false); // never consented: gate closed
    expect(autoConsentMatches(autoConsentKey({ ...key, environmentId: "env-2" }), key)).toBe(false); // env mismatch
    expect(autoConsentMatches(autoConsentKey({ ...key, provider: "system" }), key)).toBe(false); // provider mismatch
    expect(autoConsentMatches(autoConsentKey(key), key)).toBe(true); // exact match: gate open
  });

  it("S8 document-wide syntax: a null block split defers all narration to completion", () => {
    const { playback, feeder } = setup();
    const text = "Alpha beta.\n\n$$math$$\n\nGamma delta";
    expect(splitMarkdownStreamBlocks(text)).toBeNull(); // condition replicated
    delta(feeder, text);
    expect(playback.starts).toHaveLength(0); // nothing spoken mid-stream
    delta(feeder, text, "completed");
    expect(playback.starts).toHaveLength(1);
    expect(playback.starts[0]!.from).toBe(0);
    expect(playback.starts[0]!.markdown).toBe(text);
    idle(playback, feeder);
    expect(playback.starts).toHaveLength(1); // retired after the completion read
  });

  it("S9 manual Read cancel-all during auto narration stops auto playback and blocks auto restart", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_A);
    expect(playback.starts).toHaveLength(1);
    feeder.handle({ type: "cancel", stopPlayback: true }); // manual Read: cancel-all before the toggle
    expect(playback.stops).toBe(1); // auto playback stopped first
    expect(feeder.latched).toBe(false);
    delta(feeder, TEXT_B);
    expect(playback.starts).toHaveLength(1); // identity seen: manual owns playback now
  });
});
