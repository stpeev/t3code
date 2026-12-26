import {
  CommandId,
  MessageId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  PipelineError,
  type PipelineAutomation,
  type PipelineDefinition,
  type PipelineId,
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
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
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
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PipelineDefinitions from "./PipelineDefinitions.fork.ts";
import * as PipelineReportsExclude from "./pipelineReportsExclude.fork.ts";

export const PIPELINE_THREADS_FILE_NAME = "pipeline-threads.json";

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
  }
>()("t3/pipelines/PipelineService.fork/PipelineService") {}

/** The thread fields a pipeline decision reads, picked from the full shell the orchestrator owns. */
export type PipelineThreadShell = Pick<
  OrchestrationV2ThreadShell,
  "title" | "projectId" | "activeRunId" | "pendingRuntimeRequest" | "deletedAt" | "modelSelection"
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
 * Spawns a child thread for a sub-agent stage. Wraps ThreadLaunchService.
 * Delegate-task infrastructure is not reused: delegated_task.request requires
 * parentRunId + parentNodeId from an active parent run, which an idle pipeline
 * parent doesn't have.
 */
export class PipelineChildLaunch extends Context.Service<
  PipelineChildLaunch,
  {
    readonly spawnSubAgent: (input: {
      readonly parentThreadId: ThreadId;
      readonly projectId: ProjectId;
      readonly title: string;
      readonly prompt: string;
      readonly modelSelection: ModelSelection;
    }) => Effect.Effect<{ readonly childThreadId: ThreadId }, PipelineError>;
  }
>()("t3/pipelines/PipelineService.fork/PipelineChildLaunch") {}

const ThreadsFileJson = fromJsonStringPretty(
  Schema.Struct({ threads: Schema.Array(ThreadPipelineState) }),
);
const decodeThreadsFile = Schema.decodeEffect(ThreadsFileJson);
const encodeThreadsFile = Schema.encodeEffect(ThreadsFileJson);

type ThreadStates = ReadonlyMap<ThreadId, ThreadPipelineState>;

const failure = (message: string, cause?: unknown) =>
  new PipelineError({ message, ...(cause === undefined ? {} : { cause }) });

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
    const renderedPrompt = renderPipelineStagePrompt(
      input.stage.prompt,
      input.input,
      input.stage.id,
      effectiveAutomation === "auto",
      { stageSuffix, autoStageSuffix },
    );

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
          projectId: input.projectId,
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
        text: renderPipelineStagePrompt(
          input.stage.prompt,
          input.input,
          input.stage.id,
          effectiveAutomation === "auto",
          { stageSuffix, autoStageSuffix },
        ),
        attachments: [],
        ...(modelSelection === undefined ? {} : { modelSelection }),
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

  const startStage: PipelineService["Service"]["startStage"] = Effect.fn(
    "PipelineService.startStage",
  )(function* (input) {
    const { pipelines } = yield* definitions.current;
    const stage = yield* findStage(pipelines, input.pipelineId, input.stageId);
    const current = (yield* SubscriptionRef.get(statesRef)).get(input.threadId);
    const seenCurrent =
      input.expected === null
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
    });
  }, lock.withPermits(1));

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
      return;
    }
    // Child threads have no resume path (continuation is unsupported), so
    // interrupted/cancelled are terminal for them even though parent threads
    // treat them as pausable.
    const CHILD_TURN_END_STATUSES = new Set([...TURN_END_RUN_STATUSES, "interrupted", "cancelled"]);
    if (event.type === "run.updated") {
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
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) => handleEvent(event)).pipe(
      Effect.catchCause((cause) => Effect.logWarning("pipeline watcher stream failed", { cause })),
    ),
  );

  const snapshotOf = (
    {
      pipelines,
      issues,
      stageSuffix,
      autoStageSuffix,
    }: PipelineDefinitions.PipelineDefinitionsState,
    states: ThreadStates,
  ): PipelinesSnapshot => ({
    configPath: definitions.configPath,
    pipelines,
    issues,
    threads: [...states.values()],
    stageSuffix,
    autoStageSuffix,
  });

  // Stage reports land in .pipeline-reports/ inside whatever repo the thread
  // works in; make sure git ignores them machine-wide without any .gitignore edit.
  const reportsExclude = yield* PipelineReportsExclude.PipelineReportsExclude;
  yield* Effect.forkDetach(reportsExclude.ensure);

  const subscribe = Stream.zipLatest(definitions.changes, SubscriptionRef.changes(statesRef)).pipe(
    Stream.map(([state, states]) => snapshotOf(state, states)),
  );
  const current = Effect.zipWith(definitions.current, SubscriptionRef.get(statesRef), snapshotOf);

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

  return PipelineService.of({ subscribe, current, startStage, recordStage, leave, setAutomation });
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
    PipelineChildLaunch,
    Effect.gen(function* () {
      const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
      return PipelineChildLaunch.of({
        spawnSubAgent: Effect.fn("PipelineChildLaunch.spawnSubAgent")(function* (input) {
          const commandId = CommandId.make(`pipeline-subagent:${SecureRandom.uuidV4Unsafe()}`);
          const result = yield* threadLaunch
            .launch({
              commandId,
              projectId: input.projectId,
              title: input.title,
              modelSelection: input.modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              workspaceStrategy: { type: "root" },
              initialMessage: { text: input.prompt, attachments: [] },
              createdBy: "user",
              creationSource: "server",
            })
            .pipe(
              Effect.mapError((cause) =>
                failure(`Could not launch child thread: ${cause.message}`, cause),
              ),
            );
          return { childThreadId: result.threadId };
        }),
      });
    }),
  ),
);

/** Builds on the narrow seams directly, so tests can provide in-memory ones. */
export const layerWithSeams = Layer.effect(PipelineService, make);

export const layer = layerWithSeams.pipe(Layer.provide(liveSeams));
