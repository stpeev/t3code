import type { EnvironmentId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { RpcSession } from "../rpc/session.ts";

/**
 * Fork probe for the shell stream. One span per applied batch carries the environment, the
 * attempt and the sequences it covered; one span a minute carries how long the stream has been
 * silent, whether the socket still delivered frames, and how many rows claim work. Reads on the
 * trace then separate a quiet subscription from a quiet renderer, which nothing else reports.
 */
const SHELL_LIVENESS_INTERVAL = "60 seconds";
const SHELL_PROBE_READ_LIMIT = "2 seconds";

type AttributeValue = string | number | boolean | null;

interface ShellProbeRecord {
  session: RpcSession | undefined;
  sessionTag: string | undefined;
  attemptId: number | undefined;
  resumed: boolean;
  lastItemAt: number | null;
  lastSequence: number | undefined;
  totalItems: number;
  windowItems: number;
  subscriptionOpens: number;
  snapshotRequired: number;
  gateConnected: boolean | null;
  gateOperateScope: boolean | null;
}

const records = new Map<EnvironmentId, ShellProbeRecord>();
const sessionTags = new WeakMap<RpcSession, string>();
let nextSessionTag = 0;

const sessionTag = (session: RpcSession): string => {
  const known = sessionTags.get(session);
  if (known !== undefined) return known;
  const tag = `s${++nextSessionTag}`;
  sessionTags.set(session, tag);
  return tag;
};

const record = (environmentId: EnvironmentId): ShellProbeRecord => {
  const existing = records.get(environmentId);
  if (existing !== undefined) return existing;
  const created: ShellProbeRecord = {
    session: undefined,
    sessionTag: undefined,
    attemptId: undefined,
    resumed: false,
    lastItemAt: null,
    lastSequence: undefined,
    totalItems: 0,
    windowItems: 0,
    subscriptionOpens: 0,
    snapshotRequired: 0,
    gateConnected: null,
    gateOperateScope: null,
  };
  records.set(environmentId, created);
  return created;
};

const compact = (attributes: Record<string, AttributeValue | undefined>) => {
  const present: Record<string, AttributeValue> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) present[key] = value;
  }
  return present;
};

const kindSummary = (kinds: ReadonlyArray<string>) => {
  const counts = new Map<string, number>();
  for (const kind of kinds) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return Array.from(counts, ([kind, count]) => `${kind}:${count}`).join(",");
};

/**
 * A closed session's frame counter can fail, and the liveness line must still arrive: the probe
 * reads one missing number, it does not lose the minute.
 */
const within = <A>(effect: Effect.Effect<A>, fallback: A) =>
  effect.pipe(
    Effect.timeoutOption(SHELL_PROBE_READ_LIMIT),
    Effect.catchCause(() => Effect.succeed(Option.none<A>())),
    Effect.map(Option.getOrElse(() => fallback)),
  );

/**
 * The client noticed its rows disagree with the server: a patch named a thread it does not hold,
 * or the server asked for a snapshot. It reloads the shell either way, so this counts reloads the
 * rows themselves forced — the difference between divergence it caught and divergence it did not.
 */
export const noteShellSnapshotRequired = (environmentId: EnvironmentId) =>
  Effect.sync(() => {
    record(environmentId).snapshotRequired += 1;
  });

/**
 * The sidebar's drag gate: a row is reorderable only when its environment is connected and holds
 * the orchestrate scope. Recording both halves once a minute separates a dead socket from a
 * missing grant, which the shell liveness line alone cannot see.
 */
export const recordOperabilityGate = (
  environmentId: EnvironmentId,
  connected: boolean,
  operateScope: boolean | null,
) =>
  Effect.sync(() => {
    const current = record(environmentId);
    current.gateConnected = connected;
    current.gateOperateScope = operateScope;
  });

export interface ShellSubscriptionObservation {
  readonly environmentId: EnvironmentId;
  readonly session: RpcSession;
  readonly attemptId: number | undefined;
}

export const recordShellSubscription = (observation: ShellSubscriptionObservation) =>
  Effect.sync(() => {
    const current = record(observation.environmentId);
    current.session = observation.session;
    current.sessionTag = sessionTag(observation.session);
    current.attemptId = observation.attemptId;
    current.subscriptionOpens += 1;
  });

export interface ShellApplyObservation {
  readonly environmentId: EnvironmentId;
  readonly session: RpcSession;
  readonly attemptId: number | undefined;
  readonly resumed: boolean;
  /** `thread.patched` and friends, one entry per item the batch actually applied. */
  readonly kinds: ReadonlyArray<string>;
  readonly sequenceBefore: number | undefined;
  readonly sequenceAfter: number | undefined;
}

export const recordShellApply = (observation: ShellApplyObservation) =>
  Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis;
    const current = record(observation.environmentId);
    current.session = observation.session;
    current.sessionTag = sessionTag(observation.session);
    current.attemptId = observation.attemptId;
    current.resumed = observation.resumed;
    current.lastItemAt = at;
    current.lastSequence = observation.sequenceAfter;
    current.totalItems += observation.kinds.length;
    current.windowItems += observation.kinds.length;
    yield* Effect.annotateCurrentSpan(
      compact({
        "environment.id": observation.environmentId,
        "shell.session.tag": current.sessionTag,
        "shell.attempt.id": observation.attemptId,
        "shell.resumed": observation.resumed,
        "shell.items.count": observation.kinds.length,
        "shell.items.kinds": kindSummary(observation.kinds),
        "shell.sequence.before": observation.sequenceBefore,
        "shell.sequence.after": observation.sequenceAfter,
      }),
    );
  });

/** Rows that claim work right now; a silent stream only means something when this is not zero. */
const readShellLiveness = (
  environmentId: EnvironmentId,
  activeRows: Effect.Effect<number>,
  gateState?: Effect.Effect<{ readonly connected: boolean; readonly operateScope: boolean | null }>,
) =>
  Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis;
    const current = record(environmentId);
    const frames =
      current.session === undefined ? null : yield* within(current.session.inboundFrames, null);
    if (gateState !== undefined) {
      const gate = yield* within(gateState, { connected: false, operateScope: null });
      current.gateConnected = gate.connected;
      current.gateOperateScope = gate.operateScope;
    }
    const attributes = compact({
      "environment.id": environmentId,
      "shell.session.tag": current.sessionTag,
      "shell.attempt.id": current.attemptId,
      "shell.resumed": current.resumed,
      "shell.subscription.opens": current.subscriptionOpens,
      "shell.snapshot.required": current.snapshotRequired,
      "shell.rows.active": yield* within(activeRows, 0),
      "shell.items.window": current.windowItems,
      "shell.items.total": current.totalItems,
      "shell.last.sequence": current.lastSequence,
      "shell.last.item.age.ms": current.lastItemAt === null ? null : at - current.lastItemAt,
      "socket.inbound.frames": frames,
      "gate.connected": current.gateConnected,
      "gate.operate_scope": current.gateOperateScope,
    });
    current.windowItems = 0;
    return attributes;
  });

/** @public One liveness line: what the minute span reports, and the window it clears. */
export const shellLiveness = (
  environmentId: EnvironmentId,
  activeRows: Effect.Effect<number>,
  gateState?: Effect.Effect<{ readonly connected: boolean; readonly operateScope: boolean | null }>,
) => readShellLiveness(environmentId, activeRows, gateState);

export const startShellLivenessLoop = (
  environmentId: EnvironmentId,
  activeRows: Effect.Effect<number>,
  gateState?: Effect.Effect<{ readonly connected: boolean; readonly operateScope: boolean | null }>,
) =>
  Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep(SHELL_LIVENESS_INTERVAL);
      yield* readShellLiveness(environmentId, activeRows, gateState).pipe(
        Effect.flatMap((attributes) =>
          Effect.void.pipe(Effect.withSpan("client.shell.liveness", { attributes })),
        ),
        Effect.catchCause(() => Effect.void),
      );
    }
  });

/** @public Test seam: the record a liveness line would report. */
export const shellProbeSnapshot = (environmentId: EnvironmentId) => {
  const current = records.get(environmentId);
  if (current === undefined) return null;
  const { session: _session, ...rest } = current;
  return rest;
};

/** @public Test seam. */
export const resetShellProbe = () => {
  records.clear();
};
