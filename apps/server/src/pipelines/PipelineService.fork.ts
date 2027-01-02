import {
  CommandId,
  MessageId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
  ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  PIPELINE_RUNS_FILE_NAME,
  PipelineError,
  type PipelineAutomation,
  type PipelineDefinition,
  type PipelineId,
  PipelineRunId,
  type PipelineRunCycle,
  PipelineRunState,
  type PipelinesLeaveInput,
  type PipelinesRecordStageInput,
  type PipelinesSetAutomationInput,
  type PipelinesSnapshot,
  type PipelinesStartStageInput,
  type PipelineStage,
  type PipelineStageId,
  ThreadPipelineState,
  pipelineVerdictOf,
  renderPipelineContinuationPrompt,
  renderPipelineStagePrompt,
  renderPipelineVerifyPrompt,
} from "@t3tools/contracts/pipeline";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { pipelineStageModelSlugs, resolvePipelineStageModel } from "@t3tools/shared/pipelineModel";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PipelineDefinitions from "./PipelineDefinitions.fork.ts";
import * as PipelineReportsExclude from "./pipelineReportsExclude.fork.ts";
import {
  LOOP_STARTER_PIPELINE_IDS,
  MAX_CYCLE_DETAIL_CHARS,
  MAX_HISTORY_CYCLES,
  PROGRESS_FILE_NAME,
  RUN_PROGRESS_COPY_FILE,
  RUN_VERIFICATION_FILE,
  RUN_VERIFICATION_LOG_FILE,
  LIMIT_CUT_OFF_NOTE,
  VERIFY_REMINDER,
  appendVerificationSection,
  buildWorkerAppendix,
  cutChars,
  lastVerificationBody,
  renderLoopVerifyPrompt,
  runCommandId,
  runRetryCommandId,
  runDirRelative,
  runGroup,
  verificationLogLine,
  verificationSection,
  verifierThreadTitle,
  wakeApprovalGate,
  wakeCycleRecorded,
  wakeRejections,
  wakeRunEnded,
  wakeWorkerWaiting,
  workerThreadTitle,
  MAX_STAGE_REPORT_WAKE_CHARS,
} from "./pipelineRunPrompts.fork.ts";

export const PIPELINE_THREADS_FILE_NAME = "pipeline-threads.json";

/** What startRun takes; the caller's thread becomes the run's owner. */
export interface PipelineStartRunInput {
  readonly commandId: CommandId;
  readonly pipelineId: PipelineId;
  readonly input: string;
  readonly maxCycles: number;
  readonly ownerThreadId: ThreadId;
  readonly worker?:
    | {
        readonly title?: string | undefined;
        readonly branch?: string | undefined;
        readonly baseRef?: string | undefined;
      }
    | undefined;
  readonly verifierModel?: string | undefined;
}

interface PipelineStageStartOptions {
  readonly restart?: boolean;
  readonly freshContext?: boolean;
}

/** A run action's target. `requestedBy` null means a trusted operate-scope caller (RPC). */
export interface PipelineRunTargetInput {
  readonly runId: PipelineRunId;
  readonly requestedBy: ThreadId | null;
}

/** A run action that carries a reason. */
export interface PipelineRunReasonInput extends PipelineRunTargetInput {
  readonly reason: string;
}

export class PipelineService extends Context.Service<
  PipelineService,
  {
    readonly subscribe: Stream.Stream<PipelinesSnapshot>;
    readonly current: Effect.Effect<PipelinesSnapshot>;
    /** Sends the stage's prompt into the thread, then saves the thread as at that stage. */
    readonly startStage: (
      input: PipelinesStartStageInput,
    ) => Effect.Effect<ThreadPipelineState, PipelineError>;
    readonly recordStage: (
      input: PipelinesRecordStageInput,
    ) => Effect.Effect<ThreadPipelineState, PipelineError>;
    readonly leave: (input: PipelinesLeaveInput) => Effect.Effect<void, PipelineError>;
    /** Switches the thread's pipeline between auto and manual while it runs. */
    readonly setAutomation: (
      input: PipelinesSetAutomationInput,
    ) => Effect.Effect<ThreadPipelineState, PipelineError>;
    /** Creates a loop run; the caller's thread becomes its owner. */
    readonly startRun: (
      input: PipelineStartRunInput,
    ) => Effect.Effect<PipelineRunState, PipelineError>;
    /** Interrupts the active turn and ends the run stopped. */
    readonly stopRun: (
      input: PipelineRunTargetInput & { readonly reason?: string | undefined },
    ) => Effect.Effect<PipelineRunState, PipelineError>;
    /** Continues a run paused after five rejections. */
    readonly resumeRun: (
      input: PipelineRunTargetInput,
    ) => Effect.Effect<PipelineRunState, PipelineError>;
    /** Starts the worker's next stage when the run waits at an approval gate. */
    readonly approveRunStage: (
      input: PipelineRunTargetInput,
    ) => Effect.Effect<PipelineRunState, PipelineError>;
    /** Rejects the waiting cycle with a reason and advances the run. */
    readonly endRunCycle: (
      input: PipelineRunReasonInput,
    ) => Effect.Effect<PipelineRunState, PipelineError>;
    /** Hands the waiting detail to the human. */
    readonly escalateRun: (
      input: PipelineRunReasonInput,
    ) => Effect.Effect<PipelineRunState, PipelineError>;
  }
>()("t3/pipelines/PipelineService.fork/PipelineService") {}

/** The thread fields a pipeline decision reads, picked from the full shell the orchestrator owns. */
export type PipelineThreadShell = Pick<
  OrchestrationV2ThreadShell,
  | "title"
  | "projectId"
  | "activeRunId"
  | "pendingRuntimeRequest"
  | "deletedAt"
  | "modelSelection"
  | "worktreePath"
  | "status"
  | "lastErrorClass"
  | "usageLimitResetAt"
  | "limitRecovery"
  | "runtimeMode"
  | "interactionMode"
  | "settledAt"
>;

export class PipelineThreadAccess extends Context.Service<
  PipelineThreadAccess,
  {
    readonly getThreadShell: (
      threadId: ThreadId,
    ) => Effect.Effect<PipelineThreadShell | null, Orchestrator.OrchestratorV2Error>;
    readonly hasQueuedHumanTurn: (
      threadId: ThreadId,
    ) => Effect.Effect<boolean, Orchestrator.OrchestratorV2Error>;
    /** The pipeline discards the dispatch result; only the send's failure matters here. */
    readonly sendToThread: (
      input: ThreadManagementService.ThreadManagementSendInput,
    ) => Effect.Effect<
      void,
      ThreadManagementService.ThreadManagementError | Orchestrator.OrchestratorV2Error
    >;
    /** Settles a finished run thread; the command id makes a repeat a no-op. */
    readonly closeThread: (input: {
      readonly threadId: ThreadId;
      readonly commandId: CommandId;
    }) => Effect.Effect<
      void,
      | Orchestrator.OrchestratorV2Error
      | ThreadManagementService.ThreadManagementProviderInstanceDisabledError
    >;
    readonly interruptThread: (
      input: ThreadManagementService.ThreadManagementInterruptInput,
    ) => Effect.Effect<
      ThreadManagementService.ThreadManagementInterruptResult,
      ThreadManagementService.ThreadManagementError | Orchestrator.OrchestratorV2Error
    >;
  }
>()("t3/pipelines/PipelineService.fork/PipelineThreadAccess") {}

export class PipelineModelCatalog extends Context.Service<
  PipelineModelCatalog,
  {
    readonly slugsForInstance: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ReadonlyArray<string>>;
  }
>()("t3/pipelines/PipelineService.fork/PipelineModelCatalog") {}

export class PipelineEventSource extends Context.Service<
  PipelineEventSource,
  {
    readonly streamDomainEvents: Orchestrator.OrchestratorV2["Service"]["streamDomainEvents"];
    readonly streamStoredEventsFrom: Orchestrator.OrchestratorV2["Service"]["streamStoredEventsFrom"];
  }
>()("t3/pipelines/PipelineService.fork/PipelineEventSource") {}

/**
 * Spawns a sub-agent stage as a native sub-agent child of the pipeline thread,
 * attached to its visible run or a standalone node and sharing its checkout.
 */
export class PipelineChildLaunch extends Context.Service<
  PipelineChildLaunch,
  {
    readonly spawnSubAgent: (input: {
      readonly parentThreadId: ThreadId;
      readonly title: string;
      readonly prompt: string;
      readonly modelSelection: ModelSelection;
    }) => Effect.Effect<{ readonly childThreadId: ThreadId }, PipelineError>;
  }
>()("t3/pipelines/PipelineService.fork/PipelineChildLaunch") {}

/**
 * Launches a run's worker, or its verifier as a detached sub-agent when parentThreadId is set.
 * Workers wrap ThreadLaunchService; verifiers use native delegated-task lineage.
 */
export class PipelineRunLaunch extends Context.Service<
  PipelineRunLaunch,
  {
    readonly launchThread: (input: {
      readonly commandId: CommandId;
      readonly projectId: ProjectId;
      readonly title: string;
      readonly group: ThreadGroup;
      readonly workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy;
      readonly initialText?: string;
      readonly modelSelection: ModelSelection;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
      /** Launch a detached verifier sub-agent of this worker instead of a top-level thread. */
      readonly parentThreadId?: ThreadId | undefined;
    }) => Effect.Effect<
      { readonly threadId: ThreadId; readonly worktreePath: string | null },
      PipelineError
    >;
  }
>()("t3/pipelines/PipelineService.fork/PipelineRunLaunch") {}

/** Files a run reads and writes outside the state dir: progress files and the run directory. */
export class PipelineRunFiles extends Context.Service<
  PipelineRunFiles,
  {
    /** The project root the run directory lives under; null when the project is gone. */
    readonly projectRoot: (projectId: ProjectId) => Effect.Effect<string | null, PipelineError>;
    readonly pathExists: (absolutePath: string) => Effect.Effect<boolean, PipelineError>;
    /** Null when the file does not exist. */
    readonly readTextFile: (absolutePath: string) => Effect.Effect<string | null, PipelineError>;
    readonly writeTextFile: (
      absolutePath: string,
      contents: string,
    ) => Effect.Effect<void, PipelineError>;
    readonly appendTextFile: (
      absolutePath: string,
      contents: string,
    ) => Effect.Effect<void, PipelineError>;
  }
>()("t3/pipelines/PipelineService.fork/PipelineRunFiles") {}

const ThreadsFileJson = fromJsonStringPretty(
  Schema.Struct({ threads: Schema.Array(ThreadPipelineState) }),
);
const decodeThreadsFile = Schema.decodeEffect(ThreadsFileJson);
const encodeThreadsFile = Schema.encodeEffect(ThreadsFileJson);

const RunsFileJson = fromJsonStringPretty(Schema.Struct({ runs: Schema.Array(PipelineRunState) }));
const decodeRunsFile = Schema.decodeEffect(RunsFileJson);
const encodeRunsFile = Schema.encodeEffect(RunsFileJson);

type ThreadStates = ReadonlyMap<ThreadId, ThreadPipelineState>;
type RunStates = ReadonlyMap<PipelineRunId, PipelineRunState>;

const failure = (message: string, cause?: unknown) =>
  new PipelineError({ message, ...(cause === undefined ? {} : { cause }) });

export type DetachedVerifierLaunchInput = {
  readonly commandId: CommandId;
  readonly parentThreadId: ThreadId;
  readonly title: string;
  readonly prompt: string;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** Stage launches may attach to a standalone parent node when no visible run exists. */
  readonly allowRunlessParent?: boolean;
};

/** Launches a polled detached sub-agent with native lineage and no parent completion wake. */
export const launchDetachedVerifier = Effect.fn("PipelineService.launchDetachedVerifier")(
  function* (
    threads: Pick<
      ThreadManagementService.ThreadManagementServiceShape,
      "getThreadShell" | "getThreadRecords" | "dispatch"
    >,
    input: DetachedVerifierLaunchInput,
  ) {
    const parentThreadId = input.parentThreadId;
    const shell = yield* threads
      .getThreadShell(parentThreadId)
      .pipe(
        Effect.mapError((cause) =>
          failure(`Could not read the sub-agent's parent thread: ${cause.message}`, cause),
        ),
      );
    if (shell === null) {
      return yield* failure("The sub-agent's parent thread no longer exists.");
    }
    const parentRunId = shell.latestRunId;
    const parentRun =
      parentRunId === null
        ? undefined
        : yield* threads.getThreadRecords(parentThreadId, ["runs"], { runIds: [parentRunId] }).pipe(
            Effect.mapError((cause) =>
              failure(`Could not read the sub-agent's parent run: ${cause.message}`, cause),
            ),
            Effect.map((parent) => parent.runs[0]),
          );
    if (parentRunId === null && input.allowRunlessParent !== true) {
      return yield* failure("The sub-agent's parent has no run to attach to.");
    }
    if (parentRunId !== null && (parentRun === undefined || parentRun.rootNodeId === null)) {
      return yield* failure("The sub-agent's shell-visible parent run is not attachable.");
    }
    const launched = yield* threads
      .dispatch({
        type: "delegated_task.request",
        commandId: input.commandId,
        parentThreadId,
        parentRunId: parentRun?.id ?? null,
        parentNodeId: parentRun?.rootNodeId ?? null,
        task: input.prompt,
        title: input.title,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(
        Effect.mapError((cause) =>
          failure(`Could not launch the detached sub-agent: ${cause.message}`, cause),
        ),
      );
    const task = launched.storedEvents.find(
      (stored) =>
        stored.event.type === "subagent.updated" && stored.event.payload.origin === "app_owned",
    )?.event;
    if (task?.type !== "subagent.updated" || task.payload.childThreadId === null) {
      return yield* failure("The detached sub-agent task was not created.");
    }
    const childThreadId = task.payload.childThreadId;
    const created = launched.storedEvents.find(
      (stored) =>
        stored.event.type === "thread.created" && stored.event.payload.id === childThreadId,
    )?.event;
    if (
      created?.type !== "thread.created" ||
      created.payload.lineage.relationshipToParent !== "subagent" ||
      created.payload.lineage.parentThreadId !== parentThreadId
    ) {
      return yield* failure("The child did not gain native sub-agent lineage.");
    }
    return { threadId: childThreadId, worktreePath: created.payload.worktreePath };
  },
);

/**
 * Launches a sub-agent stage as a native detached sub-agent of the pipeline thread
 * (true child lineage, parent's checkout inherited, no parent completion wake).
 * A thread with no visible run uses a standalone parent node instead of a fabricated turn.
 */
export const launchStageSubAgent = Effect.fn("PipelineService.launchStageSubAgent")(function* (
  threads: Pick<
    ThreadManagementService.ThreadManagementServiceShape,
    "getThreadShell" | "getThreadRecords" | "dispatch"
  >,
  input: {
    readonly parentThreadId: ThreadId;
    readonly title: string;
    readonly prompt: string;
    readonly modelSelection: ModelSelection;
  },
) {
  const launched = yield* launchDetachedVerifier(threads, {
    commandId: CommandId.make(`pipeline-subagent:${SecureRandom.uuidV4Unsafe()}`),
    parentThreadId: input.parentThreadId,
    title: input.title,
    prompt: input.prompt,
    modelSelection: input.modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    allowRunlessParent: true,
  });
  return { childThreadId: launched.threadId };
});

const isDirectPipeline = (
  definitions: PipelineDefinitions.PipelineDefinitionsState,
  pipelineId: PipelineId,
) => (definitions.runModes[pipelineId] ?? "direct") === "direct";

const findStage = (
  pipelines: ReadonlyArray<PipelineDefinition>,
  pipelineId: PipelineId,
  stageId: PipelineStageId,
) => {
  const pipeline = pipelines.find((entry) => entry.id === pipelineId);
  if (pipeline === undefined) {
    return Effect.fail(failure(`There is no pipeline "${pipelineId}" in pipelines.yaml.`));
  }
  const stage = pipeline.stages.find((entry) => entry.id === stageId);
  return stage === undefined
    ? Effect.fail(failure(`Pipeline "${pipeline.name}" has no stage "${stageId}".`))
    : Effect.succeed(stage);
};

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const definitions = yield* PipelineDefinitions.PipelineDefinitions;
  const threadManagement = yield* PipelineThreadAccess;
  const catalog = yield* PipelineModelCatalog;
  const statePath = path.join(stateDir, PIPELINE_THREADS_FILE_NAME);

  // A file this build can't decode is set aside rather than overwritten, so nothing is lost.
  const setAsideUnreadableStates = Effect.fn("PipelineService.setAsideUnreadableStates")(function* (
    error: Schema.SchemaError,
  ) {
    const asidePath = `${statePath}.corrupt-${DateTime.toEpochMillis(yield* DateTime.now)}`;
    yield* Effect.logWarning("setting aside an unreadable pipeline state file", {
      path: statePath,
      asidePath,
      error: error.message,
    });
    yield* fs.rename(statePath, asidePath).pipe(Effect.ignore({ log: true }));
    return new Map<ThreadId, ThreadPipelineState>();
  });
  const loadStates = fs.readFileString(statePath).pipe(
    Effect.flatMap(decodeThreadsFile),
    Effect.map(({ threads }): ThreadStates => new Map(threads.map((t) => [t.threadId, t]))),
    Effect.catchTags({
      PlatformError: (error) =>
        (error.reason._tag === "NotFound"
          ? Effect.void
          : Effect.logWarning("could not read the pipeline state file", {
              path: statePath,
              error: error.message,
            })
        ).pipe(Effect.as<ThreadStates>(new Map())),
      SchemaError: setAsideUnreadableStates,
    }),
  );
  const statesRef = yield* SubscriptionRef.make(yield* loadStates);
  const lock = yield* Semaphore.make(1);

  const runsStatePath = path.join(stateDir, PIPELINE_RUNS_FILE_NAME);
  // Ended runs stay readable for 7 days; the next server start purges older ones.
  const RUN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
  const terminalRunStatuses: ReadonlySet<string> = new Set(["done", "failed", "stopped"]);
  // A file this build can't decode is set aside rather than overwritten, so nothing is lost.
  const setAsideUnreadableRuns = Effect.fn("PipelineService.setAsideUnreadableRuns")(function* (
    error: Schema.SchemaError,
  ) {
    const asidePath = `${runsStatePath}.corrupt-${DateTime.toEpochMillis(yield* DateTime.now)}`;
    yield* Effect.logWarning("setting aside an unreadable pipeline runs file", {
      path: runsStatePath,
      asidePath,
      error: error.message,
    });
    yield* fs.rename(runsStatePath, asidePath).pipe(Effect.ignore({ log: true }));
    return new Map<PipelineRunId, PipelineRunState>();
  });
  const filterExpiredRuns = (runs: RunStates, nowMs: number): RunStates => {
    const kept = [...runs.values()].filter((run) => {
      if (!terminalRunStatuses.has(run.status)) return true;
      const updated = DateTime.make(run.updatedAt);
      // An undatable record is kept rather than dropped.
      if (Option.isNone(updated)) return true;
      return nowMs - DateTime.toEpochMillis(updated.value) < RUN_RETENTION_MS;
    });
    return new Map(kept.map((run) => [run.runId, run])) as RunStates;
  };
  const purgeEndedRuns = Effect.fn("PipelineService.purgeEndedRuns")(function* (runs: RunStates) {
    const kept = filterExpiredRuns(runs, DateTime.toEpochMillis(yield* DateTime.now));
    if (kept.size < runs.size) {
      yield* Effect.logInfo("purged ended pipeline runs past the retention window", {
        purged: runs.size - kept.size,
      });
    }
    return kept;
  });
  /** Also purges while the server stays up, so snapshots do not grow without bound. */
  const purgeExpiredRunsNow = Effect.fn("PipelineService.purgeExpiredRunsNow")(function* () {
    const runs = yield* SubscriptionRef.get(runsRef);
    const kept = filterExpiredRuns(runs, DateTime.toEpochMillis(yield* DateTime.now));
    if (kept.size < runs.size) {
      yield* Effect.logInfo("purged ended pipeline runs past the retention window", {
        purged: runs.size - kept.size,
      });
      yield* persistRuns(kept);
    }
  }, lock.withPermits(1));
  const loadRuns = fs.readFileString(runsStatePath).pipe(
    Effect.flatMap(decodeRunsFile),
    Effect.map(({ runs }): RunStates => new Map(runs.map((run) => [run.runId, run]))),
    Effect.catchTags({
      PlatformError: (error) =>
        (error.reason._tag === "NotFound"
          ? Effect.void
          : Effect.logWarning("could not read the pipeline runs file", {
              path: runsStatePath,
              error: error.message,
            })
        ).pipe(Effect.as<RunStates>(new Map())),
      SchemaError: setAsideUnreadableRuns,
    }),
    Effect.flatMap(purgeEndedRuns),
  );
  const runsRef = yield* SubscriptionRef.make(yield* loadRuns);

  const childLaunch = yield* PipelineChildLaunch;

  /** Maps childThreadId → parentThreadId for routing child events to the parent's evaluate. */
  const childToParent = yield* Ref.make(new Map<ThreadId, ThreadId>());

  // Seed the reverse index from persisted state on startup.
  yield* Ref.set(
    childToParent,
    new Map(
      [...(yield* SubscriptionRef.get(statesRef)).values()]
        .filter((s) => s.childThreadId != null)
        .map((s) => [s.childThreadId!, s.threadId] as const),
    ),
  );

  const persist = (states: ThreadStates) =>
    encodeThreadsFile({ threads: [...states.values()] }).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: statePath, contents })),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError((cause) => failure(`Could not save ${PIPELINE_THREADS_FILE_NAME}.`, cause)),
      Effect.andThen(SubscriptionRef.set(statesRef, states)),
    );

  const save = Effect.fn("PipelineService.save")(function* (
    fields: Omit<ThreadPipelineState, "updatedAt" | "enteredStages" | "childThreadId"> & {
      readonly childThreadId?: ThreadId | null | undefined;
    },
  ) {
    const states = yield* SubscriptionRef.get(statesRef);
    const previous = states.get(fields.threadId);
    // Switching pipelines resets the automation override; staying in one keeps it.
    const { automation: requested, childThreadId: requestedChild, ...rest } = fields;
    const automation =
      requested ??
      (previous !== undefined && previous.pipelineId === fields.pipelineId
        ? previous.automation
        : undefined);
    // childThreadId: explicit value wins; omitted preserves the previous value
    // when staying in the same pipeline AND the reverse index still has the
    // entry (clearChild removes it on terminal verdicts), else clears.
    const preservedChild =
      previous !== undefined && previous.pipelineId === fields.pipelineId
        ? previous.childThreadId
        : null;
    const childThreadId =
      requestedChild !== undefined
        ? requestedChild
        : preservedChild != null && !(yield* Ref.get(childToParent)).has(preservedChild)
          ? null
          : preservedChild;
    // Switching pipelines starts a fresh set; staying in one accumulates, so a
    // skipped stage stays unentered.
    const entered =
      previous !== undefined && previous.pipelineId === fields.pipelineId
        ? new Set([...previous.enteredStages, fields.stageId])
        : new Set([fields.stageId]);
    const state: ThreadPipelineState = {
      ...rest,
      ...(automation === undefined ? {} : { automation }),
      childThreadId,
      enteredStages: [...entered],
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    };
    yield* persist(new Map(states).set(state.threadId, state));
    return state;
  });

  const historyOf = (previous: ThreadPipelineState | undefined, pipelineId: PipelineId) =>
    previous !== undefined && previous.pipelineId === pipelineId ? previous.history : [];

  /** Clears the child thread association from state and the reverse index. */
  const clearChild = Effect.fn("PipelineService.clearChild")(function* (childThreadId: ThreadId) {
    yield* Ref.update(childToParent, (map) => {
      const rest = new Map(map);
      rest.delete(childThreadId);
      return rest;
    });
  });

  /** Resolves a stage's declared model against the thread's current instance;
   * undefined when undeclared or unresolvable (the send then follows the
   * thread's selection and a warning is logged). */
  const resolveDeclaredModel = Effect.fn("PipelineService.resolveDeclaredModel")(function* (input: {
    readonly threadId: ThreadId;
    readonly pipelineId: PipelineId;
    readonly stage: PipelineStage;
    readonly instanceId: ProviderInstanceId;
  }) {
    const declared = input.stage.model;
    if (declared === undefined) return undefined;
    const slugs = yield* catalog.slugsForInstance(input.instanceId);
    const resolved = resolvePipelineStageModel(declared, slugs);
    if (resolved === null) {
      yield* Effect.logWarning(
        "pipeline stage model did not resolve; keeping the thread's selection",
        {
          threadId: input.threadId,
          pipelineId: input.pipelineId,
          stageId: input.stage.id,
          declared,
          instanceId: input.instanceId,
        },
      );
      return undefined;
    }
    return { instanceId: input.instanceId, model: resolved };
  });

  /**
   * Sends the stage's prompt into the thread and saves the thread as at that
   * stage, running. Caller holds the lock and has checked `expected` and that
   * the thread is idle.
   */
  const sendStage = Effect.fn("PipelineService.sendStage")(function* (input: {
    readonly pipelineId: PipelineId;
    readonly stage: PipelineStage;
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly input: string;
    readonly creationSource: PipelinesStartStageInput["creationSource"];
    readonly instanceId: ProviderInstanceId;
    readonly modelSelection?: PipelinesStartStageInput["modelSelection"];
    readonly automation?: PipelineAutomation;
    readonly promptAppendix?: string;
    readonly freshContext?: boolean;
  }) {
    const previous = (yield* SubscriptionRef.get(statesRef)).get(input.threadId);
    const { pipelines, stageSuffix, autoStageSuffix } = yield* definitions.current;
    const pipeline = pipelines.find((entry) => entry.id === input.pipelineId);
    // Effective mode: the per-thread override wins, then the pipeline's own default.
    const effectiveAutomation =
      input.automation ??
      (previous !== undefined && previous.pipelineId === input.pipelineId
        ? previous.automation
        : undefined) ??
      pipeline?.automation ??
      "manual";
    const modelSelection =
      input.modelSelection ??
      (yield* resolveDeclaredModel({
        threadId: input.threadId,
        pipelineId: input.pipelineId,
        stage: input.stage,
        instanceId: input.instanceId,
      }));
    const renderedPrompt =
      renderPipelineStagePrompt(
        input.stage.prompt,
        input.input,
        input.stage.id,
        effectiveAutomation === "auto",
        { stageSuffix, autoStageSuffix },
      ) + (input.promptAppendix ?? "");

    if (input.stage.execution === "sub-agent") {
      const thread = yield* threadManagement
        .getThreadShell(input.threadId)
        .pipe(Effect.mapError((cause) => failure("Could not read the thread.", cause)));
      if (thread === null || thread.deletedAt !== null) {
        return yield* failure("This thread no longer exists.");
      }
      const spawned = yield* childLaunch
        .spawnSubAgent({
          parentThreadId: input.threadId,
          title: `${input.stage.name} (${pipeline?.name ?? input.pipelineId})`,
          prompt: renderedPrompt,
          modelSelection: modelSelection ?? thread.modelSelection,
        })
        .pipe(Effect.mapError((cause) => failure(`Could not spawn ${input.stage.name}.`, cause)));
      yield* Ref.update(childToParent, (map) =>
        new Map(map).set(spawned.childThreadId, input.threadId),
      );
      return yield* save({
        threadId: input.threadId,
        pipelineId: input.pipelineId,
        stageId: input.stage.id,
        input: input.input,
        status: "running",
        detail: null,
        history: historyOf(previous, input.pipelineId),
        continuations: 0,
        childThreadId: spawned.childThreadId,
        ...(input.automation === undefined ? {} : { automation: input.automation }),
      });
    }

    yield* threadManagement
      .sendToThread({
        projectId: input.projectId,
        commandId: input.commandId,
        threadId: input.threadId,
        messageId: MessageId.make(`pipeline-message:${input.commandId}`),
        text: renderedPrompt,
        attachments: [],
        ...(modelSelection === undefined ? {} : { modelSelection }),
        ...(input.freshContext === true ? { freshContext: true } : {}),
        mode: "queue",
        createdBy: "user",
        creationSource: input.creationSource,
      })
      .pipe(Effect.mapError((cause) => failure(`Could not send ${input.stage.name}.`, cause)));
    return yield* save({
      threadId: input.threadId,
      pipelineId: input.pipelineId,
      stageId: input.stage.id,
      input: input.input,
      status: "running",
      detail: null,
      history: historyOf(previous, input.pipelineId),
      continuations: 0,
      ...(input.automation === undefined ? {} : { automation: input.automation }),
    });
  });

  const startStageWithOptions = Effect.fn("PipelineService.startStageWithOptions")(function* (
    input: PipelinesStartStageInput,
    options: PipelineStageStartOptions = {},
  ) {
    const { pipelines } = yield* definitions.current;
    const stage = yield* findStage(pipelines, input.pipelineId, input.stageId);
    const current = (yield* SubscriptionRef.get(statesRef)).get(input.threadId);
    const seenCurrent =
      options.restart === true
        ? true
        : input.expected === null
          ? current === undefined
          : current?.pipelineId === input.expected.pipelineId &&
            current.stageId === input.expected.stageId;
    if (!seenCurrent) {
      return yield* failure("This thread's pipeline stage changed since you looked.");
    }
    const thread = yield* threadManagement
      .getThreadShell(input.threadId)
      .pipe(Effect.mapError((cause) => failure("Could not read the thread.", cause)));
    if (thread === null || thread.deletedAt !== null) {
      return yield* failure("This thread no longer exists.");
    }
    if (thread.activeRunId !== null || thread.pendingRuntimeRequest !== null) {
      return yield* failure("Wait for the current turn to end before starting a stage.");
    }
    if (current?.childThreadId != null) {
      return yield* failure(
        "A sub-agent stage is already running in a child thread. Wait for it to finish.",
      );
    }
    if (options.restart === true && current !== undefined) {
      const states = new Map(yield* SubscriptionRef.get(statesRef));
      states.delete(input.threadId);
      yield* persist(states);
    }
    const pipelineInput =
      input.input ?? (current?.pipelineId === input.pipelineId ? current.input : thread.title);
    return yield* sendStage({
      pipelineId: input.pipelineId,
      stage,
      commandId: input.commandId,
      threadId: input.threadId,
      projectId: thread.projectId,
      instanceId: thread.modelSelection.instanceId,
      input: pipelineInput,
      creationSource: input.creationSource,
      ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
      ...(input.automation === undefined ? {} : { automation: input.automation }),
      ...(input.promptAppendix === undefined ? {} : { promptAppendix: input.promptAppendix }),
      ...(options.freshContext === true ? { freshContext: true } : {}),
    });
  }, lock.withPermits(1));

  const startStage: PipelineService["Service"]["startStage"] = (input) =>
    startStageWithOptions(input);

  const recordStage: PipelineService["Service"]["recordStage"] = Effect.fn(
    "PipelineService.recordStage",
  )(function* (input) {
    const { pipelines } = yield* definitions.current;
    yield* findStage(pipelines, input.pipelineId, input.stageId);
    const previous = (yield* SubscriptionRef.get(statesRef)).get(input.threadId);
    return yield* save({
      ...input,
      status: "running",
      detail: null,
      history: historyOf(previous, input.pipelineId),
      continuations: 0,
    });
  }, lock.withPermits(1));

  const leave: PipelineService["Service"]["leave"] = Effect.fn("PipelineService.leave")(function* (
    input,
  ) {
    const states = new Map(yield* SubscriptionRef.get(statesRef));
    if (states.delete(input.threadId)) yield* persist(states);
  }, lock.withPermits(1));

  const runLaunch = yield* PipelineRunLaunch;
  const runFiles = yield* PipelineRunFiles;

  const persistRuns = (runs: RunStates) =>
    encodeRunsFile({ runs: [...runs.values()] }).pipe(
      Effect.flatMap((contents) =>
        writeFileStringAtomically({ filePath: runsStatePath, contents }),
      ),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError((cause) => failure(`Could not save ${PIPELINE_RUNS_FILE_NAME}.`, cause)),
      Effect.andThen(SubscriptionRef.set(runsRef, runs)),
    );

  const getRun = (runId: PipelineRunId) =>
    Effect.map(SubscriptionRef.get(runsRef), (runs) => runs.get(runId));

  /** Persists a run record stamped with the current time, under the service lock. */
  const saveRunUnlocked = Effect.fn("PipelineService.saveRunUnlocked")(function* (
    run: PipelineRunState,
  ) {
    const runs = yield* SubscriptionRef.get(runsRef);
    const stored = runs.get(run.runId);
    // A terminal record is sticky: a reconcile pass that read the run before a stop
    // must not resurrect it.
    if (
      stored !== undefined &&
      terminalRunStatuses.has(stored.status) &&
      !terminalRunStatuses.has(run.status)
    ) {
      return stored;
    }
    const next: PipelineRunState = { ...run, updatedAt: DateTime.formatIso(yield* DateTime.now) };
    yield* persistRuns(new Map(runs).set(next.runId, next));
    return next;
  });

  const saveRun = Effect.fn("PipelineService.saveRun")(function* (run: PipelineRunState) {
    return yield* saveRunUnlocked(run);
  }, lock.withPermits(1));

  const liveRuns = Effect.map(SubscriptionRef.get(runsRef), (runs) =>
    [...runs.values()].filter((run) => !terminalRunStatuses.has(run.status)),
  );

  const getShell = (threadId: ThreadId) =>
    threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => failure("Could not read the thread.", cause)));

  /** Last finished assistant reply per verifier thread; rebuilt from stored events on start. */
  const verifierLastText = yield* Ref.make(new Map<ThreadId, string>());

  /** Reconciles of one run never overlap; different runs reconcile concurrently. */
  const runSemaphores = yield* Ref.make(new Map<PipelineRunId, Semaphore.Semaphore>());

  /** Settles a thread unless it is gone or already settled; failures are logged, not raised. */
  const settleThread = Effect.fn("PipelineService.settleThread")(function* (
    runId: PipelineRunId,
    threadId: ThreadId,
  ) {
    const shell = yield* getShell(threadId).pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.deletedAt !== null || shell.settledAt !== null) return;
    yield* threadManagement
      .closeThread({
        threadId,
        commandId: CommandId.make(`pipeline-run:${runId}:settle:${threadId}`),
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("could not settle a run thread", { runId, threadId, cause }),
        ),
      );
  });

  /**
   * Settles the previous cycle's threads once the next cycle's worker exists.
   * Settling waits for that launch: a worktree whose threads are all settled is
   * removable, and the run's starting worktree must survive while the run lives.
   */
  const settleFinishedCycle = Effect.fn("PipelineService.settleFinishedCycle")(function* (
    run: PipelineRunState,
  ) {
    if (run.workerThreadId === null) return;
    const previous = run.history[run.history.length - 1];
    if (previous === undefined) return;
    for (const threadId of [previous.workerThreadId, previous.verifierThreadId]) {
      if (threadId === null || threadId === run.workerThreadId) continue;
      yield* settleThread(run.runId, threadId);
    }
    if (previous.workerThreadId !== null && previous.workerThreadId !== run.workerThreadId) {
      yield* leave({ threadId: previous.workerThreadId });
    }
  });

  /** Settles the threads a finished run still names and drops the worker's pipeline state. */
  const settleRunThreads = Effect.fn("PipelineService.settleRunThreads")(function* (
    run: PipelineRunState,
  ) {
    for (const threadId of [run.workerThreadId, run.verifierThreadId]) {
      if (threadId === null) continue;
      yield* settleThread(run.runId, threadId);
    }
    if (run.workerThreadId !== null) yield* leave({ threadId: run.workerThreadId });
  });

  /** Uniform refusal for a missing run or one owned by another thread. */
  const ownedRun = Effect.fn("PipelineService.ownedRun")(function* (input: PipelineRunTargetInput) {
    const run = yield* getRun(input.runId);
    if (
      run === undefined ||
      (input.requestedBy !== null && run.ownerThreadId !== input.requestedBy)
    ) {
      return yield* failure("Run not found or not owned by this thread.");
    }
    return run;
  });

  /** Deterministic per event: a replayed wake-up dedupes, a changed detail is a new event. */
  const wakeCommandId = (run: PipelineRunState, kind: string, detail: string): CommandId => {
    let hash = 0;
    for (let index = 0; index < detail.length; index += 1) {
      hash = (hash * 31 + detail.charCodeAt(index)) | 0;
    }
    return CommandId.make(`pipeline-run:${run.runId}:wake:${kind}:${run.cycle}:${hash}`);
  };

  /**
   * Sends one wake-up to the owner thread. False when the owner is gone or the send failed.
   * Direct runs deliberately skip the agent wake-up and report it as handled, so waits do not retry.
   */
  const notifyOwner = Effect.fn("PipelineService.notifyOwner")(function* (
    run: PipelineRunState,
    kind: "worker" | "approval" | "rejections" | "end" | "cycle",
    text: string,
  ) {
    if (isDirectPipeline(yield* definitions.current, run.pipelineId)) return true;
    const ownerShell = yield* getShell(run.ownerThreadId);
    if (ownerShell === null || ownerShell.deletedAt !== null) return false;
    const detail =
      kind === "end" ? `${run.status}:${run.detail ?? ""}` : (run.waiting?.detail ?? "");
    const commandId = wakeCommandId(run, kind, detail);
    const sent = yield* threadManagement
      .sendToThread({
        projectId: run.projectId,
        commandId,
        threadId: run.ownerThreadId,
        messageId: MessageId.make(`${commandId}:message`),
        text,
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(Effect.result);
    if (Result.isFailure(sent)) {
      yield* Effect.logWarning("could not wake the run owner; the next pass retries", {
        runId: run.runId,
        cause: sent.failure,
      });
      return false;
    }
    return true;
  });

  /** The stage report text for an approval wake-up, read from the worker's workspace. */
  const readStageReport = Effect.fn("PipelineService.readStageReport")(function* (
    run: PipelineRunState,
    stageId: PipelineStageId,
    workerShell: PipelineThreadShell,
  ) {
    const projectRoot = yield* runFiles.projectRoot(run.projectId);
    const workspace = workerShell.worktreePath ?? projectRoot;
    if (workspace === null) return "No stage report was found.";
    const report = yield* runFiles.readTextFile(
      path.join(workspace, ".pipeline-reports", `${stageId}.md`),
    );
    if (report === null) return `No stage report was found at .pipeline-reports/${stageId}.md.`;
    return cutChars(report, MAX_STAGE_REPORT_WAKE_CHARS).text;
  });

  const endRun = Effect.fn("PipelineService.endRun")(function* (
    run: PipelineRunState,
    status: "done" | "failed" | "stopped",
    detail: string,
  ) {
    const ended = yield* saveRun({ ...run, status, detail, holdUntil: null, waiting: null });
    yield* Effect.logInfo("pipeline run ended", {
      runId: run.runId,
      status,
      cycle: run.cycle,
      totals: ended.totals,
    });
    yield* settleRunThreads(ended);
    yield* notifyOwner(
      ended,
      "end",
      wakeRunEnded({
        runId: ended.runId,
        status,
        detail,
        cycle: ended.cycle,
        maxCycles: ended.maxCycles,
        totals: ended.totals,
      }),
    );
    // The run is terminal and reconcileRun exits early for terminal runs, so the
    // per-run in-memory entries can be dropped here.
    yield* Ref.update(runSemaphores, (map) => {
      const rest = new Map(map);
      rest.delete(ended.runId);
      return rest;
    });
    if (ended.verifierThreadId !== null) {
      const verifierThreadId = ended.verifierThreadId;
      yield* Ref.update(verifierLastText, (map) => {
        const rest = new Map(map);
        rest.delete(verifierThreadId);
        return rest;
      });
    }
    return ended;
  });

  /**
   * Records one cycle's outcome, writes the run directory, then ends, pauses or
   * advances the run. The run directory is written before the record so a crash
   * between the two replays the write instead of losing the verdict.
   */
  const recordCycle = Effect.fn("PipelineService.recordCycle")(function* (
    run: PipelineRunState,
    outcome: "verified" | "rejected" | "failed",
    detail: string | null,
    options: { readonly done?: boolean; readonly reply?: string } = {},
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const cut = detail === null ? null : cutChars(detail, MAX_CYCLE_DETAIL_CHARS).text;
    const entry: PipelineRunCycle = {
      cycle: run.cycle,
      outcome,
      ...(cut === null ? {} : { detail: cut }),
      workerThreadId: run.workerThreadId,
      verifierThreadId: run.verifierThreadId,
      at: now,
    };
    const consecutiveFailures = outcome === "failed" ? run.consecutiveFailures + 1 : 0;
    const consecutiveRejections = outcome === "rejected" ? run.consecutiveRejections + 1 : 0;
    const consecutiveDone =
      outcome === "verified" && options.done === true ? run.consecutiveDone + 1 : 0;
    const totals = {
      verified: run.totals.verified + (outcome === "verified" ? 1 : 0),
      rejected: run.totals.rejected + (outcome === "rejected" ? 1 : 0),
      failed: run.totals.failed + (outcome === "failed" ? 1 : 0),
    };
    const pendingFindings =
      outcome === "verified"
        ? options.done === true
          ? "The last verification found nothing left to do. Confirm nothing remains before starting more work."
          : null
        : cut;
    const recorded: PipelineRunState = {
      ...run,
      history: [...run.history, entry].slice(-MAX_HISTORY_CYCLES),
      totals,
      consecutiveFailures,
      consecutiveRejections,
      consecutiveDone,
      pendingFindings,
      verifierReminded: false,
      holdUntil: null,
      waiting: null,
      detail: null,
    };
    const projectRoot = yield* runFiles.projectRoot(run.projectId);
    if (projectRoot !== null) {
      const dir = path.join(projectRoot, runDirRelative(run.runId));
      if (options.reply !== undefined) {
        const verificationPath = path.join(dir, RUN_VERIFICATION_FILE);
        const existing = yield* runFiles.readTextFile(verificationPath);
        yield* runFiles.writeTextFile(
          verificationPath,
          appendVerificationSection(
            existing,
            verificationSection({ cycle: run.cycle, outcome, reply: options.reply }),
          ),
        );
      }
      yield* runFiles.appendTextFile(
        path.join(dir, RUN_VERIFICATION_LOG_FILE),
        `${verificationLogLine({
          cycle: run.cycle,
          outcome,
          detail: cut,
          workerThreadId: run.workerThreadId,
          verifierThreadId: run.verifierThreadId,
          at: now,
        })}\n`,
      );
    }
    yield* Effect.logInfo("pipeline run cycle recorded", {
      runId: run.runId,
      cycle: run.cycle,
      outcome,
    });
    if (outcome === "failed" && consecutiveFailures >= 3) {
      return yield* endRun(
        recorded,
        "failed",
        `Three cycles failed in a row. Last: ${cut ?? "no detail given"}.`,
      );
    }
    if (outcome === "verified" && options.done === true && consecutiveDone >= 2) {
      return yield* endRun(recorded, "done", "Two cycles in a row found nothing left to do.");
    }
    if (run.cycle >= run.maxCycles) {
      return yield* endRun(
        recorded,
        "done",
        `Reached the cycle limit of ${run.maxCycles}; the last cycle was ${outcome}.`,
      );
    }
    const direct = isDirectPipeline(yield* definitions.current, run.pipelineId);
    // Direct mode keeps the worker and uses verifying + no verifier as the persisted
    // "restart this worker" marker. Owner mode keeps the existing fresh-launch path.
    const advanced: PipelineRunState = {
      ...recorded,
      cycle: run.cycle + 1,
      status: direct ? "verifying" : "running",
      workerThreadId: direct ? run.workerThreadId : null,
      verifierThreadId: null,
    };
    if (outcome === "rejected" && consecutiveRejections >= 5) {
      const paused = yield* saveRun({
        ...advanced,
        status: "waiting_input",
        waiting: {
          kind: "rejections",
          detail: `Five cycles in a row were rejected. Last findings: ${cut ?? "none given"}.`,
          ownerNotified: false,
        },
      });
      const findings = paused.history
        .slice(-5)
        .map((entry) => `Cycle ${entry.cycle} (${entry.outcome}): ${entry.detail ?? "no detail"}`)
        .join("\n");
      const sent = yield* notifyOwner(
        paused,
        "rejections",
        wakeRejections({ runId: paused.runId, cycle: paused.cycle, findings }),
      );
      const waiting = paused.waiting;
      if (sent && waiting !== null) {
        return yield* saveRun({ ...paused, waiting: { ...waiting, ownerNotified: true } });
      }
      return paused;
    }
    const advanced2 = yield* saveRun(advanced);
    // Every recorded cycle reports to the owner, not only waits/gates/pauses/ends:
    // failed cycles and in-flight cycles were otherwise invisible between gates.
    // Runs that end or pause return above — endRun and the pause branch notify already.
    yield* notifyOwner(
      { ...advanced2, cycle: entry.cycle },
      "cycle",
      wakeCycleRecorded({
        runId: run.runId,
        cycle: entry.cycle,
        maxCycles: run.maxCycles,
        outcome,
        detail: cut,
        totals: advanced2.totals,
      }),
    );
    return advanced2;
  });

  /** Starts the worker's first stage with the cycle appendix; failures retry on the next pass. */
  const startWorkerStage = Effect.fn("PipelineService.startWorkerStage")(function* (
    run: PipelineRunState,
    pipeline: PipelineDefinition,
    stage: PipelineStage,
    resend = false,
  ) {
    const workerThreadId = run.workerThreadId;
    if (workerThreadId === null) return false;
    const definitionState = yield* definitions.current;
    const { loopSuffix } = definitionState;
    if (loopSuffix === null) {
      yield* endRun(
        run,
        "failed",
        "loopSuffix is missing from pipelines.yaml; no built-in default is used.",
      );
      return false;
    }
    const direct = isDirectPipeline(definitionState, run.pipelineId);
    const restart =
      direct &&
      (run.history.length > 0 || (yield* SubscriptionRef.get(statesRef)).has(workerThreadId));
    const projectRoot = yield* runFiles.projectRoot(run.projectId);
    const dir = projectRoot === null ? null : path.join(projectRoot, runDirRelative(run.runId));
    const progress =
      dir === null ? null : yield* runFiles.readTextFile(path.join(dir, RUN_PROGRESS_COPY_FILE));
    const verification =
      dir === null ? null : yield* runFiles.readTextFile(path.join(dir, RUN_VERIFICATION_FILE));
    const appendix = buildWorkerAppendix({
      loopSuffixTemplate: loopSuffix,
      params: {
        input: run.input,
        cycle: run.cycle,
        maxCycles: run.maxCycles,
        cycleReset: direct ? "with fresh provider context in the same thread" : "in a fresh thread",
      },
      progress,
      progressNote: run.progressNote,
      lastVerification: lastVerificationBody(verification),
      pendingFindings: run.pendingFindings,
    });
    const result = yield* Effect.result(
      startStageWithOptions(
        {
          pipelineId: run.pipelineId,
          stageId: stage.id,
          commandId: CommandId.make(
            resend
              ? runRetryCommandId(run.runId, run.cycle, "worker-stage-1")
              : runCommandId(run.runId, run.cycle, "worker-stage-1"),
          ),
          threadId: workerThreadId,
          expected: null,
          input: run.input,
          automation: "auto",
          promptAppendix: appendix,
          creationSource: "server",
        },
        { restart, freshContext: restart },
      ),
    );
    if (Result.isFailure(result)) {
      yield* Effect.logWarning("could not start the worker's first stage; the next pass retries", {
        runId: run.runId,
        cycle: run.cycle,
        cause: result.failure,
      });
      return false;
    }
    return true;
  });

  /** Poll bounds for worktree provisioning, which runs as a thread setup stage after launch. */
  const WORKTREE_PROVISION_POLL = "250 millis";
  const WORKTREE_PROVISION_ATTEMPTS = 240;

  /**
   * A `worktree` launch returns before provisioning finishes — the setup stage creates
   * the worktree afterwards — so read the shell until the path lands instead of
   * trusting the launch result once.
   */
  const waitForWorktreePath = Effect.fn("PipelineService.waitForWorktreePath")(function* (
    threadId: ThreadId,
    launchedPath: string | null,
  ) {
    if (launchedPath !== null) return launchedPath;
    for (let attempt = 0; attempt < WORKTREE_PROVISION_ATTEMPTS; attempt += 1) {
      const shell = yield* getShell(threadId).pipe(Effect.orElseSucceed(() => null));
      if (shell === null || shell.deletedAt !== null) return null;
      if (shell.worktreePath !== null) return shell.worktreePath;
      yield* Effect.sleep(WORKTREE_PROVISION_POLL);
    }
    return null;
  });

  const launchWorker = Effect.fn("PipelineService.launchWorker")(function* (
    run: PipelineRunState,
    pipeline: PipelineDefinition,
  ) {
    const projectRoot = yield* runFiles.projectRoot(run.projectId);
    if (projectRoot === null) {
      yield* endRun(run, "failed", "The project no longer exists.");
      return false;
    }
    const stage = pipeline.stages[0];
    if (stage === undefined) {
      yield* endRun(run, "failed", `Pipeline "${pipeline.name}" has no stages.`);
      return false;
    }
    let workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy;
    if (run.workspace.type === "root") {
      workspaceStrategy = { type: "root" };
    } else if (run.workspace.path === null) {
      const baseRef = run.worker?.baseRef;
      if (baseRef === undefined) {
        yield* endRun(run, "failed", "The run lost the base ref for its starting worktree.");
        return false;
      }
      workspaceStrategy = {
        type: "worktree",
        baseRef,
        ...(run.worker?.branch === undefined ? {} : { branch: run.worker.branch }),
      };
    } else {
      if (!(yield* runFiles.pathExists(run.workspace.path))) {
        yield* endRun(run, "failed", "The run's starting worktree no longer exists.");
        return false;
      }
      workspaceStrategy = { type: "existing_worktree", worktreePath: run.workspace.path };
    }
    const title = run.worker?.title ?? pipeline.name;
    const launched = yield* runLaunch
      .launchThread({
        commandId: CommandId.make(runCommandId(run.runId, run.cycle, "worker-launch")),
        projectId: run.projectId,
        title: workerThreadTitle(title, run.cycle, run.ownerThreadTitle),
        group: runGroup(run.runId, pipeline.name),
        workspaceStrategy,
        modelSelection: run.ownerModelSelection,
        runtimeMode: run.ownerRuntimeMode,
        interactionMode: run.ownerInteractionMode,
      })
      .pipe(Effect.result);
    if (Result.isFailure(launched)) {
      yield* Effect.logWarning("pipeline run worker launch failed; recording the cycle as failed", {
        runId: run.runId,
        cycle: run.cycle,
        error: launched.failure.message,
      });
      yield* recordCycle(run, "failed", `Worker launch failed: ${launched.failure.message}`);
      return true;
    }
    const workerThreadId = launched.success.threadId;
    const provisionedPath =
      run.workspace.type === "worktree" && run.workspace.path === null
        ? yield* waitForWorktreePath(workerThreadId, launched.success.worktreePath)
        : null;
    // A stop can land while provisioning runs; the sticky-terminal save would keep
    // the record stopped, but the stage prompt must not go out for a dead run.
    const current = yield* getRun(run.runId);
    if (current === undefined || terminalRunStatuses.has(current.status)) return false;
    const workspace: PipelineRunState["workspace"] =
      run.workspace.type === "worktree" && run.workspace.path === null
        ? { type: "worktree", path: provisionedPath }
        : run.workspace;
    if (workspace.type === "worktree" && workspace.path === null) {
      yield* endRun(run, "failed", "The worker thread's worktree provisioning did not complete.");
      return false;
    }
    const started = yield* saveRun({
      ...run,
      workspace,
      workerThreadId,
      status: "running",
      verifierThreadId: null,
      verifierReminded: false,
      waiting: null,
      holdUntil: null,
      detail: null,
    });
    // A repeat launch replays through the receipt check and returns the same
    // thread; an existing pipeline state means stage 1 was already sent.
    const workerState = (yield* SubscriptionRef.get(statesRef)).get(workerThreadId);
    if (workerState === undefined) {
      yield* startWorkerStage(started, pipeline, stage);
    }
    yield* settleFinishedCycle(started);
    return true;
  });

  const launchVerifier = Effect.fn("PipelineService.launchVerifier")(function* (
    run: PipelineRunState,
    pipeline: PipelineDefinition,
    workerShell: PipelineThreadShell,
  ) {
    const workerThreadId = run.workerThreadId;
    if (workerThreadId === null) {
      yield* recordCycle(run, "failed", "The worker thread was missing before verification.");
      return true;
    }
    const projectRoot = yield* runFiles.projectRoot(run.projectId);
    const workerWorkspace = workerShell.worktreePath ?? projectRoot;
    let progressNote: string | null = null;
    let progressCopy: string | null = null;
    if (workerWorkspace !== null) {
      const written = yield* runFiles.readTextFile(
        path.join(workerWorkspace, ".pipeline-reports", PROGRESS_FILE_NAME),
      );
      const kept =
        projectRoot === null
          ? null
          : yield* runFiles.readTextFile(
              path.join(projectRoot, runDirRelative(run.runId), RUN_PROGRESS_COPY_FILE),
            );
      if (written === null || written === kept) {
        progressNote =
          kept === null
            ? "The last cycle left no progress file."
            : "The last cycle left no new progress file; the progress below is from an earlier cycle.";
      } else {
        progressCopy = written;
      }
    }
    // The verifier model resolves against the worker's provider instance; an
    // unresolvable value falls back to the worker's model.
    let modelSelection = workerShell.modelSelection;
    if (run.verifierModel !== undefined) {
      const slugs = yield* catalog.slugsForInstance(workerShell.modelSelection.instanceId);
      const resolved = resolvePipelineStageModel(run.verifierModel, slugs);
      if (resolved !== null) {
        modelSelection = { instanceId: workerShell.modelSelection.instanceId, model: resolved };
      }
    }
    const title = run.worker?.title ?? pipeline.name;
    const { loopVerifyPrompt } = yield* definitions.current;
    if (loopVerifyPrompt === null) {
      yield* endRun(
        run,
        "failed",
        "loopVerifyPrompt is missing from pipelines.yaml; no built-in default is used.",
      );
      return false;
    }
    const launched = yield* runLaunch
      .launchThread({
        commandId: CommandId.make(runCommandId(run.runId, run.cycle, "verifier-launch")),
        projectId: run.projectId,
        parentThreadId: workerThreadId,
        title: verifierThreadTitle(title, run.cycle, run.ownerThreadTitle),
        group: runGroup(run.runId, pipeline.name),
        workspaceStrategy:
          workerShell.worktreePath === null
            ? { type: "root" }
            : { type: "existing_worktree", worktreePath: workerShell.worktreePath },
        initialText: renderLoopVerifyPrompt(loopVerifyPrompt, {
          input: run.input,
          cycle: run.cycle,
          maxCycles: run.maxCycles,
        }),
        modelSelection,
        runtimeMode: run.ownerRuntimeMode,
        interactionMode: run.ownerInteractionMode,
      })
      .pipe(Effect.result);
    if (Result.isFailure(launched)) {
      yield* Effect.logWarning(
        "pipeline run verifier launch failed; recording the cycle as failed",
        {
          runId: run.runId,
          cycle: run.cycle,
          error: launched.failure.message,
        },
      );
      yield* recordCycle(run, "failed", `Verifier launch failed: ${launched.failure.message}`);
      return true;
    }
    // The kept progress copy is written only after the launch succeeded, so a
    // retried launch still compares the worker's file against the previous copy.
    if (progressCopy !== null && projectRoot !== null) {
      yield* runFiles.writeTextFile(
        path.join(projectRoot, runDirRelative(run.runId), RUN_PROGRESS_COPY_FILE),
        progressCopy,
      );
    }
    yield* saveRun({
      ...run,
      status: "verifying",
      waiting: null,
      verifierThreadId: launched.success.threadId,
      verifierReminded: false,
      progressNote,
    });
    return true;
  });

  const holdForLimit = Effect.fn("PipelineService.holdForLimit")(function* (
    run: PipelineRunState,
    shell: PipelineThreadShell,
  ) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const resetAt = shell.usageLimitResetAt ?? shell.limitRecovery?.resetAt ?? null;
    const holdUntil = resetAt ?? DateTime.formatIso(DateTime.makeUnsafe(nowMs + 15 * 60 * 1000));
    yield* Effect.logInfo("pipeline run held on a usage limit", {
      runId: run.runId,
      cycle: run.cycle,
      holdUntil,
    });
    return yield* saveRun({ ...run, status: "waiting_limit", holdUntil });
  });

  /** Re-sends the cut-off turn to the same thread once the hold has passed. */
  const reconcileLimitHold = Effect.fn("PipelineService.reconcileLimitHold")(function* (
    run: PipelineRunState,
    pipeline: PipelineDefinition,
  ) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const holdMs = run.holdUntil === null ? nowMs : Date.parse(run.holdUntil);
    if (Number.isFinite(holdMs) && holdMs > nowMs) return false;
    const workerShell = run.workerThreadId === null ? null : yield* getShell(run.workerThreadId);
    const workerState =
      run.workerThreadId === null
        ? undefined
        : (yield* SubscriptionRef.get(statesRef)).get(run.workerThreadId);
    if (
      run.verifierThreadId === null &&
      workerState?.status === "done" &&
      run.history.length > 0 &&
      isDirectPipeline(yield* definitions.current, run.pipelineId)
    ) {
      // The hold interrupted a direct restart, not a verifier turn. Restore its marker.
      yield* saveRun({ ...run, status: "verifying", holdUntil: null });
      return true;
    }
    if (workerState?.status === "done" && run.verifierThreadId !== null) {
      // The cut-off turn was the verifier's.
      const verifierShell = yield* getShell(run.verifierThreadId);
      if (verifierShell === null || verifierShell.deletedAt !== null) {
        yield* recordCycle(run, "failed", "The verifier thread was deleted.");
        return true;
      }
      if (verifierShell.activeRunId !== null || verifierShell.pendingRuntimeRequest !== null) {
        return false;
      }
      const { loopVerifyPrompt } = yield* definitions.current;
      if (loopVerifyPrompt === null) {
        yield* endRun(
          run,
          "failed",
          "loopVerifyPrompt is missing from pipelines.yaml; no built-in default is used.",
        );
        return true;
      }
      const retryId = runRetryCommandId(run.runId, run.cycle, "limit-resume-verifier");
      const sent = yield* threadManagement
        .sendToThread({
          projectId: run.projectId,
          commandId: CommandId.make(retryId),
          threadId: run.verifierThreadId,
          messageId: MessageId.make(`${retryId}:message`),
          text: `${renderLoopVerifyPrompt(loopVerifyPrompt, {
            input: run.input,
            cycle: run.cycle,
            maxCycles: run.maxCycles,
          })}\n\n${LIMIT_CUT_OFF_NOTE}`,
          attachments: [],
          mode: "queue",
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(Effect.result);
      if (Result.isFailure(sent)) {
        yield* Effect.logWarning("could not re-send the verify prompt; the next pass retries", {
          runId: run.runId,
          error: sent.failure.message,
        });
        return false;
      }
      yield* saveRun({ ...run, status: "verifying", holdUntil: null });
      return true;
    }
    // The cut-off turn was the worker's.
    if (workerShell === null || workerShell.deletedAt !== null || run.workerThreadId === null) {
      yield* recordCycle(run, "failed", "The worker thread was deleted.");
      return true;
    }
    if (workerShell.activeRunId !== null || workerShell.pendingRuntimeRequest !== null)
      return false;
    if (workerState === undefined) {
      const stage = pipeline.stages[0];
      if (stage === undefined) {
        yield* endRun(run, "failed", `Pipeline "${pipeline.name}" has no stages.`);
        return false;
      }
      const resumed = yield* saveRun({ ...run, status: "running", holdUntil: null });
      yield* startWorkerStage(resumed, pipeline, stage, true);
      return true;
    }
    const stage = pipeline.stages.find((entry) => entry.id === workerState.stageId);
    if (stage === undefined) {
      yield* recordCycle(run, "failed", "The worker's stage is no longer in the pipeline.");
      return true;
    }
    yield* saveRun({ ...run, status: "running", holdUntil: null, waiting: null });
    yield* startStage({
      pipelineId: run.pipelineId,
      stageId: stage.id,
      commandId: CommandId.make(runRetryCommandId(run.runId, run.cycle, "limit-resume-worker")),
      threadId: run.workerThreadId,
      expected: { pipelineId: workerState.pipelineId, stageId: workerState.stageId },
      input: run.input,
      automation: "auto",
      promptAppendix: `\n\n${LIMIT_CUT_OFF_NOTE}`,
      creationSource: "server",
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("could not re-send the worker's stage; the next pass retries", {
          runId: run.runId,
          cause,
        }),
      ),
    );
    return true;
  });

  const reconcileVerifier = Effect.fn("PipelineService.reconcileVerifier")(function* (
    run: PipelineRunState,
    pipeline: PipelineDefinition,
  ) {
    const workerShell = run.workerThreadId === null ? null : yield* getShell(run.workerThreadId);
    if (run.verifierThreadId === null) {
      // The launch failed earlier; retry while the worker is still done.
      if (workerShell === null || workerShell.deletedAt !== null || run.workerThreadId === null) {
        yield* recordCycle(run, "failed", "The worker thread was deleted before verification.");
        return true;
      }
      const workerState = (yield* SubscriptionRef.get(statesRef)).get(run.workerThreadId);
      if (workerState?.status !== "done") return false;
      return yield* launchVerifier(run, pipeline, workerShell);
    }
    const verifierThreadId = run.verifierThreadId;
    const verifierShell = yield* getShell(verifierThreadId);
    if (verifierShell === null || verifierShell.deletedAt !== null) {
      yield* recordCycle(run, "failed", "The verifier thread was deleted.");
      return true;
    }
    if (
      verifierShell.status === "failed" &&
      verifierShell.lastErrorClass === "usage_limit" &&
      verifierShell.activeRunId === null
    ) {
      yield* holdForLimit(run, verifierShell);
      return true;
    }
    if (verifierShell.activeRunId !== null || verifierShell.pendingRuntimeRequest !== null) {
      return false;
    }
    const lastText = (yield* Ref.get(verifierLastText)).get(verifierThreadId);
    if (lastText === undefined) return false;
    const reading = pipelineVerdictOf(lastText);
    if (
      reading === null ||
      (reading.verdict !== "verified" &&
        reading.verdict !== "rejected" &&
        reading.verdict !== "done")
    ) {
      if (!run.verifierReminded) {
        const sent = yield* threadManagement
          .sendToThread({
            projectId: run.projectId,
            commandId: CommandId.make(runCommandId(run.runId, run.cycle, "verify-reminder")),
            threadId: verifierThreadId,
            messageId: MessageId.make(`pipeline-run-reminder:${run.runId}:${run.cycle}`),
            text: VERIFY_REMINDER,
            attachments: [],
            mode: "queue",
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(Effect.result);
        if (Result.isFailure(sent)) {
          yield* Effect.logWarning("could not send the verifier reminder; the next pass retries", {
            runId: run.runId,
            error: sent.failure.message,
          });
          return false;
        }
        yield* saveRun({ ...run, verifierReminded: true });
        return true;
      }
      yield* recordCycle(run, "failed", "The verifier left no verdict line twice.", {
        reply: lastText,
      });
      return true;
    }
    if (reading.verdict === "done") {
      yield* recordCycle(run, "verified", null, { done: true, reply: lastText });
      return true;
    }
    if (reading.verdict === "verified") {
      yield* recordCycle(run, "verified", null, { reply: lastText });
      return true;
    }
    yield* recordCycle(run, "rejected", reading.detail || "The verifier rejected the cycle.", {
      reply: lastText,
    });
    return true;
  });

  /** Restarts a direct run's reused worker after its previous cycle was recorded. */
  const restartDirectWorker = Effect.fn("PipelineService.restartDirectWorker")(function* (
    run: PipelineRunState,
    pipeline: PipelineDefinition,
  ) {
    const workerThreadId = run.workerThreadId;
    if (workerThreadId === null) {
      yield* saveRun({ ...run, status: "running" });
      return true;
    }
    const workerShell = yield* getShell(workerThreadId);
    if (workerShell === null || workerShell.deletedAt !== null) {
      yield* recordCycle(
        { ...run, workerThreadId: null },
        "failed",
        "The worker thread was deleted.",
      );
      return true;
    }
    if (
      workerShell.status === "failed" &&
      workerShell.lastErrorClass === "usage_limit" &&
      workerShell.activeRunId === null
    ) {
      yield* holdForLimit(run, workerShell);
      return true;
    }
    if (workerShell.activeRunId !== null || workerShell.pendingRuntimeRequest !== null)
      return false;
    const stage = pipeline.stages[0];
    if (stage === undefined) {
      yield* endRun(run, "failed", `Pipeline "${pipeline.name}" has no stages.`);
      return false;
    }
    const started = yield* startWorkerStage(run, pipeline, stage);
    if (!started) return false;
    const running = yield* saveRun({
      ...run,
      status: "running",
      waiting: null,
      detail: null,
      holdUntil: null,
    });
    yield* settleFinishedCycle(running);
    return true;
  });

  /**
   * Reads the run record and the observed thread states and performs the next
   * missing action. All control state comes from the record and the threads;
   * every action carries a deterministic command id so a repeat replays.
   * Returns true when the pass changed the record, so the caller can pass again.
   */
  const reconcileRunLocked = Effect.fn("PipelineService.reconcileRunLocked")(function* (
    runId: PipelineRunId,
  ) {
    const run = yield* getRun(runId);
    if (run === undefined) return false;
    if (terminalRunStatuses.has(run.status)) {
      yield* settleRunThreads(run);
      return false;
    }
    const definitionState = yield* definitions.current;
    const { pipelines, loopSuffix, loopVerifyPrompt } = definitionState;
    const pipeline = pipelines.find((entry) => entry.id === run.pipelineId);
    if (pipeline === undefined) {
      yield* endRun(
        run,
        "failed",
        `The pipeline "${run.pipelineId}" is no longer in pipelines.yaml.`,
      );
      return false;
    }
    if (loopSuffix === null || loopVerifyPrompt === null) {
      yield* endRun(
        run,
        "failed",
        "Loop runs require loopSuffix and loopVerifyPrompt in pipelines.yaml; no built-in defaults are used.",
      );
      return false;
    }
    if (run.status === "waiting_limit") {
      return yield* reconcileLimitHold(run, pipeline);
    }
    if (run.waiting?.kind === "rejections") return false;
    if (
      run.status === "verifying" &&
      run.verifierThreadId === null &&
      isDirectPipeline(definitionState, run.pipelineId)
    ) {
      return yield* restartDirectWorker(run, pipeline);
    }
    if (run.status === "verifying") {
      return yield* reconcileVerifier(run, pipeline);
    }
    if (run.workerThreadId === null) {
      return yield* launchWorker(run, pipeline);
    }
    const workerShell = yield* getShell(run.workerThreadId);
    if (workerShell === null || workerShell.deletedAt !== null) {
      yield* recordCycle(run, "failed", "The worker thread was deleted.");
      return true;
    }
    if (
      workerShell.status === "failed" &&
      workerShell.lastErrorClass === "usage_limit" &&
      workerShell.activeRunId === null
    ) {
      yield* holdForLimit(run, workerShell);
      return true;
    }
    const workerState = (yield* SubscriptionRef.get(statesRef)).get(run.workerThreadId);
    if (workerState === undefined) {
      // The launch succeeded but stage 1 was never sent; send it now.
      const stage = pipeline.stages[0];
      if (stage === undefined) {
        yield* endRun(run, "failed", `Pipeline "${pipeline.name}" has no stages.`);
        return false;
      }
      yield* startWorkerStage(run, pipeline, stage, true);
      return true;
    }
    switch (workerState.status) {
      case "running":
      case "verifying": {
        if (run.status === "waiting_input") {
          yield* saveRun({ ...run, status: "running", waiting: null, detail: null });
          return true;
        }
        return false;
      }
      case "waiting_input": {
        // An escalation handed the detail to the human; only the worker moving on clears it.
        if (run.waiting?.kind === "escalation") return false;
        const detail = workerState.detail ?? "The worker is waiting for input.";
        let current = run;
        if (
          run.status !== "waiting_input" ||
          run.waiting?.kind !== "worker" ||
          run.waiting.detail !== detail
        ) {
          current = yield* saveRun({
            ...run,
            status: "waiting_input",
            waiting: { kind: "worker", detail, ownerNotified: false },
            detail: null,
          });
        }
        const waiting = current.waiting;
        if (waiting !== null && !waiting.ownerNotified && current.workerThreadId !== null) {
          const sent = yield* notifyOwner(
            current,
            "worker",
            wakeWorkerWaiting({
              runId: current.runId,
              cycle: current.cycle,
              workerThreadId: current.workerThreadId,
              reason: detail,
            }),
          );
          if (sent) {
            yield* saveRun({ ...current, waiting: { ...waiting, ownerNotified: true } });
            return true;
          }
        }
        return false;
      }
      case "waiting_approval": {
        if (run.waiting?.kind === "escalation") return false;
        const stage = pipeline.stages.find((entry) => entry.id === workerState.stageId);
        const stageName = stage?.name ?? workerState.stageId;
        const detail = `The worker waits at the "${stageName}" approval gate.`;
        let current = run;
        if (
          run.status !== "waiting_input" ||
          run.waiting?.kind !== "approval" ||
          run.waiting.detail !== detail
        ) {
          current = yield* saveRun({
            ...run,
            status: "waiting_input",
            waiting: { kind: "approval", detail, ownerNotified: false },
            detail: null,
          });
        }
        const waiting = current.waiting;
        if (waiting !== null && !waiting.ownerNotified && current.workerThreadId !== null) {
          const reportText = yield* readStageReport(current, workerState.stageId, workerShell);
          const sent = yield* notifyOwner(
            current,
            "approval",
            wakeApprovalGate({
              runId: current.runId,
              cycle: current.cycle,
              workerThreadId: current.workerThreadId,
              stageName,
              reportText,
            }),
          );
          if (sent) {
            yield* saveRun({ ...current, waiting: { ...waiting, ownerNotified: true } });
            return true;
          }
        }
        return false;
      }
      case "failed": {
        yield* recordCycle(run, "failed", workerState.detail ?? "The worker's pipeline failed.");
        return true;
      }
      case "done": {
        return yield* launchVerifier(run, pipeline, workerShell);
      }
      default:
        return false;
    }
  });

  const reconcileRun = Effect.fn("PipelineService.reconcileRun")(function* (runId: PipelineRunId) {
    const run = yield* getRun(runId);
    if (run === undefined || terminalRunStatuses.has(run.status)) return;
    const existing = (yield* Ref.get(runSemaphores)).get(runId);
    const semaphore = existing ?? (yield* Semaphore.make(1));
    if (existing === undefined) {
      yield* Ref.update(runSemaphores, (map) => new Map(map).set(runId, semaphore));
    }
    return yield* semaphore.withPermits(1)(
      Effect.gen(function* () {
        // One pass can leave the record calling for another action (a recorded
        // cycle advances the run, a launched worker starts its stage), so keep
        // passing while a pass changed something. The bound only guards against
        // a pass that reports progress without making any.
        for (let pass = 0; pass < 10; pass += 1) {
          if (!(yield* reconcileRunLocked(runId))) return;
        }
      }),
    );
  });

  const requestReconcile = (runId: PipelineRunId) =>
    Effect.forkDetach(
      reconcileRun(runId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("pipeline run reconcile failed", { runId, cause }),
        ),
      ),
    ).pipe(Effect.asVoid);

  const reconcileAllLive = Effect.gen(function* () {
    for (const run of yield* liveRuns) yield* requestReconcile(run.runId);
  });

  /** Creates a run record; the reconciler launches the first worker. Retries by commandId return the existing run. */
  const startRun = Effect.fn("PipelineService.startRun")(function* (input: PipelineStartRunInput) {
    const definitionState = yield* definitions.current;
    const { pipelines, loopSuffix, loopVerifyPrompt } = definitionState;
    const pipeline = pipelines.find((entry) => entry.id === input.pipelineId);
    if (pipeline === undefined) {
      return yield* failure(`There is no pipeline "${input.pipelineId}" in pipelines.yaml.`);
    }
    if (LOOP_STARTER_PIPELINE_IDS.has(input.pipelineId)) {
      return yield* failure(
        "Loop starter pipelines cannot be loop targets. Choose a work pipeline such as goal or goal-direct.",
      );
    }
    if (loopSuffix === null || loopVerifyPrompt === null) {
      return yield* failure(
        "Loop runs require loopSuffix and loopVerifyPrompt in pipelines.yaml; no built-in defaults are used.",
      );
    }
    if (pipeline.stages.length === 0) {
      return yield* failure(`Pipeline "${pipeline.name}" has no stages.`);
    }
    if (input.maxCycles < 1 || input.maxCycles > 1000) {
      return yield* failure("maxCycles must be between 1 and 1000.");
    }
    const ownerShell = yield* getShell(input.ownerThreadId);
    if (ownerShell === null || ownerShell.deletedAt !== null) {
      return yield* failure("This thread no longer exists.");
    }
    // The dedup check and the save share one lock acquisition, so two concurrent
    // retries with the same commandId cannot both create a run. Side effects
    // (run directory, log, reconcile trigger) only happen for a newly created run.
    const saved = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const runs = yield* SubscriptionRef.get(runsRef);
        const duplicate = [...runs.values()].find(
          (existing) => existing.commandId === input.commandId,
        );
        if (duplicate !== undefined) return { run: duplicate, created: false } as const;
        const run: PipelineRunState = {
          runId: PipelineRunId.make(`run-${SecureRandom.uuidV4Unsafe()}`),
          commandId: input.commandId,
          pipelineId: input.pipelineId,
          projectId: ownerShell.projectId,
          input: input.input,
          ownerThreadId: input.ownerThreadId,
          ownerThreadTitle: ownerShell.title,
          ownerModelSelection: ownerShell.modelSelection,
          ownerRuntimeMode: ownerShell.runtimeMode,
          ownerInteractionMode: ownerShell.interactionMode,
          workspace:
            input.worker?.baseRef === undefined
              ? { type: "root" }
              : { type: "worktree", path: null },
          ...(input.worker === undefined ? {} : { worker: input.worker }),
          ...(input.verifierModel === undefined ? {} : { verifierModel: input.verifierModel }),
          cycle: 1,
          maxCycles: input.maxCycles,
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
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        };
        return { run: yield* saveRunUnlocked(run), created: true } as const;
      }),
    );
    if (!saved.created) return saved.run;
    const projectRoot = yield* runFiles.projectRoot(saved.run.projectId);
    if (projectRoot !== null) {
      yield* runFiles
        .writeTextFile(
          path.join(projectRoot, runDirRelative(saved.run.runId), RUN_VERIFICATION_LOG_FILE),
          "",
        )
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("could not create the run directory", {
              runId: saved.run.runId,
              cause,
            }),
          ),
        );
    }
    yield* Effect.logInfo("pipeline run started", {
      runId: saved.run.runId,
      pipelineId: input.pipelineId,
      maxCycles: input.maxCycles,
    });
    yield* requestReconcile(saved.run.runId);
    return saved.run;
  });

  // In an "auto" pipeline, when the turn of the current stage (or its
  // verifier) ends, the server reads the PIPELINE: verdict from the last
  // assistant reply and sends the next stage itself — no human in the loop.

  const orchestrator = yield* PipelineEventSource;

  /** Last finished assistant reply per pipeline thread, tracked from events. */
  const lastAssistantText = yield* Ref.make(new Map<ThreadId, string>());

  /**
   * Run statuses whose end finishes a stage turn. A pause (`interrupted`) or a
   * dropped run (`cancelled`) is not a finished turn: the stage stays as it was
   * and the resumed run's own end is evaluated.
   */
  const TURN_END_RUN_STATUSES = new Set(["completed", "failed", "rolled_back"]);

  /**
   * Highest run ordinal already evaluated per pipeline thread. One run's
   * terminal `run.updated` can arrive twice (the turn-end checkpoint capture
   * repeats it); evaluating each run once keeps the repeat from consuming the
   * verdict a second time and queueing a phantom continuation.
   */
  const evaluatedRunOrdinal = yield* Ref.make(new Map<ThreadId, number>());

  /** Sends the next stage's prompt, or marks the pipeline done / waits for approval. */
  const advanceOrWait = Effect.fn("PipelineService.advanceOrWait")(function* (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly instanceId: ProviderInstanceId;
    readonly pipeline: PipelineDefinition;
    readonly stage: PipelineStage;
    readonly index: number;
    readonly state: ThreadPipelineState;
  }) {
    const { pipeline, stage, index, state } = input;
    const next = pipeline.stages[index + 1];
    if (next === undefined) {
      yield* save({
        threadId: state.threadId,
        pipelineId: state.pipelineId,
        stageId: state.stageId,
        input: state.input,
        status: "done",
        detail: null,
        history: state.history,
        continuations: state.continuations,
      });
      return;
    }
    if (stage.approval === true) {
      yield* save({
        threadId: state.threadId,
        pipelineId: state.pipelineId,
        stageId: state.stageId,
        input: state.input,
        status: "waiting_approval",
        detail: null,
        history: state.history,
        continuations: state.continuations,
      });
      return;
    }
    // A person's queued turn speaks first: its verdict decides whether this stage moves on.
    if (yield* threadManagement.hasQueuedHumanTurn(state.threadId)) {
      yield* save({
        threadId: state.threadId,
        pipelineId: state.pipelineId,
        stageId: state.stageId,
        input: state.input,
        status: "waiting_input",
        detail: `Your queued message runs first; "${next.name}" starts once it has.`,
        history: state.history,
        continuations: state.continuations,
      });
      return;
    }
    yield* sendStage({
      pipelineId: pipeline.id,
      stage: next,
      commandId: CommandId.make(`pipeline-auto:${SecureRandom.uuidV4Unsafe()}`),
      threadId: input.threadId,
      projectId: input.projectId,
      instanceId: input.instanceId,
      input: state.input,
      creationSource: "server",
    });
  });

  /**
   * Evaluates a pipeline thread whose turn just ended, in an "auto" pipeline:
   * reads the PIPELINE: verdict from the last assistant reply and advances,
   * verifies, waits for approval, or stops on FAILED/WAITING. Caller must not
   * hold the lock; evaluate takes it and re-reads the state.
   */
  const evaluate = Effect.fn("PipelineService.evaluate")(function* (
    threadId: ThreadId,
    runStatus: string,
  ) {
    const { pipelines } = yield* definitions.current;
    const state = (yield* SubscriptionRef.get(statesRef)).get(threadId);
    if (
      state === undefined ||
      (state.status !== "running" &&
        state.status !== "verifying" &&
        state.status !== "waiting_input")
    ) {
      return;
    }
    const pipeline = pipelines.find((entry) => entry.id === state.pipelineId);
    // The thread's own override wins over the pipeline definition's mode.
    if (pipeline === undefined || (state.automation ?? pipeline.automation ?? "manual") !== "auto")
      return;
    const index = pipeline.stages.findIndex((entry) => entry.id === state.stageId);
    const stage = index === -1 ? undefined : pipeline.stages[index];
    if (stage === undefined) return;
    const thread = yield* threadManagement.getThreadShell(threadId).pipe(Effect.orDie);
    if (thread === null || thread.deletedAt !== null) return;
    if (thread.activeRunId !== null || thread.pendingRuntimeRequest !== null) return;

    // Each turn's reply is judged once, so a reply-less later turn can't reuse an old verdict.
    const lastText = yield* Ref.modify(lastAssistantText, (map) => {
      const rest = new Map(map);
      rest.delete(threadId);
      return [map.get(threadId), rest] as const;
    });
    const reading = lastText === undefined ? null : pipelineVerdictOf(lastText);
    const now = DateTime.formatIso(yield* DateTime.now);

    // Clear the child association on terminal verdicts from sub-agent stages.
    // save() checks the reverse index when preserving childThreadId, so all
    // subsequent saves in this evaluate call will clear it automatically.
    if (
      state.childThreadId != null &&
      (reading?.verdict === "done" || reading?.verdict === "failed")
    ) {
      yield* clearChild(state.childThreadId);
    }

    // A child thread interrupted or cancelled mid-run has no resume path
    // (continuation is unsupported). Mark the stage failed instead of
    // falling through to the quiet-turn path.
    if (
      state.childThreadId != null &&
      state.status === "running" &&
      (runStatus === "interrupted" || runStatus === "cancelled")
    ) {
      yield* clearChild(state.childThreadId);
      yield* save({
        threadId,
        pipelineId: state.pipelineId,
        stageId: state.stageId,
        input: state.input,
        status: "failed",
        detail: `The child thread's run ended as ${runStatus}.`,
        history: [
          ...state.history,
          { stageId: state.stageId, outcome: "failed", detail: runStatus, at: now },
        ],
        continuations: state.continuations,
        childThreadId: null,
      });
      return;
    }

    // Sub-agent stages don't support continuation turns: the prompt is
    // conversation-based and the parent lacks the child's context.
    // Only fires from "running" — never hijacks waiting_input resumes.
    const isSubAgentStage = stage?.execution === "sub-agent";
    if (
      isSubAgentStage &&
      state.status === "running" &&
      state.childThreadId != null &&
      reading === null
    ) {
      yield* clearChild(state.childThreadId);
      yield* save({
        threadId,
        pipelineId: state.pipelineId,
        stageId: state.stageId,
        input: state.input,
        status: "waiting_input",
        detail:
          "Sub-agent stage ended without a verdict. Continuation is not supported for sub-agent stages. Restart the stage manually.",
        history: state.history,
        continuations: state.continuations,
        childThreadId: null,
      });
      return;
    }

    // A later turn (the person's answer, a PR watch wake-up) resumes a waiting stage only by
    // ending with a new DONE or FAILED. Its own WAITING reason replaces the one it was waiting on.
    if (state.status === "waiting_input") {
      if (reading?.verdict === "waiting" && reading.detail !== "") {
        yield* save({
          threadId,
          pipelineId: state.pipelineId,
          stageId: state.stageId,
          input: state.input,
          status: "waiting_input",
          detail: reading.detail,
          history: state.history,
          continuations: state.continuations,
        });
      }
      if (reading?.verdict !== "done" && reading?.verdict !== "failed") {
        return;
      }
    }

    if (state.status === "verifying") {
      if (reading?.verdict === "verified") {
        const verified = yield* save({
          threadId,
          pipelineId: state.pipelineId,
          stageId: state.stageId,
          input: state.input,
          status: "running",
          detail: null,
          history: [...state.history, { stageId: state.stageId, outcome: "done", at: now }],
          continuations: state.continuations,
        });
        yield* advanceOrWait({
          threadId,
          projectId: thread.projectId,
          instanceId: thread.modelSelection.instanceId,
          pipeline,
          stage,
          index,
          state: verified,
        });
      } else if (reading?.verdict === "rejected") {
        yield* save({
          threadId,
          pipelineId: state.pipelineId,
          stageId: state.stageId,
          input: state.input,
          status: "failed",
          detail: reading.detail || "Verification rejected the stage.",
          history: [
            ...state.history,
            {
              stageId: state.stageId,
              outcome: "failed",
              detail: reading.detail || undefined,
              at: now,
            },
          ],
          continuations: state.continuations,
        });
      } else {
        yield* save({
          threadId,
          pipelineId: state.pipelineId,
          stageId: state.stageId,
          input: state.input,
          status: "waiting_input",
          detail: reading?.detail ?? "The verifier left no PIPELINE: verdict line.",
          history: state.history,
          continuations: state.continuations,
        });
      }
      return;
    }

    // A stage work turn ended.
    if (reading?.verdict === "done") {
      // Verify before asking for approval, so the person approves work the verifier passed.
      if (stage.verifyPrompt !== undefined) {
        const commandId = CommandId.make(`pipeline-verify:${SecureRandom.uuidV4Unsafe()}`);
        const verifyModel = yield* resolveDeclaredModel({
          threadId,
          pipelineId: state.pipelineId,
          stage,
          instanceId: thread.modelSelection.instanceId,
        });
        yield* threadManagement
          .sendToThread({
            projectId: thread.projectId,
            commandId,
            threadId,
            messageId: MessageId.make(`pipeline-verify-message:${commandId}`),
            text: renderPipelineVerifyPrompt(stage.name, stage.id, stage.verifyPrompt, state.input),
            attachments: [],
            ...(verifyModel === undefined ? {} : { modelSelection: verifyModel }),
            mode: "queue",
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(Effect.mapError((cause) => failure("Could not send the verifier prompt.", cause)));
        yield* save({
          threadId,
          pipelineId: state.pipelineId,
          stageId: state.stageId,
          input: state.input,
          status: "verifying",
          detail: null,
          history: state.history,
          continuations: state.continuations,
        });
        return;
      }
      if (stage.approval === true) {
        yield* save({
          threadId,
          pipelineId: state.pipelineId,
          stageId: state.stageId,
          input: state.input,
          status: "waiting_approval",
          detail: null,
          history: [...state.history, { stageId: state.stageId, outcome: "done", at: now }],
          continuations: state.continuations,
        });
        return;
      }
      yield* advanceOrWait({
        threadId,
        projectId: thread.projectId,
        instanceId: thread.modelSelection.instanceId,
        pipeline,
        stage,
        index,
        state,
      });
      return;
    }
    if (reading?.verdict === "failed") {
      yield* save({
        threadId,
        pipelineId: state.pipelineId,
        stageId: state.stageId,
        input: state.input,
        status: "failed",
        detail: reading.detail || "The stage reported FAILED.",
        history: [
          ...state.history,
          {
            stageId: state.stageId,
            outcome: "failed",
            detail: reading.detail || undefined,
            at: now,
          },
        ],
        continuations: state.continuations,
      });
      return;
    }
    if (reading?.verdict === "waiting" || reading === null) {
      // A quiet completed turn in an auto pipeline with continuation budget
      // left gets a "continue" turn (like a /goal's idle continuation); only
      // WAITING or an exhausted budget stops for a person. A person's queued
      // turn is the next thing to run either way, so don't nudge over it.
      const canContinue =
        reading === null &&
        runStatus === "completed" &&
        state.continuations < (pipeline.maxContinuations ?? 0) &&
        !(yield* threadManagement.hasQueuedHumanTurn(threadId));
      if (canContinue) {
        const commandId = CommandId.make(`pipeline-continue:${SecureRandom.uuidV4Unsafe()}`);
        const continueModel = yield* resolveDeclaredModel({
          threadId,
          pipelineId: state.pipelineId,
          stage,
          instanceId: thread.modelSelection.instanceId,
        });
        yield* threadManagement
          .sendToThread({
            projectId: thread.projectId,
            commandId,
            threadId,
            messageId: MessageId.make(`pipeline-continue-message:${commandId}`),
            text: renderPipelineContinuationPrompt(stage.name),
            attachments: [],
            ...(continueModel === undefined ? {} : { modelSelection: continueModel }),
            mode: "queue",
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(
            Effect.mapError((cause) => failure("Could not send the continuation prompt.", cause)),
          );
        yield* save({
          threadId,
          pipelineId: state.pipelineId,
          stageId: state.stageId,
          input: state.input,
          status: state.status,
          detail: null,
          history: state.history,
          continuations: state.continuations + 1,
        });
        return;
      }
      yield* save({
        threadId,
        pipelineId: state.pipelineId,
        stageId: state.stageId,
        input: state.input,
        status: "waiting_input",
        detail:
          reading?.verdict === "waiting" && reading.detail === ""
            ? "PIPELINE: WAITING without a reason: name what it waits for and who or what must act."
            : (reading?.detail ??
              (runStatus === "completed" ? "No PIPELINE: verdict line in the final reply." : null)),
        history: state.history,
        continuations: state.continuations,
      });
      return;
    }
    // The run itself failed without a verdict line.
    yield* save({
      threadId,
      pipelineId: state.pipelineId,
      stageId: state.stageId,
      input: state.input,
      status: "failed",
      detail: `The run ended as ${runStatus}.`,
      history: state.history,
      continuations: state.continuations,
    });
  }, lock.withPermits(1));

  const handleEvent = Effect.fn("PipelineService.handleEvent")(function* (
    event: OrchestrationV2DomainEvent,
  ) {
    if (
      event.type === "message.updated" &&
      event.payload.role === "assistant" &&
      !event.payload.streaming
    ) {
      const states = yield* SubscriptionRef.get(statesRef);
      const childMap = yield* Ref.get(childToParent);
      const parentId = childMap.get(event.payload.threadId);
      const targetId = parentId ?? event.payload.threadId;
      if (states.has(targetId)) {
        yield* Ref.update(lastAssistantText, (map) =>
          new Map(map).set(targetId, event.payload.text),
        );
      }
      for (const run of yield* liveRuns) {
        if (run.verifierThreadId === event.payload.threadId) {
          yield* Ref.update(verifierLastText, (map) =>
            new Map(map).set(event.payload.threadId, event.payload.text),
          );
        }
      }
      return;
    }
    // Child threads have no resume path (continuation is unsupported), so
    // interrupted/cancelled are terminal for them even though parent threads
    // treat them as pausable.
    const CHILD_TURN_END_STATUSES = new Set([...TURN_END_RUN_STATUSES, "interrupted", "cancelled"]);
    if (event.type === "run.updated") {
      if (
        TURN_END_RUN_STATUSES.has(event.payload.status) ||
        event.payload.status === "interrupted" ||
        event.payload.status === "cancelled"
      ) {
        for (const run of yield* liveRuns) {
          if (run.workerThreadId === event.threadId || run.verifierThreadId === event.threadId) {
            yield* requestReconcile(run.runId);
          }
        }
      }
      const states = yield* SubscriptionRef.get(statesRef);
      const childMap = yield* Ref.get(childToParent);
      const parentId = childMap.get(event.threadId);
      const isChild = parentId !== undefined;
      const terminalStatuses = isChild ? CHILD_TURN_END_STATUSES : TURN_END_RUN_STATUSES;
      if (!terminalStatuses.has(event.payload.status)) return;
      const targetId = parentId ?? event.threadId;
      if (states.has(targetId)) {
        const already = yield* Ref.modify(evaluatedRunOrdinal, (map) => {
          const rest = new Map(map);
          const key = event.threadId;
          const seen = (rest.get(key) ?? 0) >= event.payload.ordinal;
          if (!seen) rest.set(key, event.payload.ordinal);
          return [seen, rest] as const;
        });
        if (!already) {
          yield* Effect.forkDetach(evaluate(targetId, event.payload.status));
        }
      }
    }
    if (event.type === "thread.deleted") {
      for (const run of yield* liveRuns) {
        if (
          run.workerThreadId === event.threadId ||
          run.verifierThreadId === event.threadId ||
          run.ownerThreadId === event.threadId
        ) {
          yield* requestReconcile(run.runId);
        }
      }
    }
  });

  // Seed the last-reply map by replaying each pipeline thread's stored
  // message events (the stream then stays live for that thread, which is
  // harmless: the update is idempotent), and follow all events live.
  yield* Effect.gen(function* () {
    const states = yield* SubscriptionRef.get(statesRef);
    for (const threadId of states.keys()) {
      yield* Effect.forkDetach(
        orchestrator
          .streamStoredEventsFrom({ threadId, afterSequence: 0, eventType: "message.updated" })
          .pipe(
            Stream.filter(
              (
                stored,
              ): stored is typeof stored & {
                event: Extract<OrchestrationV2DomainEvent, { type: "message.updated" }>;
              } => stored.event.type === "message.updated",
            ),
            Stream.filter(
              (stored) =>
                stored.event.payload.role === "assistant" && !stored.event.payload.streaming,
            ),
            Stream.runForEach((stored) =>
              Ref.update(lastAssistantText, (map) =>
                new Map(map).set(threadId, stored.event.payload.text),
              ),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("pipeline watcher seed failed", { threadId, cause }),
            ),
          ),
      );
    }
  }).pipe(Effect.forkScoped);
  // Rebuild the verifier reply cache from stored events, as for pipeline threads.
  yield* Effect.gen(function* () {
    for (const run of yield* liveRuns) {
      const verifierThreadId = run.verifierThreadId;
      if (verifierThreadId === null) continue;
      yield* Effect.forkDetach(
        orchestrator
          .streamStoredEventsFrom({
            threadId: verifierThreadId,
            afterSequence: 0,
            eventType: "message.updated",
          })
          .pipe(
            Stream.filter(
              (
                stored,
              ): stored is typeof stored & {
                event: Extract<OrchestrationV2DomainEvent, { type: "message.updated" }>;
              } => stored.event.type === "message.updated",
            ),
            Stream.filter(
              (stored) =>
                stored.event.payload.role === "assistant" && !stored.event.payload.streaming,
            ),
            Stream.runForEach((stored) =>
              Ref.update(verifierLastText, (map) =>
                new Map(map).set(verifierThreadId, stored.event.payload.text),
              ),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("pipeline run verifier seed failed", { verifierThreadId, cause }),
            ),
          ),
      );
    }
  }).pipe(Effect.forkScoped);
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) => handleEvent(event)).pipe(
      Effect.catchCause((cause) => Effect.logWarning("pipeline watcher stream failed", { cause })),
    ),
  );

  // Reconcile when a live run's worker pipeline state changes.
  const previousStates = yield* Ref.make(yield* SubscriptionRef.get(statesRef));
  yield* forkParked(
    Stream.runForEach(SubscriptionRef.changes(statesRef), (states) =>
      Effect.gen(function* () {
        const previous = yield* Ref.get(previousStates);
        yield* Ref.set(previousStates, states);
        const changed = new Set<ThreadId>();
        for (const [threadId, state] of states) {
          if (previous.get(threadId) !== state) changed.add(threadId);
        }
        for (const threadId of previous.keys()) {
          if (!states.has(threadId)) changed.add(threadId);
        }
        if (changed.size === 0) return;
        for (const run of yield* liveRuns) {
          if (run.workerThreadId !== null && changed.has(run.workerThreadId)) {
            yield* requestReconcile(run.runId);
          }
        }
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("pipeline run state watcher failed", { cause }),
      ),
    ),
  );
  // A minute pass catches anything the events missed; server start resumes every live run.
  // Sleeping from now each round (rather than Schedule.spaced) means a clock jump
  // forward cannot make the schedule catch up on every missed minute at once.
  const minutePass: Effect.Effect<void, never> = Effect.gen(function* () {
    yield* Effect.sleep("1 minute");
    yield* purgeExpiredRunsNow().pipe(
      Effect.catchCause((cause) => Effect.logWarning("pipeline run purge failed", { cause })),
    );
    yield* reconcileAllLive;
    return yield* minutePass;
  });
  yield* forkParked(
    minutePass.pipe(
      Effect.catchCause((cause) => Effect.logWarning("pipeline run minute pass failed", { cause })),
    ),
  );
  yield* forkParked(reconcileAllLive);

  const snapshotOf = (
    {
      pipelines,
      issues,
      stageSuffix,
      autoStageSuffix,
    }: PipelineDefinitions.PipelineDefinitionsState,
    states: ThreadStates,
    runs: RunStates,
  ): PipelinesSnapshot => ({
    configPath: definitions.configPath,
    pipelines,
    issues,
    threads: [...states.values()],
    runs: [...runs.values()],
    stageSuffix,
    autoStageSuffix,
  });

  // Stage reports land in .pipeline-reports/ inside whatever repo the thread
  // works in; make sure git ignores them machine-wide without any .gitignore edit.
  const reportsExclude = yield* PipelineReportsExclude.PipelineReportsExclude;
  yield* Effect.forkDetach(reportsExclude.ensure);

  const subscribe = Stream.zipLatest(
    Stream.zipLatest(definitions.changes, SubscriptionRef.changes(statesRef)),
    SubscriptionRef.changes(runsRef),
  ).pipe(Stream.map(([[state, states], runs]) => snapshotOf(state, states, runs)));
  const current = Effect.map(
    Effect.zip(
      Effect.zip(definitions.current, SubscriptionRef.get(statesRef)),
      SubscriptionRef.get(runsRef),
    ),
    ([[state, states], runs]) => snapshotOf(state, states, runs),
  );

  const setAutomation: PipelineService["Service"]["setAutomation"] = Effect.fn(
    "PipelineService.setAutomation",
  )(function* (input) {
    const previous = (yield* SubscriptionRef.get(statesRef)).get(input.threadId);
    if (previous === undefined) {
      return yield* failure("This thread is not in a pipeline.");
    }
    const { updatedAt: _updatedAt, enteredStages: _enteredStages, ...rest } = previous;
    return yield* save({ ...rest, automation: input.automation });
  }, lock.withPermits(1));

  const stopRun = Effect.fn("PipelineService.stopRun")(function* (
    input: PipelineRunTargetInput & { readonly reason?: string | undefined },
  ) {
    const run = yield* ownedRun(input);
    if (terminalRunStatuses.has(run.status)) {
      return yield* failure("This run already ended.");
    }
    const reason = input.reason ?? "Stopped by the owner.";
    // Interrupt whichever thread is mid-turn; a failed interrupt must not block the stop.
    for (const threadId of [run.workerThreadId, run.verifierThreadId]) {
      if (threadId === null) continue;
      const shell = yield* getShell(threadId).pipe(Effect.orElseSucceed(() => null));
      if (shell === null || shell.deletedAt !== null || shell.activeRunId === null) continue;
      yield* threadManagement
        .interruptThread({
          projectId: run.projectId,
          commandId: CommandId.make(`pipeline-run:${run.runId}:stop:${threadId}`),
          threadId,
          reason,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("could not interrupt a run thread", {
              runId: run.runId,
              threadId,
              cause,
            }),
          ),
        );
    }
    return yield* endRun(run, "stopped", reason);
  });

  const resumeRun = Effect.fn("PipelineService.resumeRun")(function* (
    input: PipelineRunTargetInput,
  ) {
    const run = yield* ownedRun(input);
    if (run.waiting?.kind !== "rejections") {
      return yield* failure("This run is not paused after rejections.");
    }
    // The pause path already advanced the cycle. Direct mode restores its restart marker;
    // owner mode clears the wait so the normal fresh-worker launch runs.
    const resumed = yield* saveRun({
      ...run,
      status: isDirectPipeline(yield* definitions.current, run.pipelineId)
        ? "verifying"
        : "running",
      waiting: null,
      consecutiveRejections: 0,
      detail: null,
    });
    yield* requestReconcile(resumed.runId);
    return resumed;
  });

  const approveRunStage = Effect.fn("PipelineService.approveRunStage")(function* (
    input: PipelineRunTargetInput,
  ) {
    const run = yield* ownedRun(input);
    if (run.waiting?.kind !== "approval" || run.workerThreadId === null) {
      return yield* failure("This run is not waiting at an approval gate.");
    }
    const workerThreadId = run.workerThreadId;
    const workerState = (yield* SubscriptionRef.get(statesRef)).get(workerThreadId);
    if (workerState === undefined || workerState.status !== "waiting_approval") {
      return yield* failure("The worker is no longer waiting at the gate.");
    }
    const { pipelines } = yield* definitions.current;
    const pipeline = pipelines.find((entry) => entry.id === run.pipelineId);
    const index = pipeline?.stages.findIndex((entry) => entry.id === workerState.stageId) ?? -1;
    if (pipeline === undefined || index < 0) {
      return yield* failure("The worker's pipeline is gone.");
    }
    const next = pipeline.stages[index + 1];
    if (next === undefined) {
      // The gate is on the last stage: approving finishes the worker's pipeline.
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* save({
        threadId: workerThreadId,
        pipelineId: workerState.pipelineId,
        stageId: workerState.stageId,
        input: workerState.input,
        status: "done",
        detail: null,
        history: [
          ...workerState.history,
          { stageId: workerState.stageId, outcome: "done", at: now },
        ],
        continuations: workerState.continuations,
      });
    } else {
      yield* startStage({
        pipelineId: run.pipelineId,
        stageId: next.id,
        commandId: CommandId.make(`pipeline-run:${run.runId}:approve:${run.cycle}`),
        threadId: workerThreadId,
        expected: { pipelineId: workerState.pipelineId, stageId: workerState.stageId },
        input: run.input,
        automation: "auto",
        creationSource: "server",
      });
    }
    const approved = yield* saveRun({ ...run, status: "running", waiting: null, detail: null });
    yield* requestReconcile(approved.runId);
    return approved;
  });

  const endRunCycle = Effect.fn("PipelineService.endRunCycle")(function* (
    input: PipelineRunReasonInput,
  ) {
    const run = yield* ownedRun(input);
    if (
      run.waiting === null ||
      (run.waiting.kind !== "worker" && run.waiting.kind !== "approval")
    ) {
      return yield* failure("This run is not waiting on a worker or a gate.");
    }
    if (input.reason.trim() === "") {
      return yield* failure("A reason is required to end the cycle.");
    }
    const recorded = yield* recordCycle(run, "rejected", input.reason);
    yield* requestReconcile(input.runId);
    return recorded;
  });

  const escalateRun = Effect.fn("PipelineService.escalateRun")(function* (
    input: PipelineRunReasonInput,
  ) {
    const run = yield* ownedRun(input);
    if (run.waiting === null) {
      return yield* failure("This run is not waiting.");
    }
    if (input.reason.trim() === "") {
      return yield* failure("A reason is required to escalate.");
    }
    const waiting =
      run.waiting.kind === "rejections"
        ? { ...run.waiting, detail: input.reason }
        : {
            kind: "escalation" as const,
            detail: input.reason,
            ownerNotified: run.waiting.ownerNotified,
          };
    return yield* saveRun({ ...run, waiting });
  });

  return PipelineService.of({
    subscribe,
    current,
    startStage,
    recordStage,
    leave,
    setAutomation,
    startRun,
    stopRun,
    resumeRun,
    approveRunStage,
    endRunCycle,
    escalateRun,
  });
});

/** Production seams: the wide orchestrator and thread services, narrowed to what pipelines read. */
const liveSeams = Layer.mergeAll(
  Layer.effect(
    PipelineModelCatalog,
    Effect.gen(function* () {
      const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      return PipelineModelCatalog.of({
        slugsForInstance: Effect.fn("PipelineModelCatalog.slugsForInstance")(function* (
          instanceId: ProviderInstanceId,
        ) {
          const instance = yield* registry.getInstance(instanceId);
          if (instance === undefined) return [];
          const snapshot = yield* instance.snapshot.getSnapshot;
          const settings = yield* serverSettings.getSettings.pipe(
            Effect.catch((cause) =>
              Effect.logWarning("could not read server settings for the model list", {
                instanceId,
                cause,
              }).pipe(Effect.as(undefined)),
            ),
          );
          if (settings === undefined) return [];
          return pipelineStageModelSlugs(settings, {
            instanceId,
            driverKind: instance.driverKind,
            models: snapshot.models,
          });
        }),
      });
    }),
  ),
  Layer.effect(
    PipelineThreadAccess,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return PipelineThreadAccess.of({
        getThreadShell: threads.getThreadShell,
        hasQueuedHumanTurn: threads.hasQueuedHumanTurn,
        sendToThread: Effect.fn("PipelineThreadAccess.sendToThread")(function (input) {
          return Effect.asVoid(threads.sendToThread(input));
        }),
        closeThread: Effect.fn("PipelineThreadAccess.closeThread")(function (input) {
          return Effect.asVoid(
            threads.closeThread({
              action: "settle",
              threadId: input.threadId,
              commandId: input.commandId,
              byOwnAgent: false,
            }),
          );
        }),
        interruptThread: threads.interruptThread,
      });
    }),
  ),
  Layer.effect(
    PipelineEventSource,
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      return PipelineEventSource.of({
        streamDomainEvents: orchestrator.streamDomainEvents,
        streamStoredEventsFrom: orchestrator.streamStoredEventsFrom,
      });
    }),
  ),
  Layer.effect(
    PipelineRunLaunch,
    Effect.gen(function* () {
      const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return PipelineRunLaunch.of({
        launchThread: Effect.fn("PipelineRunLaunch.launchThread")(function* (input) {
          const parentThreadId = input.parentThreadId;
          if (parentThreadId !== undefined) {
            if (input.initialText === undefined) {
              return yield* failure("A verifier sub-agent needs its verification prompt.");
            }
            return yield* launchDetachedVerifier(threads, {
              commandId: input.commandId,
              parentThreadId,
              title: input.title,
              prompt: input.initialText,
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
            });
          }
          const result = yield* threadLaunch
            .launch({
              commandId: input.commandId,
              projectId: input.projectId,
              title: input.title,
              titleRenamed: true,
              group: input.group,
              workspaceStrategy: input.workspaceStrategy,
              ...(input.initialText === undefined
                ? {}
                : { initialMessage: { text: input.initialText, attachments: [] } }),
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
              createdBy: "user",
              creationSource: "server",
            })
            .pipe(
              Effect.mapError((cause) =>
                failure(`Could not launch the run thread: ${cause.message}`, cause),
              ),
            );
          return {
            threadId: result.threadId,
            worktreePath: result.projection.thread.worktreePath,
          };
        }),
      });
    }),
  ),
  Layer.effect(
    PipelineRunFiles,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const projects = yield* ProjectService.ProjectService;
      return PipelineRunFiles.of({
        projectRoot: Effect.fn("PipelineRunFiles.projectRoot")(function* (projectId) {
          const project = yield* projects
            .getById(projectId)
            .pipe(Effect.mapError((cause) => failure("Could not read the project.", cause)));
          return Option.isNone(project) ? null : project.value.workspaceRoot;
        }),
        pathExists: Effect.fn("PipelineRunFiles.pathExists")((absolutePath: string) =>
          fs
            .exists(absolutePath)
            .pipe(Effect.mapError((cause) => failure("Could not check a path.", cause))),
        ),
        readTextFile: Effect.fn("PipelineRunFiles.readTextFile")((absolutePath: string) =>
          fs.readFileString(absolutePath).pipe(
            Effect.catchTags({
              PlatformError: (error) =>
                error.reason._tag === "NotFound"
                  ? Effect.succeed(null)
                  : Effect.fail(failure("Could not read a run file.", error)),
            }),
          ),
        ),
        writeTextFile: Effect.fn("PipelineRunFiles.writeTextFile")(
          (absolutePath: string, contents: string) =>
            fs.makeDirectory(path.dirname(absolutePath), { recursive: true }).pipe(
              Effect.andThen(writeFileStringAtomically({ filePath: absolutePath, contents })),
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
              Effect.mapError((cause) => failure("Could not write a run file.", cause)),
            ),
        ),
        appendTextFile: Effect.fn("PipelineRunFiles.appendTextFile")(
          (absolutePath: string, contents: string) =>
            fs.makeDirectory(path.dirname(absolutePath), { recursive: true }).pipe(
              Effect.andThen(fs.writeFileString(absolutePath, contents, { flag: "a" })),
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
              Effect.mapError((cause) => failure("Could not append a run file.", cause)),
            ),
        ),
      });
    }),
  ),
  Layer.effect(
    PipelineChildLaunch,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return PipelineChildLaunch.of({
        spawnSubAgent: Effect.fn("PipelineChildLaunch.spawnSubAgent")((input) =>
          launchStageSubAgent(threads, input),
        ),
      });
    }),
  ),
);

/** Builds on the narrow seams directly, so tests can provide in-memory ones. */
export const layerWithSeams = Layer.effect(PipelineService, make);

export const layer = layerWithSeams.pipe(Layer.provide(liveSeams));
