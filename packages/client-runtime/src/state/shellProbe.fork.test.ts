import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import type { RpcSession } from "../rpc/session.ts";
import {
  noteShellSnapshotRequired,
  recordOperabilityGate,
  recordShellApply,
  recordShellSubscription,
  resetShellProbe,
  shellLiveness,
  shellProbeSnapshot,
} from "./shellProbe.fork.ts";

const environmentId = EnvironmentId.make("environment-1");

const session = (frames: number) =>
  ({ inboundFrames: Effect.succeed(frames) }) as unknown as RpcSession;

const brokenSession = () =>
  ({ inboundFrames: Effect.die("session closed") }) as unknown as RpcSession;

const noRows = Effect.succeed(0);

const apply = (input: {
  readonly before?: number;
  readonly after?: number;
  readonly kinds: ReadonlyArray<string>;
  readonly frames?: number;
}) =>
  recordShellApply({
    environmentId,
    session: session(input.frames ?? 0),
    attemptId: 7,
    resumed: false,
    kinds: input.kinds,
    sequenceBefore: input.before,
    sequenceAfter: input.after,
  });

describe("shell probe", () => {
  it.effect("keeps the last batch and the minute window per environment", () => {
    resetShellProbe();
    return Effect.gen(function* () {
      yield* recordShellSubscription({ environmentId, session: session(11), attemptId: 7 });
      yield* apply({ before: 10, after: 12, kinds: ["thread.patched", "cursor"], frames: 11 });
      yield* apply({ before: 12, after: 13, kinds: ["thread.updated"], frames: 11 });
      const snapshot = shellProbeSnapshot(environmentId);
      expect(snapshot?.totalItems).toBe(3);
      expect(snapshot?.windowItems).toBe(3);
      expect(snapshot?.lastSequence).toBe(13);
      expect(snapshot?.attemptId).toBe(7);
      expect(snapshot?.subscriptionOpens).toBe(1);
      const liveness = yield* shellLiveness(environmentId, noRows);
      expect(liveness["shell.items.window"]).toBe(3);
      expect(liveness["shell.last.item.age.ms"]).toBe(0);
      expect(liveness["socket.inbound.frames"]).toBe(11);
      expect(liveness["shell.snapshot.required"]).toBe(0);
      expect((yield* shellLiveness(environmentId, noRows))["shell.items.window"]).toBe(0);
    });
  });

  it.effect("reports active rows, and survives a session that throws", () => {
    resetShellProbe();
    return Effect.gen(function* () {
      yield* recordShellApply({
        environmentId,
        session: brokenSession(),
        attemptId: 3,
        resumed: false,
        kinds: ["thread.updated"],
        sequenceBefore: 1,
        sequenceAfter: 2,
      });
      const liveness = yield* shellLiveness(environmentId, Effect.succeed(4));
      expect(liveness["shell.rows.active"]).toBe(4);
      expect(liveness["shell.last.sequence"]).toBe(2);
      yield* recordShellApply({
        environmentId,
        session: brokenSession(),
        attemptId: 3,
        resumed: false,
        kinds: ["cursor"],
        sequenceBefore: 2,
        sequenceAfter: 3,
      });
      const again = yield* shellLiveness(environmentId, Effect.succeed(0));
      expect(again["socket.inbound.frames"]).toBeNull();
      expect(again["shell.rows.active"]).toBe(0);
    });
  });

  it.effect("counts the reloads the rows themselves forced", () => {
    resetShellProbe();
    return Effect.gen(function* () {
      yield* noteShellSnapshotRequired(environmentId);
      yield* noteShellSnapshotRequired(environmentId);
      expect((yield* shellLiveness(environmentId, noRows))["shell.snapshot.required"]).toBe(2);
    });
  });

  it.effect("ages the silence while the socket keeps reporting frames", () => {
    resetShellProbe();
    return Effect.gen(function* () {
      yield* apply({ before: 40, after: 41, kinds: ["thread.updated"], frames: 900 });
      yield* shellLiveness(environmentId, noRows);
      yield* TestClock.adjust("3 minutes");
      const liveness = yield* shellLiveness(environmentId, noRows);
      expect(liveness["shell.last.item.age.ms"]).toBe(180_000);
      expect(liveness["shell.items.window"]).toBe(0);
      expect(liveness["socket.inbound.frames"]).toBe(900);
    });
  });

  it.effect("records both halves of the drag gate", () => {
    resetShellProbe();
    return Effect.gen(function* () {
      yield* recordOperabilityGate(environmentId, true, true);
      const snapshot = shellProbeSnapshot(environmentId);
      expect(snapshot?.gateConnected).toBe(true);
      expect(snapshot?.gateOperateScope).toBe(true);
      const liveness = yield* shellLiveness(environmentId, noRows);
      expect(liveness["gate.connected"]).toBe(true);
      expect(liveness["gate.operate_scope"]).toBe(true);
    });
  });

  it.effect("distinguishes a dead socket from a missing scope grant", () => {
    resetShellProbe();
    return Effect.gen(function* () {
      // Connected but no operate scope: the socket is fine, the grant is missing.
      yield* recordOperabilityGate(environmentId, true, false);
      const missingScope = yield* shellLiveness(environmentId, noRows);
      expect(missingScope["gate.connected"]).toBe(true);
      expect(missingScope["gate.operate_scope"]).toBe(false);

      // Not connected: the scope reading is irrelevant, the socket is down.
      yield* recordOperabilityGate(environmentId, false, null);
      const disconnected = yield* shellLiveness(environmentId, noRows);
      expect(disconnected["gate.connected"]).toBe(false);
      expect(disconnected["gate.operate_scope"]).toBeNull();
    });
  });

  it.effect("reads the gate state effect during the liveness line", () => {
    resetShellProbe();
    return Effect.gen(function* () {
      const gateState = Effect.succeed({ connected: true, operateScope: false });
      const liveness = yield* shellLiveness(environmentId, noRows, gateState);
      expect(liveness["gate.connected"]).toBe(true);
      expect(liveness["gate.operate_scope"]).toBe(false);
      // The record is updated so the next line without the effect still reports it.
      const next = yield* shellLiveness(environmentId, noRows);
      expect(next["gate.connected"]).toBe(true);
      expect(next["gate.operate_scope"]).toBe(false);
    });
  });
});
