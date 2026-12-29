import { describe, expect, it } from "vite-plus/test";
import { splitMarkdownStreamBlocks } from "@t3tools/shared/markdownStreamBlocks";

import type { ReadAloudState } from "./readAloud.ts";
import type { AutoStreamIdentity } from "./readAloudAuto.fork.ts";
import {
  createAutoControllerTransitionDispatcher,
  createAutoStreamingFeeder,
  type AutoPlayback,
} from "./readAloudAutoStreaming.fork.ts";

const identity: AutoStreamIdentity = { threadId: "thread-1", messageId: "msg-1" };

class MockPlayback implements AutoPlayback {
  readonly starts: { key: string; markdown: string; from: number }[] = [];
  stops = 0;
  throwOnStart = false;
  status: "idle" | "playing" | "error" = "idle";
  errorId: string | null = null;
  isIdle(): boolean {
    return this.status === "idle" && this.errorId === null;
  }
  canStart(key: string): boolean {
    return this.isIdle() || (this.status === "error" && this.errorId === key);
  }
  start(key: string, markdown: string, from: number): void {
    if (this.throwOnStart) throw new Error("play failed");
    this.starts.push({ key, markdown, from });
    this.status = "playing";
    this.errorId = null;
  }
  stop(): void {
    this.stops += 1;
    this.status = "idle";
    this.errorId = null;
  }
  simulateIdle(): void {
    this.status = "idle";
    this.errorId = null;
  }
  simulateError(key: string): void {
    this.status = "error";
    this.errorId = key;
  }
}

const setup = () => {
  const playback = new MockPlayback();
  const feeder = createAutoStreamingFeeder(playback);
  return { playback, feeder };
};

type Feeder = ReturnType<typeof createAutoStreamingFeeder>;
const delta = (
  feeder: Feeder,
  text: string,
  runStatus: "running" | "completed" | "failed" | "queued" = "running",
  id: AutoStreamIdentity = identity,
) => feeder.handle({ type: "delta", identity: id, text, runStatus });

// Block 1 closed, block 2 open (tail) — finishedLength is the block-1 boundary.
const TEXT_1 = "Alpha beta.\n\nGamma delta";
const TEXT_2 = "Alpha beta.\n\nGamma delta.\n\nEpsilon zeta";
const finishedLength = (text: string) => splitMarkdownStreamBlocks(text)?.finishedLength ?? -1;

describe("stable-block feeding and the block-aligned frontier (decisions 5, 9)", () => {
  it("starts once stable text exists, speaking the stable prefix from the frontier", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_1);
    expect(playback.starts).toHaveLength(1);
    expect(playback.starts[0]!.key).toBe("thread-1:msg-1");
    expect(playback.starts[0]!.from).toBe(0);
    expect(playback.starts[0]!.markdown).toBe(TEXT_1.slice(0, finishedLength(TEXT_1)));
  });
  it("does not restart while a start is in flight, then advances the frontier on playback-idle", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_1);
    delta(feeder, TEXT_2); // more stable text arrives mid-flight; boundary is playing, so no self-heal
    expect(playback.starts).toHaveLength(1);
    playback.simulateIdle();
    feeder.handle({ type: "playback-idle" });
    expect(playback.starts).toHaveLength(2);
    const second = playback.starts[1]!;
    expect(second.from).toBe(finishedLength(TEXT_1)); // block-aligned: no repeat, no skip (B1)
    expect(second.markdown).toBe(TEXT_2.slice(0, finishedLength(TEXT_2)));
    playback.simulateIdle();
    feeder.handle({ type: "playback-idle" });
    expect(playback.starts).toHaveLength(2); // nothing stable left to say
  });
  it("waits while the run is queued and starts when running (decision 3)", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_1, "queued");
    expect(playback.starts).toHaveLength(0);
    delta(feeder, TEXT_1, "running");
    expect(playback.starts).toHaveLength(1);
  });
  it("never starts over a manual reading, and starts pending work when it ends (review code-blocker 1)", () => {
    const { playback, feeder } = setup();
    playback.status = "playing"; // manual reading in progress
    delta(feeder, TEXT_1);
    expect(playback.starts).toHaveLength(0); // canStart gate: manual playback preserved
    playback.simulateIdle();
    feeder.handle({ type: "playback-idle" });
    expect(playback.starts).toHaveLength(1); // pending automatic work starts when the boundary frees up
  });
  it("self-heals a silent no-op start on the next delta instead of wedging (review code-major 3)", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_1); // in flight
    playback.simulateIdle(); // controller published nothing (no-op start), no event arrives
    delta(feeder, TEXT_2);
    expect(playback.starts).toHaveLength(2);
    expect(playback.starts[1]!.from).toBe(finishedLength(TEXT_1)); // frontier self-healed, block boundary
  });
});

describe("append-only validation (decision 5)", () => {
  it("aborts, stops speaking and marks seen on a non-append-only change", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_1);
    delta(feeder, TEXT_1.replace("Gamma", "Changed")); // same length, prefix differs
    expect(playback.stops).toBe(1);
    delta(feeder, TEXT_2);
    expect(playback.starts).toHaveLength(1); // seen: no implicit restart (decision 4)
  });
  it("aborts when the text shrinks", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_2);
    delta(feeder, TEXT_1);
    expect(playback.stops).toBe(1);
  });
});

describe("document-wide / null fallback (decisions 6-7)", () => {
  it("holds the remainder for completion when splitMarkdownStreamBlocks returns null", () => {
    const { playback, feeder } = setup();
    const text = "Alpha beta.\n\n$$math$$\n\nGamma delta";
    delta(feeder, text);
    expect(playback.starts).toHaveLength(0); // null → completion-only, nothing spoken yet
    delta(feeder, text, "completed");
    expect(playback.starts).toHaveLength(1);
    expect(playback.starts[0]!.markdown).toBe(text); // full markdown at completion
    expect(playback.starts[0]!.from).toBe(0);
  });
});

describe("interim gate (decisions 2, 4)", () => {
  it("waits while only interim narration is stable, then starts once answer text closes", () => {
    const { playback, feeder } = setup();
    delta(feeder, "Let me check the files.\n\n");
    expect(playback.starts).toHaveLength(0);
    delta(feeder, "Let me check the files.\n\nHere is the answer."); // answer block still open
    expect(playback.starts).toHaveLength(0);
    delta(feeder, "Let me check the files.\n\nHere is the answer.\n\nMore detail.");
    expect(playback.starts).toHaveLength(1);
  });
  it("aborts and marks seen when interim narration appears mid-stream", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_1);
    delta(feeder, TEXT_2); // block 2 pending, block 1 in flight
    delta(feeder, `${TEXT_2}\n\nI'll run the tests now.\n\nMore text`);
    expect(playback.stops).toBe(1); // aborted while speaking
    const before = playback.starts.length;
    delta(feeder, `${TEXT_2}\n\nI'll run the tests now.\n\nMore text even longer`);
    expect(playback.starts.length).toBe(before); // seen: ignored (decision 4)
  });
});

describe("run lifecycle (decision 3)", () => {
  it("flushes the remaining tail as one final start on completion", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_1);
    playback.simulateIdle();
    feeder.handle({ type: "playback-idle" });
    const done = `${TEXT_1}.\n\nTail block`;
    delta(feeder, done, "completed");
    const last = playback.starts[playback.starts.length - 1]!;
    expect(last.markdown).toBe(done); // full markdown at completion (decision 5)
    expect(last.from).toBe(finishedLength(TEXT_1));
  });
  it("speaks the tail when completion arrives mid-flight (review integration-major)", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_1); // block 1 in flight
    const done = `${TEXT_1}.\n\nTail block`;
    delta(feeder, done, "completed"); // completion while in flight: flushed, pump blocked
    expect(playback.starts).toHaveLength(1);
    playback.simulateIdle();
    feeder.handle({ type: "playback-idle" });
    expect(playback.starts).toHaveLength(2); // tail spoken before the stream retires
    expect(playback.starts[1]!.from).toBe(finishedLength(TEXT_1));
    expect(playback.starts[1]!.markdown).toBe(done);
    playback.simulateIdle();
    feeder.handle({ type: "playback-idle" });
    expect(feeder.snapshot(identity)).toBeUndefined(); // stream retired after the tail completed
  });
  it("drops unspoken work on failed runs and never restarts", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_1);
    delta(feeder, TEXT_1, "failed");
    expect(playback.stops).toBe(1);
    delta(feeder, TEXT_2);
    expect(playback.starts).toHaveLength(1);
  });
  it("seeds a completed snapshot with no prior deltas silently (decision 13)", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_2, "completed");
    expect(playback.starts).toHaveLength(0);
  });
});

describe("silent baseline (decision 13)", () => {
  it("history baseline narrates nothing, ever", () => {
    const { playback, feeder } = setup();
    feeder.seedBaseline(identity, TEXT_2);
    delta(feeder, TEXT_2, "completed");
    delta(feeder, `${TEXT_2}\n\nMore`, "running");
    expect(playback.starts).toHaveLength(0);
  });
  it("live baseline narrates only new stable text beyond the seeded frontier", () => {
    const { playback, feeder } = setup();
    feeder.seedBaseline(identity, TEXT_1, { live: true });
    expect(playback.starts).toHaveLength(0);
    const grown = `${TEXT_1}.\n\nEpsilon zeta.\n\nMore text`;
    delta(feeder, grown, "running");
    expect(playback.starts.length).toBeGreaterThan(0);
    expect(playback.starts[0]!.from).toBe(finishedLength(TEXT_1));
  });
});

describe("autoplay latch and recovery (decisions 15-16)", () => {
  it("latches on playback-error, never retries automatically, and re-synthesizes from the frontier on allow-audio", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_1);
    const startsBefore = playback.starts.length;
    playback.simulateError("thread-1:msg-1");
    feeder.handle({ type: "playback-error" });
    expect(feeder.latched).toBe(true);
    delta(feeder, TEXT_2); // stable text arrives while latched
    expect(playback.starts.length).toBe(startsBefore); // no automatic retry loop (decision 15)
    feeder.handle({ type: "allow-audio" });
    expect(feeder.latched).toBe(false);
    expect(playback.starts.length).toBe(startsBefore + 1); // own-error state is restartable via canStart(key)
    const recovery = playback.starts[playback.starts.length - 1]!;
    expect(recovery.from).toBe(0); // frontier did not advance: the interrupted block is re-spoken from its start (decision 16)
    expect(recovery.markdown).toBe(TEXT_2.slice(0, finishedLength(TEXT_2)));
  });
  it("advances the frontier only on playback-idle, never on error (decision 5)", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_1);
    playback.simulateError("thread-1:msg-1");
    feeder.handle({ type: "playback-error" });
    feeder.handle({ type: "allow-audio" });
    playback.simulateIdle();
    feeder.handle({ type: "playback-idle" });
    expect(feeder.snapshot(identity)?.frontier).toBe(finishedLength(TEXT_1));
  });
  it("treats a throwing start() as a playback error: latch, no retry", () => {
    const { playback, feeder } = setup();
    playback.throwOnStart = true;
    delta(feeder, TEXT_1);
    expect(feeder.latched).toBe(true);
    delta(feeder, TEXT_2);
    expect(playback.starts).toHaveLength(0);
  });
});

describe("createAutoControllerTransitionDispatcher (review code-blocker 2)", () => {
  const speaking = "env-1:thread-1:msg-1";
  const state = (status: ReadAloudState["status"], id: string | null): ReadAloudState => ({
    id,
    status,
  });

  it("dispatches playback-error for an auto-owned error", () => {
    const events: string[] = [];
    const dispatcher = createAutoControllerTransitionDispatcher((event) => events.push(event));
    dispatcher.handle(state("playing", speaking), speaking);
    dispatcher.handle(state("error", speaking), speaking);
    expect(events).toEqual(["playback-error"]);
  });
  it("lets an error in the same synchronous sequence beat a pending idle (release()-then-error)", async () => {
    const events: string[] = [];
    const dispatcher = createAutoControllerTransitionDispatcher((event) => events.push(event));
    dispatcher.handle(state("playing", speaking), speaking);
    dispatcher.handle(state("idle", null), speaking); // release() publish
    dispatcher.handle(state("error", speaking), speaking); // catch publish, same synchronous sequence
    await Promise.resolve(); // flush the deferred idle
    expect(events).toEqual(["playback-error"]); // never playback-idle: frontier must not advance
  });
  it("dispatches playback-idle for a genuine completion", async () => {
    const events: string[] = [];
    const dispatcher = createAutoControllerTransitionDispatcher((event) => events.push(event));
    dispatcher.handle(state("playing", speaking), speaking);
    dispatcher.handle(state("idle", null), speaking);
    await Promise.resolve();
    expect(events).toEqual(["playback-idle"]);
  });
  it("dispatches idle when a manual reading ends so pending auto work can start", async () => {
    const events: string[] = [];
    const dispatcher = createAutoControllerTransitionDispatcher((event) => events.push(event));
    dispatcher.handle(state("playing", "manual-id"), null); // speakingKey null: manual reading
    dispatcher.handle(state("idle", null), null);
    await Promise.resolve();
    expect(events).toEqual(["playback-idle"]);
  });
  it("ignores pause/resume and idle-to-idle transitions", async () => {
    const events: string[] = [];
    const dispatcher = createAutoControllerTransitionDispatcher((event) => events.push(event));
    dispatcher.handle(state("playing", speaking), speaking);
    dispatcher.handle(state("paused", speaking), speaking);
    dispatcher.handle(state("playing", speaking), speaking);
    dispatcher.handle(state("idle", null), null);
    dispatcher.handle(state("idle", null), null);
    await Promise.resolve();
    expect(events).toEqual(["playback-idle"]); // only the real playing→idle transition
  });
});

describe("cancel — manual precedence (decisions 8, 10, 14)", () => {
  it("stops speaking and marks the identity seen on cancel(identity)", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_1);
    feeder.handle({ type: "cancel", identity });
    expect(playback.stops).toBe(1);
    delta(feeder, TEXT_2);
    expect(playback.starts).toHaveLength(1); // seen: no implicit restart
  });
  it("clears all pending work on cancel-all", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_1);
    feeder.handle({ type: "cancel" });
    expect(playback.stops).toBe(1);
    expect(feeder.latched).toBe(false);
    delta(feeder, TEXT_2);
    expect(playback.starts).toHaveLength(1); // seen: no implicit restart
  });
  it("releases the autoplay latch on cancel-all (manual gesture is user activation)", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_1);
    playback.simulateError("thread-1:msg-1");
    feeder.handle({ type: "playback-error" });
    expect(feeder.latched).toBe(true);
    feeder.handle({ type: "cancel" });
    expect(feeder.latched).toBe(false);
  });
  it("pause clears pending work without stopping the user's playback (stopPlayback=false)", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_1);
    feeder.handle({ type: "cancel", stopPlayback: false });
    expect(playback.stops).toBe(0);
    delta(feeder, TEXT_2);
    expect(playback.starts).toHaveLength(1); // seen: pending work cleared, no restart
  });
  it("cancel by identityKey stops auto-owned playback", () => {
    const { playback, feeder } = setup();
    delta(feeder, TEXT_1);
    feeder.handle({ type: "cancel", identityKey: "thread-1:msg-1", stopPlayback: true });
    expect(playback.stops).toBe(1);
  });
});
