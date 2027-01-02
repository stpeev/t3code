import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderFailureClass,
  OrchestrationV2ShellThreadStatus,
} from "@t3tools/contracts/orchestrationV2";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  PIPELINE_RUNS_FILE_NAME,
  PIPELINES_FILE_NAME,
  PipelineError,
  PipelineId,
  PipelineRunId,
  type PipelineRunState,
  PipelineStageId,
} from "@t3tools/contracts/pipeline";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { pipelinesStarterFiles } from "@t3tools/shared/pipelinesNode";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { stringify as toYaml } from "yaml";

import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PipelineDefinitions from "./PipelineDefinitions.fork.ts";
import * as PipelineService from "./PipelineService.fork.ts";
import { verifierThreadTitle, workerThreadTitle } from "./pipelineRunPrompts.fork.ts";
import * as PipelineReportsExclude from "./pipelineReportsExclude.fork.ts";

const goal = PipelineId.make("goal");
const direct = PipelineId.make("goal-direct");
const loop = PipelineId.make("loop");
const loopDirect = PipelineId.make("loop-direct");
const gated = PipelineId.make("gated");
const directGated = PipelineId.make("gated-direct");
const work = PipelineStageId.make("work");
const plan = PipelineStageId.make("plan");
const ownerId = ThreadId.make("thread-owner");
const projectId = ProjectId.make("p");
const instanceId = ProviderInstanceId.make("claude");
const modelSelection: ModelSelection = { instanceId, model: "claude-sonnet-4-6" };

const starterFiles = pipelinesStarterFiles();
const suffixes = {
  stageSuffix: starterFiles.find((file) => file.path === "pipelines/stage.md")!.text,
  autoStageSuffix: starterFiles.find((file) => file.path === "pipelines/auto.md")!.text,
  loopSuffix: starterFiles.find((file) => file.path === "pipelines/loop.md")!.text,
  loopVerifyPrompt: starterFiles.find((file) => file.path === "pipelines/loop-verify.md")!.text,
  stageVerifyPrompt: starterFiles.find((file) => file.path === "pipelines/stage-verify.md")!.text,
};

const definitions = {
  ...suffixes,
  pipelines: [
    {
      id: goal,
      name: "Goal",
      automation: "auto" as const,
      runMode: "owner",
      stages: [{ id: work, name: "Work", prompt: "Work {input}." }],
    },
    {
      id: direct,
      name: "Goal direct",
      automation: "auto" as const,
      stages: [{ id: work, name: "Work", prompt: "Work {input}." }],
    },
    {
      id: loop,
      name: "Loop",
      automation: "auto" as const,
      stages: [{ id: work, name: "Work", prompt: "Start one loop run with pipeline_run_start" }],
    },
    {
      id: loopDirect,
      name: "Loop direct",
      automation: "auto" as const,
      stages: [
        { id: work, name: "Work", prompt: "Start one direct loop run with pipeline_run_start" },
      ],
    },
    {
      id: gated,
      name: "Gated",
      automation: "auto" as const,
      runMode: "owner",
      stages: [
        { id: plan, name: "Plan", prompt: "Plan {input}.", approval: true },
        { id: work, name: "Work", prompt: "Work {input}." },
      ],
    },
    {
      id: directGated,
      name: "Gated direct",
      automation: "auto" as const,
      runMode: "direct",
      stages: [
        { id: plan, name: "Plan", prompt: "Plan {input}.", approval: true },
        { id: work, name: "Work", prompt: "Work {input}." },
      ],
    },
  ],
  issues: [],
};

interface RigThread {
  title: string;
  projectId: ProjectId;
  activeRunId: RunId | null;
  deletedAt: DateTime.Utc | null;
  modelSelection: ModelSelection;
  worktreePath: string | null;
  status: OrchestrationV2ShellThreadStatus;
  lastErrorClass: OrchestrationV2ProviderFailureClass | null;
  usageLimitResetAt: string | null;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
  settledAt: DateTime.Utc | null;
  queuedHumanTurn: boolean;
}

type LaunchInput = Parameters<PipelineService.PipelineRunLaunch["Service"]["launchThread"]>[0];

interface Rig {
  service: PipelineService.PipelineService["Service"];
  stateDir: string;
  threads: Map<ThreadId, RigThread>;
  sent: Array<ThreadManagementService.ThreadManagementSendInput>;
  interrupts: Array<ThreadId>;
  launched: Array<{ input: LaunchInput; threadId: ThreadId }>;
  files: Map<string, string>;
  existingPaths: Set<string>;
  closed: Array<ThreadId>;
  failLaunches: { count: number };
  storedDrained: { count: number };
  publish: (event: OrchestrationV2DomainEvent) => Effect.Effect<boolean>;
  finishTurn: (threadId: ThreadId, text: string | null, status?: string) => Effect.Effect<void>;
  startRun: (
    extra?: Partial<PipelineService.PipelineStartRunInput>,
  ) => Effect.Effect<PipelineRunState, PipelineError>;
  getRun: () => Effect.Effect<PipelineRunState | undefined>;
  getRuns: () => Effect.Effect<ReadonlyArray<PipelineRunState>>;
  waitForRun: (predicate: (run: PipelineRunState) => boolean) => Effect.Effect<PipelineRunState>;
  waitFor: (cond: () => boolean) => Effect.Effect<void>;
  waitForThreadState: (threadId: ThreadId) => Effect.Effect<void>;
  waitForThreadStateGone: (threadId: ThreadId) => Effect.Effect<void>;
  workerId: (cycle: number, name?: string) => ThreadId;
  verifierId: (cycle: number, name?: string) => ThreadId;
  /** Lands a deferred worktree path on the fake shell, like the real provisioning stage. */
  provisionWorktree: (threadId: ThreadId, path: string) => void;
}

const makeRigThread = (title: string): RigThread => ({
  title,
  projectId,
  activeRunId: null,
  deletedAt: null,
  modelSelection,
  worktreePath: null,
  status: "idle",
  lastErrorClass: null,
  usageLimitResetAt: null,
  runtimeMode: "full-access",
  interactionMode: "default",
  settledAt: null,
  queuedHumanTurn: false,
});

/** A run record as written to pipeline-runs.json; override any field per test. */
const makeRunRecord = (overrides: Record<string, unknown> = {}) => ({
  runId: "run-1",
  commandId: "command:run-1",
  pipelineId: "goal",
  projectId: "p",
  input: "Fix the login bug",
  ownerThreadId: "thread-owner",
  ownerModelSelection: { instanceId: "claude", model: "claude-sonnet-4-6" },
  ownerRuntimeMode: "full-access",
  ownerInteractionMode: "default",
  workspace: { type: "root" },
  cycle: 1,
  maxCycles: 3,
  status: "running",
  detail: null,
  workerThreadId: null,
  verifierThreadId: null,
  verifierReminded: false,
  waiting: null,
  holdUntil: null,
  pendingFindings: null,
  progressNote: null,
  consecutiveFailures: 0,
  consecutiveRejections: 0,
  consecutiveDone: 0,
  totals: { verified: 0, rejected: 0, failed: 0 },
  history: [],
  updatedAt: "2026-12-28T00:00:00.000Z",
  ...overrides,
});

const messageEvent = (threadId: ThreadId, text: string) =>
  ({
    type: "message.updated",
    threadId,
    payload: { threadId, role: "assistant", streaming: false, text },
  }) as unknown as OrchestrationV2DomainEvent;

const runEvent = (threadId: ThreadId, status: string, ordinal: number) =>
  ({
    type: "run.updated",
    threadId,
    payload: { status, ordinal },
  }) as unknown as OrchestrationV2DomainEvent;

interface RigOptions {
  stateDir?: string;
  runsFile?: string;
  seedThreads?: Array<readonly [ThreadId, RigThread]>;
  seedStored?: Array<readonly [ThreadId, OrchestrationV2DomainEvent]>;
  loopSuffix?: string;
  loopVerifyPrompt?: string;
  omitLoopSuffix?: boolean;
  omitLoopVerifyPrompt?: boolean;
  stageVerifyPrompt?: string;
  omitStageVerifyPrompt?: boolean;
  /** Write the actual starter YAML and MD files instead of the synthetic definitions. */
  useCanonicalPipelines?: boolean;
  /** Launch returns a null worktree path; the test provisions it later, like the real setup stage. */
  deferWorktreeProvisioning?: boolean;
}

const withRig = <A, E, R>(body: (rig: Rig) => Effect.Effect<A, E, R>, options: RigOptions = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    // realPath: macOS temp dirs live under the /var -> /private/var symlink and the
    // config path guards compare resolved paths. Not scoped: reconcile fibers can
    // still be writing when the test ends, and a scoped rmdir would fail non-empty.
    const baseDir = yield* fs.realPath(
      options.stateDir ?? (yield* fs.makeTempDirectory({ prefix: "t3code-pipeline-runs-" })),
    );
    yield* Effect.addFinalizer(() =>
      options.stateDir === undefined
        ? fs.remove(baseDir, { recursive: true, force: true }).pipe(Effect.ignore)
        : Effect.void,
    );
    const layerConfig = Layer.mergeAll(
      NodeCrypto.layer,
      Layer.fresh(ServerConfig.layerTest(process.cwd(), baseDir)),
    );
    // Write the config files where this ServerConfig reads them.
    let capturedStateDir = "";
    yield* Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      capturedStateDir = stateDir;
      const path = yield* Path.Path;
      if (options.useCanonicalPipelines === true) {
        const [rootFile, ...includeFiles] = starterFiles;
        if (rootFile === undefined) return yield* Effect.die("Canonical starter has no root file");
        for (const file of [...includeFiles, rootFile]) {
          const destination = path.join(stateDir, file.path);
          yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
          yield* fs.writeFileString(destination, file.text);
        }
      } else {
        yield* fs.writeFileString(
          path.join(stateDir, PIPELINES_FILE_NAME),
          toYaml({
            stageSuffix: suffixes.stageSuffix,
            autoStageSuffix: suffixes.autoStageSuffix,
            ...(options.omitLoopSuffix === true
              ? {}
              : { loopSuffix: options.loopSuffix ?? suffixes.loopSuffix }),
            ...(options.omitLoopVerifyPrompt === true
              ? {}
              : { loopVerifyPrompt: options.loopVerifyPrompt ?? suffixes.loopVerifyPrompt }),
            ...(options.omitStageVerifyPrompt === true
              ? {}
              : { stageVerifyPrompt: options.stageVerifyPrompt ?? suffixes.stageVerifyPrompt }),
            pipelines: definitions.pipelines,
          }),
        );
      }
      if (options.runsFile !== undefined) {
        yield* fs.writeFileString(path.join(stateDir, PIPELINE_RUNS_FILE_NAME), options.runsFile);
      }
    }).pipe(Effect.provide(layerConfig));

    const threads = new Map<ThreadId, RigThread>();
    threads.set(ownerId, makeRigThread("Owner"));
    for (const [threadId, thread] of options.seedThreads ?? []) threads.set(threadId, thread);
    const sent: Array<ThreadManagementService.ThreadManagementSendInput> = [];
    const interrupts: Array<ThreadId> = [];
    const launched: Array<{ input: LaunchInput; threadId: ThreadId }> = [];
    const files = new Map<string, string>();
    const existingPaths = new Set<string>();
    const closed: Array<ThreadId> = [];
    const failLaunches = { count: 0 };
    const storedDrained = { count: 0 };
    const stored = new Map<ThreadId, Array<{ event: OrchestrationV2DomainEvent }>>();
    for (const [threadId, event] of options.seedStored ?? []) {
      const list = stored.get(threadId) ?? [];
      list.push({ event });
      stored.set(threadId, list);
    }
    const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
    const signals = yield* Queue.unbounded<void>();
    let threadCounter = 0;
    let runCounter = 0;
    let ordinal = 0;
    let commandCounter = 0;

    const shellOf = (threadId: ThreadId) => {
      const thread = threads.get(threadId);
      if (thread === undefined) return null;
      return {
        title: thread.title,
        projectId: thread.projectId,
        activeRunId: thread.activeRunId,
        pendingRuntimeRequest: null,
        deletedAt: thread.deletedAt,
        modelSelection: thread.modelSelection,
        worktreePath: thread.worktreePath,
        status: thread.status,
        lastErrorClass: thread.lastErrorClass,
        usageLimitResetAt: thread.usageLimitResetAt,
        limitRecovery: null,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        settledAt: thread.settledAt,
      };
    };

    const layerFakes = Layer.mergeAll(
      PipelineDefinitions.layer,
      Layer.succeed(
        PipelineReportsExclude.PipelineReportsExclude,
        PipelineReportsExclude.PipelineReportsExclude.of({ ensure: Effect.void }),
      ),
      Layer.succeed(
        PipelineService.PipelineEventSource,
        PipelineService.PipelineEventSource.of({
          streamDomainEvents: Stream.fromPubSub(events),
          streamStoredEventsFrom: ((input: { readonly threadId?: ThreadId | undefined }) =>
            Stream.unwrap(
              Effect.sync(() => {
                const list =
                  input?.threadId === undefined ? [] : (stored.get(input.threadId) ?? []);
                return Stream.fromIterable(list).pipe(
                  Stream.ensuring(
                    Effect.gen(function* () {
                      if (list.length > 0) {
                        // Fires after the seed's runForEach has applied every element.
                        storedDrained.count += 1;
                        yield* Queue.offer(signals, void 0);
                      }
                    }),
                  ),
                );
              }),
            )) as never,
        }),
      ),
      Layer.succeed(
        PipelineService.PipelineModelCatalog,
        PipelineService.PipelineModelCatalog.of({
          slugsForInstance: () => Effect.succeed(["claude-sonnet-4-6", "claude-haiku-4-5"]),
        }),
      ),
      Layer.succeed(
        PipelineService.PipelineThreadAccess,
        PipelineService.PipelineThreadAccess.of({
          getThreadShell: (threadId) => Effect.sync(() => shellOf(threadId)),
          hasQueuedHumanTurn: (threadId) =>
            Effect.sync(() => threads.get(threadId)?.queuedHumanTurn === true),
          sendToThread: (input) =>
            Effect.sync(() => {
              sent.push(input);
              const thread = threads.get(input.threadId);
              if (thread !== undefined) {
                thread.activeRunId = RunId.make(`run-${(runCounter += 1)}`);
                thread.status = "running";
              }
            }).pipe(Effect.andThen(Queue.offer(signals, void 0)), Effect.asVoid),
          closeThread: (input) =>
            Effect.sync(() => {
              closed.push(input.threadId);
              const thread = threads.get(input.threadId);
              if (thread !== undefined) {
                thread.settledAt = DateTime.makeUnsafe("2026-12-28T00:00:00.000Z");
              }
            }).pipe(Effect.andThen(Queue.offer(signals, void 0)), Effect.asVoid),
          // The service discards the interrupt result; the fake records the
          // interrupt and clears the active turn. The result value is a cast
          // because a real one needs the orchestrator's dispatch objects.
          interruptThread: (input) =>
            Effect.sync(() => {
              interrupts.push(input.threadId);
              const thread = threads.get(input.threadId);
              if (thread !== undefined) {
                thread.activeRunId = null;
                thread.status = "idle";
              }
            }).pipe(
              Effect.andThen(Queue.offer(signals, void 0)),
              Effect.as({
                type: "interrupt_requested",
              } as unknown as ThreadManagementService.ThreadManagementInterruptResult),
            ),
        }),
      ),
      Layer.succeed(
        PipelineService.PipelineRunLaunch,
        PipelineService.PipelineRunLaunch.of({
          launchThread: (input) =>
            Effect.gen(function* () {
              if (failLaunches.count > 0) {
                failLaunches.count -= 1;
                yield* Queue.offer(signals, void 0);
                return yield* new PipelineError({ message: "launch failed (fake)" });
              }
              threadCounter += 1;
              const threadId = ThreadId.make(`thread-${threadCounter}`);
              const worktreePath =
                input.workspaceStrategy.type === "worktree"
                  ? options.deferWorktreeProvisioning === true
                    ? null
                    : `/fake/worktree-${threadCounter}`
                  : input.workspaceStrategy.type === "existing_worktree"
                    ? input.workspaceStrategy.worktreePath
                    : null;
              if (worktreePath !== null) existingPaths.add(worktreePath);
              const thread = makeRigThread(input.title);
              thread.projectId = input.projectId;
              thread.modelSelection = input.modelSelection;
              thread.runtimeMode = input.runtimeMode;
              thread.interactionMode = input.interactionMode;
              thread.worktreePath = worktreePath;
              if (input.initialText !== undefined) {
                thread.activeRunId = RunId.make(`run-${(runCounter += 1)}`);
                thread.status = "running";
              }
              threads.set(threadId, thread);
              launched.push({ input, threadId });
              yield* Queue.offer(signals, void 0);
              return { threadId, worktreePath };
            }),
        }),
      ),
      Layer.succeed(
        PipelineService.PipelineRunFiles,
        PipelineService.PipelineRunFiles.of({
          projectRoot: () => Effect.succeed("/fake/project"),
          pathExists: (absolutePath) => Effect.succeed(existingPaths.has(absolutePath)),
          readTextFile: (absolutePath) => Effect.succeed(files.get(absolutePath) ?? null),
          writeTextFile: (absolutePath, contents) =>
            Effect.sync(() => {
              files.set(absolutePath, contents);
            }).pipe(Effect.asVoid),
          appendTextFile: (absolutePath, contents) =>
            Effect.sync(() => {
              files.set(absolutePath, (files.get(absolutePath) ?? "") + contents);
            }).pipe(Effect.asVoid),
        }),
      ),
      Layer.succeed(
        PipelineService.PipelineChildLaunch,
        PipelineService.PipelineChildLaunch.of({
          spawnSubAgent: () => Effect.die("spawnSubAgent is not exercised by run tests"),
        }),
      ),
    );

    const fakesWithConfig = layerFakes.pipe(Layer.provide(layerConfig));
    const serviceLayer = PipelineService.layerWithSeams.pipe(
      Layer.provide(Layer.mergeAll(fakesWithConfig, layerConfig)),
    );

    return yield* PipelineService.PipelineService.pipe(
      Effect.flatMap((service) => {
        const publish = (event: OrchestrationV2DomainEvent) => PubSub.publish(events, event);
        const finishTurn = (threadId: ThreadId, text: string | null, status = "completed") =>
          Effect.gen(function* () {
            const thread = threads.get(threadId);
            if (thread === undefined) return yield* Effect.die(`no fake thread ${threadId}`);
            thread.activeRunId = null;
            thread.status = status as OrchestrationV2ShellThreadStatus;
            if (text !== null) {
              const event = messageEvent(threadId, text);
              const list = stored.get(threadId) ?? [];
              list.push({ event });
              stored.set(threadId, list);
              yield* publish(event);
            }
            ordinal += 1;
            yield* publish(runEvent(threadId, status, ordinal));
          });
        const getRun = () => Effect.map(service.current, (snapshot) => snapshot.runs[0]);
        const getRuns = () => Effect.map(service.current, (snapshot) => snapshot.runs);
        const waitForRun = (predicate: (run: PipelineRunState) => boolean) =>
          service.subscribe.pipe(
            Stream.map((snapshot) => snapshot.runs[0]),
            Stream.filter((run): run is PipelineRunState => run !== undefined && predicate(run)),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
        /** Blocks on real signals from the fakes instead of spinning on yields. */
        const waitFor = (cond: () => boolean) =>
          Effect.gen(function* () {
            for (let i = 0; i < 10000; i += 1) {
              if (cond()) return;
              yield* Queue.take(signals);
            }
            return yield* Effect.die("waitFor timed out");
          });
        const waitForThreadState = (threadId: ThreadId) =>
          service.subscribe.pipe(
            Stream.map((snapshot) => snapshot.threads),
            Stream.filter((states) => states.some((state) => state.threadId === threadId)),
            Stream.runHead,
            Effect.asVoid,
          );
        const waitForThreadStateGone = (threadId: ThreadId) =>
          service.subscribe.pipe(
            Stream.map((snapshot) => snapshot.threads),
            Stream.filter((states) => !states.some((state) => state.threadId === threadId)),
            Stream.runHead,
            Effect.asVoid,
          );
        const rig: Rig = {
          service,
          stateDir: capturedStateDir,
          threads,
          sent,
          interrupts,
          launched,
          files,
          existingPaths,
          closed,
          failLaunches,
          storedDrained,
          publish,
          finishTurn,
          startRun: (extra = {}) =>
            service.startRun({
              commandId: CommandId.make(`command:${(commandCounter += 1)}`),
              pipelineId: goal,
              input: "Fix the login bug",
              maxCycles: 3,
              ownerThreadId: ownerId,
              ...extra,
            }),
          getRun,
          getRuns,
          waitForRun,
          waitFor,
          waitForThreadState,
          waitForThreadStateGone,
          // Title-based lookup: a failed worker never launches a verifier, so
          // launches do not alternate worker/verifier.
          provisionWorktree: (threadId, path) => {
            const thread = threads.get(threadId);
            if (thread !== undefined) thread.worktreePath = path;
            existingPaths.add(path);
          },
          workerId: (cycle, name = "Goal") => {
            const ownerTitle = threads.get(ownerId)?.title;
            return (
              launched.find((l) => l.input.title === workerThreadTitle(name, cycle, ownerTitle))
                ?.threadId ?? ThreadId.make("missing")
            );
          },
          verifierId: (cycle, name = "Goal") => {
            const ownerTitle = threads.get(ownerId)?.title;
            return (
              launched.find((l) => l.input.title === verifierThreadTitle(name, cycle, ownerTitle))
                ?.threadId ?? ThreadId.make("missing")
            );
          },
        };
        return body(rig);
      }),
      Effect.provide(serviceLayer),
    );
  });

const progressPath = (workspace: string) => `${workspace}/.pipeline-reports/loop-progress.md`;
const runDir = (runId: string) => `/fake/project/.pipeline-reports/runs/${runId}`;

/** Drives one full cycle: the worker finishes, the verifier replies with the given verdict line. */
const driveCycle = (
  rig: Rig,
  cycle: number,
  workerText: string,
  verifierText: string,
  options: { progress?: string } = {},
) =>
  Effect.gen(function* () {
    const workerId = rig.workerId(cycle);
    if (options.progress !== undefined) {
      const worker = rig.threads.get(workerId);
      if (worker === undefined) return yield* Effect.die(`no worker for cycle ${cycle}`);
      rig.files.set(progressPath(worker.worktreePath ?? "/fake/project"), options.progress);
    }
    yield* rig.waitForThreadState(workerId);
    yield* rig.finishTurn(workerId, workerText);
    yield* rig.waitForRun((run) => run.status === "verifying" && run.cycle === cycle);
    yield* rig.finishTurn(rig.verifierId(cycle), verifierText);
  });

const waitForCanonicalStage = (rig: Rig, worker: ThreadId, stageId: string) =>
  rig.service.subscribe.pipe(
    Stream.map((snapshot) => snapshot.threads.find((state) => state.threadId === worker)?.stageId),
    Stream.filter((current) => current === stageId),
    Stream.runHead,
    Effect.asVoid,
  );

/** Drives a canonical cycle whose only verification is the independent loop verifier. */
const driveCanonicalCycle = (rig: Rig, cycle: number, pipelineName: string, workerId?: ThreadId) =>
  Effect.gen(function* () {
    const worker = workerId ?? rig.workerId(cycle, pipelineName);
    yield* rig.waitForThreadState(worker);
    yield* rig.finishTurn(worker, "PIPELINE: DONE");
    yield* waitForCanonicalStage(rig, worker, "done");
    yield* rig.finishTurn(worker, "PIPELINE: DONE");
    yield* rig.waitForRun((run) => run.status === "verifying" && run.cycle === cycle);
    yield* rig.finishTurn(rig.verifierId(cycle, pipelineName), "PIPELINE: VERIFIED");
    return worker;
  });

it.layer(NodeServices.layer)("PipelineService loop runs", (it) => {
  it.effect("rejects loop starter pipelines as loop targets before launching threads", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        for (const pipelineId of [loop, loopDirect]) {
          const result = yield* Effect.result(rig.startRun({ pipelineId }));
          assert.isTrue(Result.isFailure(result));
          if (Result.isFailure(result)) {
            assert.include(result.failure.message, "cannot be loop targets");
          }
        }
        assert.deepEqual(yield* rig.getRuns(), []);
        assert.lengthOf(rig.launched, 0);
      }),
    ),
  );

  it.effect("live verifier launch dispatches a native detached sub-agent", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread-worker-live");
      const parentRunId = RunId.make("run-worker-live");
      const parentNodeId = NodeId.make("node-worker-root");
      const childThreadId = ThreadId.make("thread-verifier-live");
      let dispatched: unknown;
      let readFilter: unknown;
      const threads = {
        getThreadRecords: (threadId: ThreadId, fields: unknown, filter: unknown) =>
          Effect.sync(() => {
            assert.equal(threadId, parentThreadId);
            assert.deepEqual(fields, ["runs"]);
            readFilter = filter;
            return { runs: [{ id: parentRunId, rootNodeId: parentNodeId }] };
          }),
        dispatch: (command: unknown) =>
          Effect.sync(() => {
            dispatched = command;
            return {
              sequence: 1,
              storedEvents: [
                {
                  event: {
                    type: "subagent.updated",
                    payload: { origin: "app_owned", childThreadId },
                  },
                },
                {
                  event: {
                    type: "thread.created",
                    payload: {
                      id: childThreadId,
                      worktreePath: "/fake/project",
                      lineage: { parentThreadId, relationshipToParent: "subagent" },
                    },
                  },
                },
              ],
            };
          }),
      } as unknown as Pick<
        ThreadManagementService.ThreadManagementServiceShape,
        "getThreadRecords" | "dispatch"
      >;
      const input = {
        commandId: CommandId.make("command:subagent-launch-live"),
        parentThreadId,
        title: "Goal · verify 1",
        prompt: "Verify cycle 1.",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      } satisfies PipelineService.DetachedVerifierLaunchInput;

      const launched = yield* PipelineService.launchDetachedVerifier(threads, input);

      assert.deepEqual(readFilter, { latestRunLimit: 1 });
      assert.deepEqual(dispatched, {
        type: "delegated_task.request",
        commandId: input.commandId,
        parentThreadId,
        parentRunId,
        parentNodeId,
        task: "Verify cycle 1.",
        title: "Goal · verify 1",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "system",
        creationSource: "server",
      });
      assert.deepEqual(launched, { threadId: childThreadId, worktreePath: "/fake/project" });
    }),
  );

  it.effect("rejects new runs when either required loop prompt is missing", () =>
    Effect.gen(function* () {
      for (const options of [{ omitLoopSuffix: true }, { omitLoopVerifyPrompt: true }]) {
        yield* withRig(
          (rig) =>
            Effect.gen(function* () {
              const result = yield* Effect.result(rig.startRun());
              assert.isTrue(Result.isFailure(result));
              if (Result.isFailure(result)) {
                assert.include(result.failure.message, "require loopSuffix and loopVerifyPrompt");
              }
              assert.deepEqual(yield* rig.getRuns(), []);
              assert.lengthOf(rig.launched, 0);
            }),
          options,
        );
      }
    }),
  );

  it.effect("fails a persisted run before launching when a required prompt is missing", () =>
    withRig(
      (rig) =>
        Effect.gen(function* () {
          const failed = yield* rig.waitForRun((run) => run.status === "failed");
          assert.include(failed.detail ?? "", "require loopSuffix and loopVerifyPrompt");
          assert.lengthOf(rig.launched, 0);
        }),
      {
        runsFile: JSON.stringify({
          runs: [makeRunRecord({ status: "running", workerThreadId: null })],
        }),
        omitLoopVerifyPrompt: true,
      },
    ),
  );

  it.effect(
    "a verified cycle launches the next worker in a new thread, in the starting workspace and group",
    () =>
      withRig((rig) =>
        Effect.gen(function* () {
          const started = yield* rig.startRun({ maxCycles: 3 });
          const runId = started.runId;
          yield* rig.waitForRun((run) => run.workerThreadId !== null);
          yield* rig.waitFor(() => rig.sent.length === 1);
          const running = yield* rig.getRun();
          assert.equal(running!.cycle, 1);
          assert.equal(running!.status, "running");
          assert.equal(rig.launched.length, 1);
          const workerLaunch = rig.launched[0]!;
          assert.equal(workerLaunch.input.title, "Owner · Goal · cycle 1");
          assert.isUndefined(workerLaunch.input.parentThreadId);
          assert.deepEqual(workerLaunch.input.group, { id: `run-${runId}`, name: "Loop: Goal" });
          assert.deepEqual(workerLaunch.input.workspaceStrategy, { type: "root" });
          assert.include(rig.sent[0]!.text, "This is cycle 1 of 3 of a loop run");
          assert.include(rig.sent[0]!.text, "in a fresh thread each cycle");
          assert.include(rig.sent[0]!.text, "## Progress so far");

          yield* driveCycle(rig, 1, "PIPELINE: DONE", "PIPELINE: VERIFIED");

          yield* rig.waitForRun((run) => run.cycle === 2 && run.workerThreadId !== null);
          yield* rig.waitFor(() => rig.launched.length === 3);
          yield* rig.waitFor(() => rig.closed.length >= 2);
          const advanced = yield* rig.getRun();
          assert.equal(advanced!.status, "running");
          assert.equal(advanced!.totals.verified, 1);
          assert.equal(advanced!.history.length, 1);
          assert.equal(advanced!.history[0]!.outcome, "verified");
          assert.equal(rig.launched[2]!.input.title, "Owner · Goal · cycle 2");
          assert.notEqual(rig.launched[2]!.threadId, rig.launched[0]!.threadId);
          assert.equal(rig.launched[1]!.input.parentThreadId, rig.launched[0]!.threadId);
          assert.isUndefined(rig.launched[2]!.input.parentThreadId);
          // The finished cycle's threads are settled once the next worker exists.
          assert.include(rig.closed, rig.launched[0]!.threadId);
          assert.include(rig.closed, rig.launched[1]!.threadId);
          // …and the finished worker left its pipeline, so the state file does not grow.
          yield* rig.waitForThreadStateGone(rig.launched[0]!.threadId);
          const snapshot = yield* rig.service.current;
          assert.isUndefined(
            snapshot.threads.find((state) => state.threadId === rig.launched[0]!.threadId),
          );
        }),
      ),
  );

  it.effect(
    "loop suffix takes one task when analysis finds several and preserves the no-task exit",
    () =>
      withRig((rig) =>
        Effect.gen(function* () {
          yield* rig.startRun({ maxCycles: 1 });
          yield* rig.waitFor(() => rig.sent.length === 1);
          const prompt = rig.sent[0]!.text;
          assert.include(prompt, "analyze the request for the next task");
          assert.include(prompt, "work on exactly one task in this cycle, not all of them");
          assert.include(
            prompt,
            "record the others as remaining in your progress for the next cycle",
          );
          assert.include(prompt, "If you find nothing left to do for the request, say so there");
          assert.include(prompt, "overrides any broader stage or goal wording");
          assert.include(prompt, "Remaining tasks are not a FAILED or WAITING condition");
          assert.include(prompt, "A stage-level DONE means the selected cycle task");
        }),
      ),
  );

  it.effect("the verifier is launched into the worktree the worker moved to", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        yield* rig.startRun({ worker: { baseRef: "main" } });
        yield* rig.waitForRun((run) => run.workerThreadId !== null);
        const workerId = rig.workerId(1);
        // Cycle 1 created the starting worktree; the record stores its path.
        const created = yield* rig.getRun();
        assert.deepEqual(created!.workspace, { type: "worktree", path: "/fake/worktree-1" });
        assert.deepEqual(rig.launched[0]!.input.workspaceStrategy, {
          type: "worktree",
          baseRef: "main",
        });
        // The worker moved to another worktree mid-cycle.
        const worker = rig.threads.get(workerId);
        if (worker === undefined) return yield* Effect.die("no worker thread");
        worker.worktreePath = "/fake/other-worktree";
        rig.existingPaths.add("/fake/other-worktree");
        yield* rig.waitForThreadState(workerId);
        yield* rig.finishTurn(workerId, "PIPELINE: DONE");
        yield* rig.waitForRun((run) => run.status === "verifying");
        yield* rig.waitFor(() => rig.launched.length === 2);
        assert.deepEqual(rig.launched[1]!.input.workspaceStrategy, {
          type: "existing_worktree",
          worktreePath: "/fake/other-worktree",
        });
        // The next cycle's worker reuses the run's starting worktree.
        yield* rig.finishTurn(rig.verifierId(1), "PIPELINE: VERIFIED");
        yield* rig.waitForRun((run) => run.cycle === 2 && run.workerThreadId !== null);
        yield* rig.waitFor(() => rig.launched.length === 3);
        assert.deepEqual(rig.launched[2]!.input.workspaceStrategy, {
          type: "existing_worktree",
          worktreePath: "/fake/worktree-1",
        });
      }),
    ),
  );

  it.effect("a rejection's findings reach the next worker's prompt and the run directory", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        const started = yield* rig.startRun({ maxCycles: 3 });
        yield* rig.waitForRun((run) => run.workerThreadId !== null);
        yield* driveCycle(rig, 1, "PIPELINE: DONE", "PIPELINE: REJECTED: empty input unhandled");
        yield* rig.waitForRun((run) => run.cycle === 2 && run.workerThreadId !== null);
        const cycle2Worker = rig.workerId(2);
        yield* rig.waitFor(() => rig.sent.some((s) => s.threadId === cycle2Worker));
        const advanced = yield* rig.getRun();
        assert.equal(advanced!.totals.rejected, 1);
        assert.equal(advanced!.pendingFindings, "empty input unhandled");
        const prompt = rig.sent.find((s) => s.threadId === cycle2Worker)!.text;
        assert.include(prompt, "## Findings to address first");
        assert.include(prompt, "empty input unhandled");
        const verification = rig.files.get(`${runDir(started.runId)}/verification.md`);
        assert.include(verification ?? "", "## Cycle 1: rejected");
        assert.include(verification ?? "", "PIPELINE: REJECTED: empty input unhandled");
        const log = rig.files.get(`${runDir(started.runId)}/verification-log.md`);
        assert.include(log ?? "", "cycle=1");
        assert.include(log ?? "", "outcome=rejected");
        // The verifier's own prompt forbids file changes and scopes PR and cycle checks.
        const verifierPrompt = rig.launched[1]!.input.initialText ?? "";
        assert.include(verifierPrompt, "Do not change, create or delete any file");
        assert.include(verifierPrompt, "when the pipeline calls for one, pull request state");
        assert.include(
          verifierPrompt,
          "A stage-level DONE for one cycle task is not whole-request DONE",
        );
      }),
    ),
  );

  it.effect("the next worker's prompt carries the progress file the previous worker wrote", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        yield* rig.startRun({ maxCycles: 3 });
        yield* rig.waitForRun((run) => run.workerThreadId !== null);
        yield* driveCycle(rig, 1, "PIPELINE: DONE", "PIPELINE: VERIFIED", {
          progress: "OPEN: add tests for the empty input\nDONE: reproduced the bug",
        });
        yield* rig.waitForRun((run) => run.cycle === 2 && run.workerThreadId !== null);
        const cycle2Worker = rig.workerId(2);
        yield* rig.waitFor(() => rig.sent.some((s) => s.threadId === cycle2Worker));
        const prompt = rig.sent.find((s) => s.threadId === cycle2Worker)!.text;
        assert.include(prompt, "## Progress so far");
        assert.include(prompt, "OPEN: add tests for the empty input");
        // The server kept a copy in the run directory.
        const run = yield* rig.getRun();
        assert.include(
          rig.files.get(`${runDir(run!.runId)}/progress.md`) ?? "",
          "OPEN: add tests for the empty input",
        );
      }),
    ),
  );

  it.effect(
    "a missing progress file keeps the previous progress and says so in the next prompt",
    () =>
      withRig((rig) =>
        Effect.gen(function* () {
          yield* rig.startRun({ maxCycles: 3 });
          yield* rig.waitForRun((run) => run.workerThreadId !== null);
          yield* driveCycle(rig, 1, "PIPELINE: DONE", "PIPELINE: VERIFIED");
          yield* rig.waitForRun((run) => run.cycle === 2 && run.workerThreadId !== null);
          const cycle2Worker = rig.workerId(2);
          yield* rig.waitFor(() => rig.sent.some((s) => s.threadId === cycle2Worker));
          const advanced = yield* rig.getRun();
          assert.equal(advanced!.progressNote, "The last cycle left no progress file.");
          const prompt = rig.sent.find((s) => s.threadId === cycle2Worker)!.text;
          assert.include(prompt, "The last cycle left no progress file.");
        }),
      ),
  );

  it.effect("one DONE continues with a note; a second in a row ends the run", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        yield* rig.startRun({ maxCycles: 5 });
        yield* rig.waitForRun((run) => run.workerThreadId !== null);
        yield* driveCycle(rig, 1, "PIPELINE: DONE", "PIPELINE: DONE");
        yield* rig.waitForRun((run) => run.cycle === 2 && run.workerThreadId !== null);
        const advanced = yield* rig.getRun();
        assert.equal(advanced!.status, "running");
        assert.equal(advanced!.consecutiveDone, 1);
        assert.include(advanced!.pendingFindings ?? "", "found nothing left");
        yield* driveCycle(rig, 2, "PIPELINE: DONE", "PIPELINE: DONE");
        const ended = yield* rig.waitForRun((run) => run.status === "done");
        assert.equal(ended.consecutiveDone, 2);
        assert.include(ended.detail ?? "", "Two cycles in a row found nothing left");
      }),
    ),
  );

  it.effect("the cycle limit ends the run done", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        yield* rig.startRun({ maxCycles: 1 });
        yield* rig.waitForRun((run) => run.workerThreadId !== null);
        yield* driveCycle(rig, 1, "PIPELINE: DONE", "PIPELINE: VERIFIED");
        const ended = yield* rig.waitForRun((run) => run.status === "done");
        assert.include(ended.detail ?? "", "Reached the cycle limit of 1");
      }),
    ),
  );

  it.effect("two failed cycles then a verified one continue", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        yield* rig.startRun({ maxCycles: 5 });
        yield* rig.waitForRun((run) => run.workerThreadId !== null);
        yield* rig.waitForThreadState(rig.workerId(1));
        yield* rig.finishTurn(rig.workerId(1), "PIPELINE: FAILED: build broke");
        yield* rig.waitForRun((run) => run.cycle === 2 && run.workerThreadId !== null);
        yield* rig.waitForThreadState(rig.workerId(2));
        yield* rig.finishTurn(rig.workerId(2), "PIPELINE: FAILED: build broke again");
        const third = yield* rig.waitForRun(
          (run) => run.cycle === 3 && run.workerThreadId !== null,
        );
        assert.equal(third.consecutiveFailures, 2);
        assert.equal(third.status, "running");
        yield* driveCycle(rig, 3, "PIPELINE: DONE", "PIPELINE: VERIFIED");
        const recovered = yield* rig.waitForRun(
          (run) => run.cycle === 4 && run.workerThreadId !== null,
        );
        assert.equal(recovered.consecutiveFailures, 0);
        assert.equal(recovered.totals.failed, 2);
        assert.equal(recovered.totals.verified, 1);
      }),
    ),
  );

  it.effect("three failed cycles in a row end the run failed", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        yield* rig.startRun({ maxCycles: 5 });
        yield* rig.waitForRun((run) => run.workerThreadId !== null);
        for (const cycle of [1, 2, 3]) {
          yield* rig.waitForThreadState(rig.workerId(cycle));
          yield* rig.finishTurn(rig.workerId(cycle), `PIPELINE: FAILED: ${cycle}`);
          if (cycle < 3) {
            yield* rig.waitForRun((run) => run.cycle === cycle + 1 && run.workerThreadId !== null);
          }
        }
        const ended = yield* rig.waitForRun((run) => run.status === "failed");
        assert.include(ended.detail ?? "", "Three cycles failed in a row");
        assert.equal(ended.totals.failed, 3);
      }),
    ),
  );

  it.effect(
    "a usage-limit failure holds the run, counts nothing, and re-sends after the reset",
    () =>
      withRig((rig) =>
        Effect.gen(function* () {
          // No TestClock.setTime: a large jump makes Effect.sleep loops catch up
          // forever on this Effect version. Small adjust jumps are safe.
          const now = DateTime.toEpochMillis(yield* DateTime.now);
          yield* rig.startRun({ maxCycles: 3 });
          yield* rig.waitForRun((run) => run.workerThreadId !== null);
          const workerId = rig.workerId(1);
          const worker = rig.threads.get(workerId);
          if (worker === undefined) return yield* Effect.die("no worker thread");
          worker.lastErrorClass = "usage_limit";
          worker.usageLimitResetAt = DateTime.formatIso(DateTime.makeUnsafe(now + 10 * 60 * 1000));
          yield* rig.waitForThreadState(workerId);
          yield* rig.finishTurn(workerId, null, "failed");
          const held = yield* rig.waitForRun((run) => run.status === "waiting_limit");
          assert.equal(held.cycle, 1);
          assert.equal(held.totals.verified + held.totals.rejected + held.totals.failed, 0);
          assert.equal(held.history.length, 0);
          assert.equal(held.holdUntil, worker.usageLimitResetAt);
          // After the reset, the minute pass re-sends the stage to the same worker.
          yield* TestClock.adjust("11 minutes");
          const resumed = yield* rig.waitForRun((run) => run.status === "running");
          assert.equal(resumed.cycle, 1);
          assert.equal(resumed.workerThreadId, workerId);
          yield* rig.waitFor(() => rig.sent.length >= 2);
          const resend = rig.sent[rig.sent.length - 1]!;
          assert.equal(resend.threadId, workerId);
          assert.include(resend.text, "cut off by a provider usage limit");
        }),
      ),
  );

  it.effect("a failed worker launch records the cycle failed and the run advances", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        rig.failLaunches.count = 1;
        yield* rig.startRun({ maxCycles: 5 });
        const advanced = yield* rig.waitForRun(
          (run) => run.cycle === 2 && run.workerThreadId !== null,
        );
        assert.equal(advanced.totals.failed, 1);
        assert.equal(advanced.history[0]!.outcome, "failed");
        assert.equal(advanced.history[0]!.workerThreadId, null);
        assert.include(advanced.history[0]!.detail ?? "", "Worker launch failed");
        // The failed launch is not recorded in launched; only the cycle-2 worker is.
        yield* rig.waitFor(() => rig.launched.length === 1);
      }),
    ),
  );

  it.effect("three failed launches in a row end the run failed", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        rig.failLaunches.count = 10;
        yield* rig.startRun({ maxCycles: 10 });
        const ended = yield* rig.waitForRun((run) => run.status === "failed");
        assert.equal(ended.totals.failed, 3);
        assert.include(ended.detail ?? "", "Three cycles failed in a row");
      }),
    ),
  );

  it.effect(
    "a failed verifier launch records the cycle failed and the next cycle starts fresh",
    () =>
      withRig((rig) =>
        Effect.gen(function* () {
          yield* rig.startRun({ maxCycles: 5 });
          yield* rig.waitForRun((run) => run.workerThreadId !== null);
          rig.failLaunches.count = 1;
          yield* rig.waitForThreadState(rig.workerId(1));
          yield* rig.finishTurn(rig.workerId(1), "PIPELINE: DONE");
          const advanced = yield* rig.waitForRun(
            (run) => run.cycle === 2 && run.workerThreadId !== null,
          );
          assert.equal(advanced.totals.failed, 1);
          assert.equal(advanced.history[0]!.outcome, "failed");
          assert.include(advanced.history[0]!.detail ?? "", "Verifier launch failed");
          yield* rig.waitFor(() => rig.launched.length === 2);
        }),
      ),
  );

  it.effect("a verifier turn without a verdict gets one reminder, then the cycle fails", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        yield* rig.startRun({ maxCycles: 3 });
        yield* rig.waitForRun((run) => run.workerThreadId !== null);
        yield* rig.waitForThreadState(rig.workerId(1));
        yield* rig.finishTurn(rig.workerId(1), "PIPELINE: DONE");
        yield* rig.waitForRun((run) => run.status === "verifying");
        yield* rig.waitFor(() => rig.launched.length === 2);
        const verifierId = rig.verifierId(1);
        yield* rig.finishTurn(verifierId, "I checked the diff and the tests, all looks fine.");
        yield* rig.waitFor(() =>
          rig.sent.some(
            (s) => s.threadId === verifierId && s.text.includes("without a verdict line"),
          ),
        );
        const reminded = yield* rig.waitForRun((run) => run.verifierReminded);
        assert.equal(reminded.status, "verifying");
        yield* rig.finishTurn(verifierId, "Still no verdict line from me.");
        const advanced = yield* rig.waitForRun(
          (run) => run.cycle === 2 && run.workerThreadId !== null,
        );
        assert.equal(advanced.history[0]!.outcome, "failed");
        assert.include(advanced.history[0]!.detail ?? "", "no verdict line twice");
      }),
    ),
  );

  it.effect("a deleted worker thread records the cycle failed and the run advances", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        yield* rig.startRun({ maxCycles: 3 });
        yield* rig.waitForRun((run) => run.workerThreadId !== null);
        const workerId = rig.workerId(1);
        yield* rig.waitForThreadState(workerId);
        const worker = rig.threads.get(workerId);
        if (worker === undefined) return yield* Effect.die("no worker thread");
        worker.deletedAt = DateTime.makeUnsafe("2026-12-28T00:00:00.000Z");
        yield* rig.publish({ type: "thread.deleted", threadId: workerId } as never);
        const advanced = yield* rig.waitForRun(
          (run) => run.cycle === 2 && run.workerThreadId !== null,
        );
        assert.equal(advanced.totals.failed, 1);
        assert.equal(advanced.history[0]!.outcome, "failed");
        assert.include(advanced.history[0]!.detail ?? "", "worker thread was deleted");
      }),
    ),
  );

  it.effect("a restart while verifying resumes the run from the persisted record", () =>
    withRig(
      (rig) =>
        Effect.gen(function* () {
          const verifierId = ThreadId.make("thread-verifier");
          // Wait for the build-time seed replay to drain, then deliver the turn-end event.
          yield* rig.waitFor(() => rig.storedDrained.count > 0);
          yield* rig.publish(runEvent(verifierId, "completed", 1));
          const advanced = yield* rig.waitForRun(
            (run) => run.cycle === 2 && run.workerThreadId !== null,
          );
          assert.equal(advanced.totals.verified, 1);
          assert.equal(advanced.history[0]!.outcome, "verified");
          assert.isNotNull(advanced.workerThreadId);
        }),
      {
        runsFile: JSON.stringify({
          runs: [
            makeRunRecord({
              status: "verifying",
              workerThreadId: "thread-worker",
              verifierThreadId: "thread-verifier",
            }),
          ],
        }),
        seedThreads: [
          [
            ThreadId.make("thread-verifier"),
            { ...makeRigThread("Goal · verify 1"), status: "completed" },
          ],
        ],
        seedStored: [
          [
            ThreadId.make("thread-verifier"),
            messageEvent(ThreadId.make("thread-verifier"), "PIPELINE: VERIFIED"),
          ],
        ],
      },
    ),
  );

  it.effect("exposes the persisted runs in the snapshot", () =>
    withRig(
      (rig) =>
        Effect.gen(function* () {
          const runs = yield* rig.getRuns();
          assert.equal(runs.length, 1);
          assert.equal(runs[0]!.runId, "run-1");
          assert.equal(runs[0]!.input, "Fix the login bug");
          assert.equal(runs[0]!.ownerThreadId, ownerId);
        }),
      { runsFile: JSON.stringify({ runs: [makeRunRecord()] }) },
    ),
  );

  it.effect("sets aside a runs file it cannot read instead of overwriting it", () =>
    withRig(
      (rig) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          assert.isUndefined(yield* rig.getRun());
          const asideNames = (yield* fs.readDirectory(rig.stateDir)).filter((name) =>
            name.startsWith(`${PIPELINE_RUNS_FILE_NAME}.corrupt-`),
          );
          assert.lengthOf(asideNames, 1);
          assert.equal(
            yield* fs.readFileString(path.join(rig.stateDir, asideNames[0]!)),
            `{ "runs": "not a list" }`,
          );
        }),
      { runsFile: `{ "runs": "not a list" }` },
    ),
  );

  it.effect("purges ended runs past the retention window on load", () =>
    withRig(
      (rig) =>
        Effect.gen(function* () {
          // The test clock starts at the epoch, so pre-epoch timestamps are old.
          const runs = yield* rig.getRuns();
          assert.deepEqual(runs.map((run) => run.runId).sort(), ["run-live", "run-recent"]);
        }),
      {
        runsFile: JSON.stringify({
          runs: [
            makeRunRecord({
              runId: "run-live",
              status: "running",
              updatedAt: "1969-12-01T00:00:00.000Z",
            }),
            makeRunRecord({
              runId: "run-old-done",
              status: "done",
              updatedAt: "1969-12-20T00:00:00.000Z",
            }),
            makeRunRecord({
              runId: "run-recent",
              status: "failed",
              updatedAt: "1969-12-31T00:00:00.000Z",
            }),
            makeRunRecord({
              runId: "run-old-stopped",
              status: "stopped",
              updatedAt: "1969-12-15T00:00:00.000Z",
            }),
          ],
        }),
      },
    ),
  );

  it.effect("history holds at most 20 cycles", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        yield* rig.startRun({ maxCycles: 21 });
        yield* rig.waitForRun((run) => run.workerThreadId !== null);
        for (let cycle = 1; cycle <= 21; cycle += 1) {
          yield* driveCycle(rig, cycle, "PIPELINE: DONE", "PIPELINE: VERIFIED");
          if (cycle < 21) {
            yield* rig.waitForRun((run) => run.cycle === cycle + 1 && run.workerThreadId !== null);
          }
        }
        const ended = yield* rig.waitForRun((run) => run.status === "done");
        assert.equal(ended.history.length, 20);
        assert.equal(ended.history[0]!.cycle, 2);
        assert.equal(ended.history[19]!.cycle, 21);
        assert.equal(ended.totals.verified, 21);
      }),
    ),
  );

  it.effect("direct mode nests fresh verifiers under its reused worker", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        yield* rig.startRun({ pipelineId: direct, maxCycles: 3 });
        const first = yield* rig.waitForRun((run) => run.workerThreadId !== null);
        const workerId = first.workerThreadId!;
        yield* rig.waitForThreadState(workerId);
        yield* rig.finishTurn(workerId, "PIPELINE: DONE");
        const firstVerification = yield* rig.waitForRun(
          (run) => run.status === "verifying" && run.verifierThreadId !== null,
        );
        const firstVerifier = firstVerification.verifierThreadId!;
        yield* rig.finishTurn(firstVerifier, "PIPELINE: VERIFIED");
        yield* rig.waitForRun(
          (run) => run.cycle === 2 && run.status === "running" && run.workerThreadId === workerId,
        );

        const firstFreshSend = rig.sent.find(
          (send) => send.threadId === workerId && send.freshContext === true,
        );
        assert.include(firstFreshSend!.text, "cycle 2 of 3");
        assert.include(firstFreshSend!.text, "with fresh provider context in the same thread");
        assert.notInclude(firstFreshSend!.text, "in a fresh thread each cycle");
        assert.equal(
          rig.launched.filter((launch) => launch.input.title.includes(" · cycle ")).length,
          1,
        );
        assert.equal(rig.sent.filter((send) => send.threadId === ownerId).length, 0);

        yield* rig.finishTurn(workerId, "PIPELINE: DONE");
        const secondVerification = yield* rig.waitForRun(
          (run) => run.cycle === 2 && run.status === "verifying" && run.verifierThreadId !== null,
        );
        const secondVerifier = secondVerification.verifierThreadId!;
        assert.notEqual(secondVerifier, firstVerifier);
        yield* rig.finishTurn(secondVerifier, "PIPELINE: VERIFIED");
        yield* rig.waitForRun(
          (run) => run.cycle === 3 && run.status === "running" && run.workerThreadId === workerId,
        );

        assert.equal(
          rig.sent.filter((send) => send.threadId === workerId && send.freshContext === true)
            .length,
          2,
        );
        assert.deepEqual(
          rig.launched
            .filter((launch) => launch.input.title.includes(" · verify "))
            .map((launch) => launch.input.parentThreadId),
          [workerId, workerId],
        );
        assert.equal(
          rig.launched.filter((launch) => launch.input.title.includes(" · cycle ")).length,
          1,
        );
        assert.equal(rig.sent.filter((send) => send.threadId === ownerId).length, 0);
      }),
    ),
  );

  it.effect("canonical goal keeps stage verification beside the independent loop verifier", () =>
    withRig(
      (rig) =>
        Effect.gen(function* () {
          yield* rig.startRun({ pipelineId: goal, maxCycles: 1 });
          yield* rig.waitForRun((run) => run.workerThreadId !== null);
          const worker = rig.workerId(1, "Goal");
          yield* rig.waitForThreadState(worker);
          yield* rig.finishTurn(worker, "PIPELINE: DONE");

          yield* rig.waitFor(() =>
            rig.sent.some((input) => input.text.startsWith('Verify the "Work" stage')),
          );
          const stageVerification = rig.sent.find((input) =>
            input.text.startsWith('Verify the "Work" stage'),
          )!;
          assert.include(
            stageVerification.text,
            "Acceptance criteria: Is the work assigned in the worker turn achieved: Fix the login bug?",
          );
          assert.include(stageVerification.text, ".pipeline-reports/work.verify.md");
          assert.isFalse(stageVerification.text.endsWith("\n"));

          yield* rig.finishTurn(worker, "PIPELINE: VERIFIED");
          yield* waitForCanonicalStage(rig, worker, "done");
          yield* rig.finishTurn(worker, "PIPELINE: DONE");
          yield* rig.waitForRun(
            (run) => run.status === "verifying" && run.verifierThreadId !== null,
          );

          const verifier = rig.verifierId(1, "Goal");
          const independent = rig.launched.find(
            (launch) => launch.input.title === verifierThreadTitle("Goal", 1, "Owner"),
          )!;
          assert.equal(independent.input.parentThreadId, worker);
          yield* rig.finishTurn(verifier, "PIPELINE: VERIFIED");

          const ended = yield* rig.waitForRun((run) => run.status === "done");
          assert.equal(ended.totals.verified, 1);
          assert.equal(rig.sent.filter((input) => input.text.startsWith('Verify the "')).length, 1);
        }),
      { useCanonicalPipelines: true },
    ),
  );

  it.effect("canonical goal-loop runs owner cycles without stage verifier turns", () =>
    withRig(
      (rig) =>
        Effect.gen(function* () {
          yield* rig.startRun({ pipelineId: PipelineId.make("goal-loop"), maxCycles: 2 });
          yield* rig.waitForRun((run) => run.workerThreadId !== null);
          const first = yield* driveCanonicalCycle(rig, 1, "Goal loop");

          yield* rig.waitForRun((run) => run.cycle === 2 && run.workerThreadId !== null);
          const second = rig.workerId(2, "Goal loop");
          assert.notEqual(second, first);
          yield* driveCanonicalCycle(rig, 2, "Goal loop", second);

          const ended = yield* rig.waitForRun((run) => run.status === "done");
          assert.equal(ended.totals.verified, 2);
          assert.equal(rig.sent.filter((input) => input.text.startsWith('Verify the "')).length, 0);
          assert.deepEqual(
            rig.launched
              .filter((launch) => launch.input.title.includes(" · verify "))
              .map((launch) => launch.input.parentThreadId),
            [first, second],
          );
        }),
      { useCanonicalPipelines: true },
    ),
  );

  it.effect("canonical goal-loop-direct reuses its worker without stage verifier turns", () =>
    withRig(
      (rig) =>
        Effect.gen(function* () {
          yield* rig.startRun({ pipelineId: PipelineId.make("goal-loop-direct"), maxCycles: 2 });
          yield* rig.waitForRun((run) => run.workerThreadId !== null);
          const worker = yield* driveCanonicalCycle(rig, 1, "Goal loop direct");

          yield* rig.waitForRun(
            (run) => run.cycle === 2 && run.status === "running" && run.workerThreadId === worker,
          );
          assert.isTrue(
            rig.sent.some(
              (input) =>
                input.threadId === worker &&
                input.freshContext === true &&
                input.text.includes("cycle 2 of 2"),
            ),
          );
          yield* driveCanonicalCycle(rig, 2, "Goal loop direct", worker);

          const ended = yield* rig.waitForRun((run) => run.status === "done");
          assert.equal(ended.totals.verified, 2);
          assert.equal(rig.sent.filter((input) => input.text.startsWith('Verify the "')).length, 0);
          assert.deepEqual(
            rig.launched
              .filter((launch) => launch.input.title.includes(" · verify "))
              .map((launch) => launch.input.parentThreadId),
            [worker, worker],
          );
        }),
      { useCanonicalPipelines: true },
    ),
  );

  it.effect("direct mode keeps human approval without waking an owner agent", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        const started = yield* rig.startRun({ pipelineId: directGated, maxCycles: 2 });
        const running = yield* rig.waitForRun((run) => run.workerThreadId !== null);
        const workerId = running.workerThreadId!;
        yield* rig.waitForThreadState(workerId);
        yield* rig.finishTurn(workerId, "PIPELINE: DONE");
        const waiting = yield* rig.waitForRun(
          (run) => run.waiting?.kind === "approval" && run.waiting.ownerNotified,
        );
        assert.equal(waiting.waiting?.ownerNotified, true);
        assert.equal(rig.sent.filter((send) => send.threadId === ownerId).length, 0);

        yield* rig.service.approveRunStage({ runId: started.runId, requestedBy: null });
        const snapshot = yield* rig.service.current;
        assert.equal(
          snapshot.threads.find((thread) => thread.threadId === workerId)?.stageId,
          work,
        );
        assert.equal(rig.sent.filter((send) => send.threadId === ownerId).length, 0);
      }),
    ),
  );

  it.effect(
    "an approval gate wakes the owner once with the stage report, and approveRunStage starts the next stage",
    () =>
      withRig((rig) =>
        Effect.gen(function* () {
          const started = yield* rig.startRun({ pipelineId: gated, maxCycles: 3 });
          yield* rig.waitForRun((run) => run.workerThreadId !== null);
          const worker = rig.workerId(1, "Gated");
          rig.files.set("/fake/project/.pipeline-reports/plan.md", "The plan: fix login.");
          yield* rig.waitForThreadState(worker);
          yield* rig.finishTurn(worker, "PIPELINE: DONE");

          const waiting = yield* rig.waitForRun(
            (run) => run.waiting?.kind === "approval" && run.waiting.ownerNotified,
          );
          assert.equal(waiting.status, "waiting_input");
          const wakes = rig.sent.filter((s) => s.threadId === ownerId);
          assert.equal(wakes.length, 1);
          assert.include(wakes[0]!.text, "approval gate");
          assert.include(wakes[0]!.text, "The plan: fix login.");

          yield* rig.service.approveRunStage({ runId: started.runId, requestedBy: ownerId });
          yield* rig.waitForRun((run) => run.status === "running" && run.waiting === null);
          yield* rig.waitFor(() =>
            rig.sent.some(
              (s) => s.threadId === worker && s.text.includes("Work Fix the login bug"),
            ),
          );
          // The approve-triggered passes did not re-notify the owner.
          assert.equal(rig.sent.filter((s) => s.threadId === ownerId).length, 1);
        }),
      ),
  );

  it.effect(
    "a waiting worker wakes the owner once, and endRunCycle rejects the cycle with a reason",
    () =>
      withRig((rig) =>
        Effect.gen(function* () {
          const started = yield* rig.startRun({ maxCycles: 5 });
          yield* rig.waitForRun((run) => run.workerThreadId !== null);
          const worker = rig.workerId(1);
          yield* rig.waitForThreadState(worker);
          yield* rig.finishTurn(worker, "PIPELINE: WAITING: the API key is missing");

          const waiting = yield* rig.waitForRun(
            (run) => run.waiting?.kind === "worker" && run.waiting.ownerNotified,
          );
          assert.equal(waiting.status, "waiting_input");
          const wakes = rig.sent.filter((s) => s.threadId === ownerId);
          assert.equal(wakes.length, 1);
          assert.include(wakes[0]!.text, "the API key is missing");

          const emptyReason = yield* Effect.flip(
            rig.service.endRunCycle({ runId: started.runId, requestedBy: ownerId, reason: "  " }),
          );
          assert.equal(emptyReason.message, "A reason is required to end the cycle.");

          const recorded = yield* rig.service.endRunCycle({
            runId: started.runId,
            requestedBy: ownerId,
            reason: "Not worth waiting for",
          });
          assert.equal(recorded.totals.rejected, 1);
          yield* rig.waitForRun((run) => run.cycle === 2 && run.workerThreadId !== null);
          const after = yield* rig.getRun();
          assert.equal(after!.history[0]!.outcome, "rejected");
          assert.equal(after!.history[0]!.detail, "Not worth waiting for");
        }),
      ),
  );

  it.effect(
    "escalateRun hands the detail to the human; the run stays put until the worker moves on",
    () =>
      withRig((rig) =>
        Effect.gen(function* () {
          const started = yield* rig.startRun({ maxCycles: 5 });
          yield* rig.waitForRun((run) => run.workerThreadId !== null);
          const worker = rig.workerId(1);
          yield* rig.waitForThreadState(worker);
          yield* rig.finishTurn(worker, "PIPELINE: WAITING: the API key is missing");
          yield* rig.waitForRun(
            (run) => run.waiting?.kind === "worker" && run.waiting.ownerNotified,
          );

          const escalated = yield* rig.service.escalateRun({
            runId: started.runId,
            requestedBy: ownerId,
            reason: "A human must supply the key",
          });
          assert.equal(escalated.waiting?.kind, "escalation");
          assert.equal(escalated.waiting?.detail, "A human must supply the key");

          const emptyReason = yield* Effect.flip(
            rig.service.escalateRun({ runId: started.runId, requestedBy: ownerId, reason: "" }),
          );
          assert.equal(emptyReason.message, "A reason is required to escalate.");
          const endCycle = yield* Effect.flip(
            rig.service.endRunCycle({ runId: started.runId, requestedBy: ownerId, reason: "x" }),
          );
          assert.equal(endCycle.message, "This run is not waiting on a worker or a gate.");
          const resume = yield* Effect.flip(
            rig.service.resumeRun({ runId: started.runId, requestedBy: ownerId }),
          );
          assert.equal(resume.message, "This run is not paused after rejections.");

          // The worker moving on clears the escalation: DONE resumes the waiting
          // stage, the pipeline completes, and verification starts with no wait.
          yield* rig.finishTurn(worker, "PIPELINE: DONE");
          const verifying = yield* rig.waitForRun((run) => run.status === "verifying");
          assert.equal(verifying.waiting, null);
        }),
      ),
  );

  it.effect(
    "five rejections in a row pause the run and wake the owner once; resumeRun continues",
    () =>
      withRig((rig) =>
        Effect.gen(function* () {
          const started = yield* rig.startRun({ maxCycles: 10 });
          yield* rig.waitForRun((run) => run.workerThreadId !== null);
          for (let cycle = 1; cycle <= 5; cycle += 1) {
            yield* driveCycle(rig, cycle, "PIPELINE: DONE", `PIPELINE: REJECTED: finding ${cycle}`);
            if (cycle < 5) {
              yield* rig.waitForRun(
                (run) => run.cycle === cycle + 1 && run.workerThreadId !== null,
              );
            }
          }
          const paused = yield* rig.waitForRun(
            (run) => run.waiting?.kind === "rejections" && run.waiting.ownerNotified,
          );
          assert.equal(paused.status, "waiting_input");
          assert.equal(paused.cycle, 6);
          assert.equal(paused.totals.rejected, 5);
          const wakes = rig.sent.filter(
            (s) => s.threadId === ownerId && s.text.includes("paused after five"),
          );
          assert.equal(wakes.length, 1);
          assert.include(wakes[0]!.text, "finding 5");
          // Cycles 1-4 each reported; the pause itself does not double-report cycle 5.
          assert.equal(
            rig.sent.filter((s) => s.threadId === ownerId && s.text.includes("recorded rejected"))
              .length,
            4,
          );
          assert.equal(
            rig.sent.filter(
              (s) => s.threadId === ownerId && s.text.includes("cycle 5 of 10 recorded"),
            ).length,
            0,
          );

          yield* rig.service.resumeRun({ runId: started.runId, requestedBy: ownerId });
          const resumed = yield* rig.waitForRun(
            (run) => run.status === "running" && run.cycle === 6 && run.workerThreadId !== null,
          );
          assert.equal(resumed.consecutiveRejections, 0);
          assert.equal(resumed.waiting, null);
        }),
      ),
  );

  it.effect("stopRun interrupts the active turn, ends the run stopped, and tells the owner", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        const started = yield* rig.startRun({ maxCycles: 3 });
        yield* rig.waitForRun((run) => run.workerThreadId !== null);
        yield* rig.waitFor(() => rig.sent.length === 1);
        const worker = rig.workerId(1);

        const stopped = yield* rig.service.stopRun({
          runId: started.runId,
          requestedBy: ownerId,
          reason: "Enough for now",
        });
        assert.equal(stopped.status, "stopped");
        assert.equal(stopped.detail, "Enough for now");
        assert.include(rig.interrupts, worker);
        assert.include(rig.closed, worker);
        const wake = rig.sent.find(
          (s) => s.threadId === ownerId && s.text.includes("ended stopped"),
        );
        assert.include(wake!.text, "ended stopped");
        assert.include(wake!.text, "Enough for now");

        const again = yield* Effect.flip(
          rig.service.stopRun({ runId: started.runId, requestedBy: ownerId }),
        );
        assert.equal(again.message, "This run already ended.");
      }),
    ),
  );

  it.effect("a deleted owner gets no wake-up; a trusted caller can still approve the gate", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        const started = yield* rig.startRun({ pipelineId: gated, maxCycles: 3 });
        yield* rig.waitForRun((run) => run.workerThreadId !== null);
        const worker = rig.workerId(1, "Gated");
        rig.files.set("/fake/project/.pipeline-reports/plan.md", "The plan.");
        yield* rig.waitForThreadState(worker);
        const owner = rig.threads.get(ownerId)!;
        owner.deletedAt = DateTime.makeUnsafe("2026-12-28T00:00:00.000Z");
        yield* rig.finishTurn(worker, "PIPELINE: DONE");

        const waiting = yield* rig.waitForRun((run) => run.waiting?.kind === "approval");
        assert.equal(waiting.waiting!.ownerNotified, false);
        assert.equal(rig.sent.filter((s) => s.threadId === ownerId).length, 0);

        // requestedBy null is the trusted operate-scope caller (the RPC surface).
        const approved = yield* rig.service.approveRunStage({
          runId: started.runId,
          requestedBy: null,
        });
        assert.equal(approved.status, "running");
        assert.equal(approved.waiting, null);
        yield* rig.waitFor(() =>
          rig.sent.some((s) => s.threadId === worker && s.text.includes("Work Fix the login bug")),
        );
      }),
    ),
  );

  it.effect("loop prompts come from pipelines.yaml when the config provides them", () =>
    withRig(
      (rig) =>
        Effect.gen(function* () {
          yield* rig.startRun({ maxCycles: 3 });
          yield* rig.waitForRun((run) => run.workerThreadId !== null);
          yield* rig.waitFor(() => rig.sent.length === 1);
          assert.include(rig.sent[0]!.text, "Custom loop cycle 1 of 3 for Fix the login bug");
          assert.notInclude(rig.sent[0]!.text, "This is cycle 1 of 3 of a loop run");

          const worker = rig.workerId(1);
          yield* rig.waitForThreadState(worker);
          yield* rig.finishTurn(worker, "PIPELINE: DONE");
          yield* rig.waitForRun((run) => run.status === "verifying");
          const verifier = rig.launched.find((l) => l.input.title === "Owner · Goal · verify 1")!;
          assert.include(
            verifier.input.initialText ?? "",
            "Custom verify cycle 1 for Fix the login bug",
          );
        }),
      {
        loopSuffix: "Custom loop cycle {cycle} of {maxCycles} for {input}",
        loopVerifyPrompt: "Custom verify cycle {cycle} for {input}",
      },
    ),
  );

  it.effect("every recorded cycle wakes the owner with outcome and totals", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        yield* rig.startRun({ maxCycles: 3 });
        yield* rig.waitForRun((run) => run.workerThreadId !== null);
        yield* driveCycle(rig, 1, "PIPELINE: DONE", "PIPELINE: VERIFIED");
        yield* rig.waitForRun((run) => run.cycle === 2 && run.workerThreadId !== null);
        yield* rig.waitFor(() =>
          rig.sent.some((s) => s.threadId === ownerId && s.text.includes("recorded verified")),
        );
        const wake = rig.sent.find(
          (s) => s.threadId === ownerId && s.text.includes("recorded verified"),
        )!;
        assert.include(wake.text, "cycle 1 of 3 recorded verified");
        assert.include(wake.text, "Totals: 1 verified, 0 rejected, 0 failed");
      }),
    ),
  );

  it.effect("a failed cycle that advances wakes the owner with the failure detail", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        yield* rig.startRun({ maxCycles: 5 });
        yield* rig.waitForRun((run) => run.workerThreadId !== null);
        const worker = rig.workerId(1);
        yield* rig.waitForThreadState(worker);
        yield* rig.finishTurn(worker, "PIPELINE: FAILED: the rate limiter tests fail");
        const advanced = yield* rig.waitForRun(
          (run) => run.cycle === 2 && run.workerThreadId !== null,
        );
        assert.equal(advanced.history[0]!.outcome, "failed");
        yield* rig.waitFor(() =>
          rig.sent.some((s) => s.threadId === ownerId && s.text.includes("recorded failed")),
        );
        const wake = rig.sent.find(
          (s) => s.threadId === ownerId && s.text.includes("recorded failed"),
        )!;
        assert.include(wake.text, "cycle 1 of 5 recorded failed");
        assert.include(wake.text, "the rate limiter tests fail");
        assert.include(wake.text, "Totals: 0 verified, 0 rejected, 1 failed");
      }),
    ),
  );

  it.effect("a run ending at the cycle limit sends only the ended wake-up", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        yield* rig.startRun({ maxCycles: 1 });
        yield* rig.waitForRun((run) => run.workerThreadId !== null);
        yield* driveCycle(rig, 1, "PIPELINE: DONE", "PIPELINE: VERIFIED");
        const ended = yield* rig.waitForRun((run) => run.status === "done");
        yield* rig.waitFor(() =>
          rig.sent.some((s) => s.threadId === ownerId && s.text.includes("ended done")),
        );
        const ownerMessages = rig.sent.filter((s) => s.threadId === ownerId);
        assert.equal(ownerMessages.length, 1);
        assert.include(ownerMessages[0]!.text, "ended done");
        assert.equal(
          rig.sent.filter((s) => s.threadId === ownerId && s.text.includes("recorded")).length,
          0,
        );
        assert.equal(ended.totals.verified, 1);
      }),
    ),
  );

  it.effect("worker and verifier titles carry the owner thread title", () =>
    withRig(
      (rig) =>
        Effect.gen(function* () {
          // Without an owner title the helpers keep the old format (pre-field records).
          assert.equal(workerThreadTitle("Goal", 2), "Goal · cycle 2");
          assert.equal(verifierThreadTitle("Goal", 2), "Goal · verify 2");
          assert.equal(workerThreadTitle("Goal", 2, "Owner"), "Owner · Goal · cycle 2");

          yield* rig.startRun({ maxCycles: 3 });
          yield* rig.waitForRun((run) => run.workerThreadId !== null);
          const record = yield* rig.getRun();
          assert.equal(record!.ownerThreadTitle, "News sentiment research");
          assert.equal(rig.launched[0]!.input.title, "News sentiment research · Goal · cycle 1");
          yield* driveCycle(rig, 1, "PIPELINE: DONE", "PIPELINE: VERIFIED");
          yield* rig.waitForRun((run) => run.status === "verifying");
          const verifier = rig.launched.find(
            (l) => l.input.title === "News sentiment research · Goal · verify 1",
          );
          assert.isDefined(verifier);
        }),
      {
        seedThreads: [[ownerId, makeRigThread("News sentiment research")]],
      },
    ),
  );

  it.effect("run actions refuse non-owners and inapplicable states with uniform messages", () =>
    withRig((rig) =>
      Effect.gen(function* () {
        const started = yield* rig.startRun({ maxCycles: 3 });
        yield* rig.waitForRun((run) => run.workerThreadId !== null);
        const stranger = ThreadId.make("thread-stranger");

        for (const act of [
          rig.service.stopRun({ runId: started.runId, requestedBy: stranger }),
          rig.service.resumeRun({ runId: started.runId, requestedBy: stranger }),
          rig.service.approveRunStage({ runId: started.runId, requestedBy: stranger }),
          rig.service.endRunCycle({ runId: started.runId, requestedBy: stranger, reason: "x" }),
          rig.service.escalateRun({ runId: started.runId, requestedBy: stranger, reason: "x" }),
          rig.service.stopRun({ runId: PipelineRunId.make("run-missing"), requestedBy: ownerId }),
        ]) {
          const error = yield* Effect.flip(act);
          assert.equal(error.message, "Run not found or not owned by this thread.");
        }

        const resume = yield* Effect.flip(
          rig.service.resumeRun({ runId: started.runId, requestedBy: ownerId }),
        );
        assert.equal(resume.message, "This run is not paused after rejections.");
        const approve = yield* Effect.flip(
          rig.service.approveRunStage({ runId: started.runId, requestedBy: ownerId }),
        );
        assert.equal(approve.message, "This run is not waiting at an approval gate.");
        const endCycle = yield* Effect.flip(
          rig.service.endRunCycle({ runId: started.runId, requestedBy: ownerId, reason: "x" }),
        );
        assert.equal(endCycle.message, "This run is not waiting on a worker or a gate.");
        const escalate = yield* Effect.flip(
          rig.service.escalateRun({ runId: started.runId, requestedBy: ownerId, reason: "x" }),
        );
        assert.equal(escalate.message, "This run is not waiting.");
      }),
    ),
  );
});

// Live-clock tests: the service polls worktree provisioning on a real clock, so these
// run outside the test-clock suite above and only await Queue/Stream milestones.
it.live("waits for async worktree provisioning before starting the cycle's worker", () =>
  withRig(
    (rig) =>
      Effect.gen(function* () {
        yield* rig.startRun({ maxCycles: 3, worker: { baseRef: "main" } });
        yield* rig.waitFor(() => rig.launched.length === 1);
        const workerId = rig.workerId(1);
        // Launch returned before provisioning: no path yet, no stage prompt sent.
        const launching = yield* rig.getRun();
        assert.deepEqual(launching!.workspace, { type: "worktree", path: null });
        assert.equal(rig.sent.filter((s) => s.threadId === workerId).length, 0);
        // Provisioning lands; the service's next real-time poll picks the path up.
        rig.provisionWorktree(workerId, "/fake/worktree-1");
        const started = yield* rig.waitForRun(
          (run) =>
            run.workerThreadId === workerId &&
            run.workspace.type === "worktree" &&
            run.workspace.path !== null,
        );
        assert.deepEqual(started.workspace, { type: "worktree", path: "/fake/worktree-1" });
        assert.equal(started.status, "running");
        yield* rig.waitFor(() => rig.sent.some((s) => s.threadId === workerId));
        assert.include(
          rig.sent.find((s) => s.threadId === workerId)!.text,
          "This is cycle 1 of 3 of a loop run",
        );
      }),
    { deferWorktreeProvisioning: true },
  ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("fails the run when the worker thread disappears during provisioning", () =>
  withRig(
    (rig) =>
      Effect.gen(function* () {
        yield* rig.startRun({ maxCycles: 3, worker: { baseRef: "main" } });
        yield* rig.waitFor(() => rig.launched.length === 1);
        const workerId = rig.workerId(1);
        const worker = rig.threads.get(workerId);
        if (worker === undefined) return yield* Effect.die("no worker thread");
        worker.deletedAt = DateTime.makeUnsafe("2026-12-28T00:00:00.000Z");
        yield* rig.publish({ type: "thread.deleted", threadId: workerId } as never);
        const ended = yield* rig.waitForRun((run) => run.status === "failed");
        assert.include(ended.detail ?? "", "worktree provisioning did not complete");
      }),
    { deferWorktreeProvisioning: true },
  ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
