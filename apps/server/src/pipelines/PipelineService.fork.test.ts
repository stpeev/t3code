import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2PendingRuntimeRequestSummary,
  OrchestrationV2ProviderFailureClass,
  OrchestrationV2ShellThreadStatus,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  PIPELINES_FILE_NAME,
  PipelineId,
  PipelineStageId,
  type PipelinesStartStageInput,
  renderPipelineStagePrompt,
} from "@t3tools/contracts/pipeline";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { pipelinesStarterFiles } from "@t3tools/shared/pipelinesNode";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Path from "effect/Path";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { stringify as toYaml } from "yaml";

import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PipelineDefinitions from "./PipelineDefinitions.fork.ts";
import * as PipelineService from "./PipelineService.fork.ts";
import * as PipelineReportsExclude from "./pipelineReportsExclude.fork.ts";

const threadId = ThreadId.make("thread-1");
const ticket = PipelineId.make("ticket");
const plan = PipelineStageId.make("plan");
const develop = PipelineStageId.make("develop");
const review = PipelineStageId.make("review");
const goal = PipelineId.make("goal");
const work = PipelineStageId.make("work");
const epic = PipelineId.make("epic");
const breakdown = PipelineStageId.make("breakdown");
const dispatch = PipelineStageId.make("dispatch");
const autoFlow = PipelineId.make("auto-flow");
const modelFlow = PipelineId.make("model-flow");
const modelAuto = PipelineId.make("model-auto");
const modelVerify = PipelineId.make("model-verify");
const stepA = PipelineStageId.make("step-a");
const stepB = PipelineStageId.make("step-b");
const subAgentFlow = PipelineId.make("sub-agent-flow");
const subWork = PipelineStageId.make("sub-work");
const subNext = PipelineStageId.make("sub-next");
const starterFiles = pipelinesStarterFiles();
const suffixes = {
  stageSuffix: starterFiles.find((file) => file.path === "pipelines/stage.md")!.text,
  autoStageSuffix: starterFiles.find((file) => file.path === "pipelines/auto.md")!.text,
};
const definitions: PipelineDefinitions.PipelineDefinitionsState = {
  ...suffixes,
  loopSuffix: null,
  loopVerifyPrompt: null,
  runModes: {},
  pipelines: [
    {
      id: ticket,
      name: "Ticket",
      stages: [
        { id: plan, name: "Plan", prompt: "Plan {input}." },
        { id: develop, name: "Develop", prompt: "Build {input}." },
        { id: review, name: "Review", prompt: "Review {input}." },
      ],
    },
    {
      id: goal,
      name: "Goal",
      automation: "auto",
      maxContinuations: 2,
      stages: [{ id: work, name: "Work", prompt: "Work on {input}." }],
    },
    {
      id: epic,
      name: "Epic",
      automation: "auto",
      stages: [
        {
          id: breakdown,
          name: "Breakdown",
          prompt: "Split {input}.",
          verifyPrompt: "Each story is one PR.",
          approval: true,
        },
        { id: dispatch, name: "Dispatch", prompt: "Start {input}." },
      ],
    },
    {
      id: autoFlow,
      name: "Auto flow",
      automation: "auto",
      stages: [
        { id: stepA, name: "Step A", prompt: "Do A {input}." },
        { id: stepB, name: "Step B", prompt: "Do B {input}." },
      ],
    },
    {
      id: subAgentFlow,
      name: "Sub-agent flow",
      automation: "auto",
      stages: [
        { id: subWork, name: "Sub work", prompt: "Work {input}.", execution: "sub-agent" },
        { id: subNext, name: "Sub next", prompt: "Next {input}." },
      ],
    },
    {
      id: modelFlow,
      name: "Model flow",
      stages: [
        { id: plan, name: "Plan", prompt: "Plan {input}.", model: "claude-haiku" },
        { id: develop, name: "Develop", prompt: "Build {input}.", model: "claude-sonnet-4-6" },
      ],
    },
    {
      id: modelAuto,
      name: "Model auto",
      automation: "auto",
      stages: [
        { id: stepA, name: "Step A", prompt: "Do A {input}.", model: "claude-haiku" },
        { id: stepB, name: "Step B", prompt: "Do B {input}.", model: "claude-sonnet-4-6" },
      ],
    },
    {
      id: modelVerify,
      name: "Model verify",
      automation: "auto",
      maxContinuations: 1,
      stages: [
        {
          id: work,
          name: "Work",
          prompt: "Work {input}.",
          model: "claude-haiku",
          verifyPrompt: "Is it done?",
        },
      ],
    },
  ],
  issues: [],
};

interface FakeThread {
  title: string;
  activeRunId: RunId | null;
  pendingRuntimeRequest: OrchestrationV2PendingRuntimeRequestSummary | null;
  deletedAt: DateTime.Utc | null;
  modelSelection: ModelSelection;
  /** A turn sent by someone other than the server, waiting behind the running one. */
  queuedHumanTurn: boolean;
  worktreePath: string | null;
  status: OrchestrationV2ShellThreadStatus;
  lastErrorClass: OrchestrationV2ProviderFailureClass | null;
  usageLimitResetAt: string | null;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
  settledAt: DateTime.Utc | null;
}

const threadInstanceId = ProviderInstanceId.make("claude");

const makeThread = (): FakeThread => ({
  title: "Fix the login bug",
  activeRunId: null,
  pendingRuntimeRequest: null,
  deletedAt: null,
  modelSelection: { instanceId: threadInstanceId, model: "claude-sonnet-4-6" },
  queuedHumanTurn: false,
  worktreePath: null,
  status: "idle",
  lastErrorClass: null,
  usageLimitResetAt: null,
  runtimeMode: "full-access",
  interactionMode: "default",
  settledAt: null,
});

const layerConfig = () =>
  Layer.mergeAll(
    NodeCrypto.layer,
    Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-pipeline-threads-test-" })),
  );

/** Builds the service fresh, so two calls against one state dir are a server restart. */
const defaultCatalogSlugs = ["claude-sonnet-4-6", "claude-haiku-4-5"];

const withService = <A, E, R>(
  thread: FakeThread | null,
  body: (
    service: PipelineService.PipelineService["Service"],
    sent: ReadonlyArray<ThreadManagementService.ThreadManagementSendInput>,
    publish: (event: OrchestrationV2DomainEvent) => Effect.Effect<boolean>,
    takeSent: Effect.Effect<ThreadManagementService.ThreadManagementSendInput>,
    spawned: ReadonlyArray<{
      parentThreadId: ThreadId;
      prompt: string;
    }>,
  ) => Effect.Effect<A, E, R>,
  slugs: ReadonlyArray<string> = defaultCatalogSlugs,
) =>
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.writeFileString(
      path.join(stateDir, PIPELINES_FILE_NAME),
      toYaml({ ...suffixes, pipelines: definitions.pipelines }),
    );
    const sent: Array<ThreadManagementService.ThreadManagementSendInput> = [];
    const spawned: Array<{
      parentThreadId: ThreadId;
      prompt: string;
    }> = [];
    const sentQueue = yield* Queue.unbounded<ThreadManagementService.ThreadManagementSendInput>();
    const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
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
          streamStoredEventsFrom: () => Stream.empty,
        }),
      ),
      Layer.succeed(
        PipelineService.PipelineModelCatalog,
        PipelineService.PipelineModelCatalog.of({
          slugsForInstance: () => Effect.succeed(slugs),
        }),
      ),
      Layer.succeed(
        PipelineService.PipelineThreadAccess,
        PipelineService.PipelineThreadAccess.of({
          getThreadShell: () =>
            Effect.sync(() =>
              thread === null
                ? null
                : {
                    title: thread.title,
                    projectId: ProjectId.make("p"),
                    activeRunId: thread.activeRunId,
                    pendingRuntimeRequest: thread.pendingRuntimeRequest,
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
                  },
            ),
          hasQueuedHumanTurn: () => Effect.sync(() => thread?.queuedHumanTurn === true),
          sendToThread: (input) =>
            Effect.sync(() => {
              sent.push(input);
            }).pipe(Effect.andThen(Queue.offer(sentQueue, input)), Effect.asVoid),
          closeThread: () => Effect.void,
          interruptThread: () => Effect.succeed({ type: "no_active_run" }) as Effect.Effect<never>,
        }),
      ),
      Layer.succeed(
        PipelineService.PipelineRunLaunch,
        PipelineService.PipelineRunLaunch.of({
          launchThread: () => Effect.die("launchThread is not exercised by these tests"),
        }),
      ),
      Layer.succeed(
        PipelineService.PipelineRunFiles,
        (() => {
          // Real in-memory files; no test in this file starts a run.
          const runFiles = new Map<string, string>();
          return PipelineService.PipelineRunFiles.of({
            projectRoot: () => Effect.succeed("/fake/project"),
            pathExists: (absolutePath) => Effect.sync(() => runFiles.has(absolutePath)),
            readTextFile: (absolutePath) => Effect.sync(() => runFiles.get(absolutePath) ?? null),
            writeTextFile: (absolutePath, contents) =>
              Effect.sync(() => {
                runFiles.set(absolutePath, contents);
              }).pipe(Effect.asVoid),
            appendTextFile: (absolutePath, contents) =>
              Effect.sync(() => {
                runFiles.set(absolutePath, (runFiles.get(absolutePath) ?? "") + contents);
              }).pipe(Effect.asVoid),
          });
        })(),
      ),
      Layer.succeed(
        PipelineService.PipelineChildLaunch,
        PipelineService.PipelineChildLaunch.of({
          spawnSubAgent: (input) =>
            Effect.sync(() => {
              spawned.push({
                parentThreadId: input.parentThreadId,
                prompt: input.prompt,
              });
              return { childThreadId: ThreadId.make(`child-${input.parentThreadId}`) };
            }),
        }),
      ),
    );
    return yield* PipelineService.PipelineService.pipe(
      Effect.flatMap((service) =>
        body(
          service,
          sent,
          (event) => PubSub.publish(events, event),
          Queue.take(sentQueue),
          spawned,
        ),
      ),
      Effect.provide(PipelineService.layerWithSeams.pipe(Layer.provide(layerFakes))),
    );
  });

const startInput = (
  stageId: PipelineStageId,
  expected: PipelinesStartStageInput["expected"],
  extra: Partial<PipelinesStartStageInput> = {},
): PipelinesStartStageInput => ({
  pipelineId: ticket,
  stageId,
  commandId: CommandId.make(`command:${stageId}`),
  threadId,
  expected,
  creationSource: "web",
  ...extra,
});

const at = (stageId: PipelineStageId) => ({ pipelineId: ticket, stageId });

const savedStages = (service: PipelineService.PipelineService["Service"]) =>
  Stream.runHead(service.subscribe).pipe(
    Effect.map((snapshot) =>
      Option.getOrThrow(snapshot).threads.map(({ updatedAt: _updatedAt, ...state }) => state),
    ),
  );

it.layer(NodeServices.layer)("PipelineService", (it) => {
  it.effect("sends each stage's prompt into the thread and remembers the stage it reached", () => {
    const thread = makeThread();
    const composerModel = { instanceId: ProviderInstanceId.make("devReplay"), model: "showcase" };
    return withService(thread, (service, sent) =>
      Effect.gen(function* () {
        yield* service.startStage(startInput(plan, null));
        thread.title = "A title the agent wrote later";
        yield* service.startStage(startInput(develop, at(plan), { modelSelection: composerModel }));
        yield* service.startStage(startInput(plan, at(develop), { input: "Ship the signup flow" }));

        assert.deepEqual(
          sent.map(({ text, mode, createdBy, modelSelection }) => ({
            text,
            mode,
            createdBy,
            modelSelection,
          })),
          [
            {
              text: renderPipelineStagePrompt(
                "Plan {input}.",
                "Fix the login bug",
                plan,
                false,
                suffixes,
              ),
              mode: "queue",
              createdBy: "user",
              modelSelection: undefined,
            },
            {
              text: renderPipelineStagePrompt(
                "Build {input}.",
                "Fix the login bug",
                develop,
                false,
                suffixes,
              ),
              mode: "queue",
              createdBy: "user",
              modelSelection: composerModel,
            },
            {
              text: renderPipelineStagePrompt(
                "Plan {input}.",
                "Ship the signup flow",
                plan,
                false,
                suffixes,
              ),
              mode: "queue",
              createdBy: "user",
              modelSelection: undefined,
            },
          ],
        );
        assert.deepEqual(yield* savedStages(service), [
          {
            threadId,
            pipelineId: ticket,
            stageId: plan,
            input: "Ship the signup flow",
            enteredStages: [plan, develop],
            status: "running",
            detail: null,
            history: [],
            continuations: 0,
            childThreadId: null,
          },
        ]);
      }),
    ).pipe(Effect.provide(layerConfig()));
  });

  it.effect("starts a stage once when two clients advance from the same view", () =>
    withService(makeThread(), (service, sent) =>
      Effect.gen(function* () {
        yield* service.startStage(startInput(plan, null));

        const results = yield* Effect.forEach(
          ["command:a", "command:b"],
          (commandId) =>
            Effect.result(
              service.startStage(
                startInput(develop, at(plan), { commandId: CommandId.make(commandId) }),
              ),
            ),
          { concurrency: "unbounded" },
        );

        assert.lengthOf(results.filter(Result.isSuccess), 1);
        assert.deepEqual(
          results.filter(Result.isFailure).map((result) => result.failure.message),
          ["This thread's pipeline stage changed since you looked."],
        );
        assert.lengthOf(sent, 2);
      }),
    ).pipe(Effect.provide(layerConfig())),
  );

  it.effect(
    "refuses to start a stage while a turn runs, a question waits, or the thread is gone",
    () =>
      Effect.gen(function* () {
        const busy = "Wait for the current turn to end before starting a stage.";
        const gone = "This thread no longer exists.";
        const cases: ReadonlyArray<readonly [FakeThread | null, string]> = [
          [{ ...makeThread(), activeRunId: RunId.make("run-1") }, busy],
          [
            {
              ...makeThread(),
              pendingRuntimeRequest: {
                id: RuntimeRequestId.make("request-1"),
                kind: "user_input",
                createdAt: DateTime.makeUnsafe("2026-10-29T00:00:00.000Z"),
              },
            },
            busy,
          ],
          [{ ...makeThread(), deletedAt: DateTime.makeUnsafe("2026-10-29T00:00:00.000Z") }, gone],
          [null, gone],
        ];
        for (const [thread, message] of cases) {
          yield* withService(thread, (service, sent) =>
            Effect.gen(function* () {
              const error = yield* Effect.flip(service.startStage(startInput(plan, null)));

              assert.equal(error.message, message);
              assert.lengthOf(sent, 0);
              assert.deepEqual(yield* savedStages(service), []);
            }),
          );
        }
      }).pipe(Effect.provide(layerConfig())),
  );

  it.effect("refuses pipelines and stages that pipelines.yaml doesn't define", () =>
    withService(makeThread(), (service, sent) =>
      Effect.gen(function* () {
        const unknownPipeline = yield* Effect.flip(
          service.startStage(startInput(plan, null, { pipelineId: PipelineId.make("bugfix") })),
        );
        const unknownStage = yield* Effect.flip(
          service.recordStage({
            pipelineId: ticket,
            stageId: PipelineStageId.make("deploy"),
            threadId,
            input: "Fix the login bug",
          }),
        );

        assert.equal(unknownPipeline.message, 'There is no pipeline "bugfix" in pipelines.yaml.');
        assert.equal(unknownStage.message, 'Pipeline "Ticket" has no stage "deploy".');
        assert.lengthOf(sent, 0);
        assert.deepEqual(yield* savedStages(service), []);
      }),
    ).pipe(Effect.provide(layerConfig())),
  );

  it.effect("keeps each thread's stage across a restart, until the thread leaves", () =>
    Effect.gen(function* () {
      const otherThreadId = ThreadId.make("thread-2");
      const other = {
        threadId: otherThreadId,
        pipelineId: ticket,
        stageId: develop,
        input: "Ship",
      };
      yield* withService(makeThread(), (service) =>
        Effect.all([service.startStage(startInput(plan, null)), service.recordStage({ ...other })]),
      );

      const afterRestart = yield* withService(makeThread(), (service) =>
        savedStages(service).pipe(Effect.tap(service.leave({ threadId }))),
      );
      const afterLeaving = yield* withService(makeThread(), savedStages);

      assert.deepEqual(afterRestart, [
        {
          threadId,
          pipelineId: ticket,
          stageId: plan,
          input: "Fix the login bug",
          enteredStages: [plan],
          status: "running",
          detail: null,
          history: [],
          continuations: 0,
          childThreadId: null,
        },
        {
          ...other,
          enteredStages: [develop],
          status: "running",
          detail: null,
          history: [],
          continuations: 0,
          childThreadId: null,
        },
      ]);
      assert.deepEqual(afterLeaving, [
        {
          ...other,
          enteredStages: [develop],
          status: "running",
          detail: null,
          history: [],
          continuations: 0,
          childThreadId: null,
        },
      ]);
    }).pipe(Effect.provide(layerConfig())),
  );

  it.effect("records a stage jumped to as entered while the skipped one stays unentered", () =>
    withService(makeThread(), (service) =>
      Effect.gen(function* () {
        yield* service.startStage(startInput(plan, null));
        yield* service.startStage(startInput(review, at(plan)));

        assert.deepEqual(yield* savedStages(service), [
          {
            threadId,
            pipelineId: ticket,
            stageId: review,
            input: "Fix the login bug",
            enteredStages: [plan, review],
            status: "running",
            detail: null,
            history: [],
            continuations: 0,
            childThreadId: null,
          },
        ]);
      }),
    ).pipe(Effect.provide(layerConfig())),
  );

  it.effect("sets aside a state file it can't read instead of failing or overwriting it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const unreadable = `{ "threads": "not a list" }`;
      yield* fs.writeFileString(
        path.join(stateDir, PipelineService.PIPELINE_THREADS_FILE_NAME),
        unreadable,
      );

      const stages = yield* withService(makeThread(), (service) =>
        service.startStage(startInput(plan, null)).pipe(Effect.andThen(savedStages(service))),
      );
      const asideNames = (yield* fs.readDirectory(stateDir)).filter((name) =>
        name.startsWith(`${PipelineService.PIPELINE_THREADS_FILE_NAME}.corrupt-`),
      );

      assert.deepEqual(
        stages.map((state) => state.stageId),
        [plan],
      );
      assert.lengthOf(asideNames, 1);
      assert.equal(yield* fs.readFileString(path.join(stateDir, asideNames[0] ?? "")), unreadable);
    }).pipe(Effect.provide(layerConfig())),
  );

  it.effect(
    "an auto pipeline re-prompts a quiet stage up to maxContinuations, then waits for a person",
    () =>
      withService(makeThread(), (service, sent, publish, takeSent) =>
        Effect.gen(function* () {
          yield* service.startStage({
            pipelineId: goal,
            stageId: work,
            commandId: CommandId.make("command:work"),
            threadId,
            expected: null,
            creationSource: "web",
          });
          const turn = (text: string | null) =>
            Effect.gen(function* () {
              if (text !== null) {
                yield* publish({
                  type: "message.updated",
                  threadId,
                  payload: { threadId, role: "assistant", streaming: false, text },
                } as never);
              }
              yield* publish({
                type: "run.updated",
                threadId,
                payload: { status: "completed" },
              } as never);
            });
          const quietTurn = turn("still working on it");
          const waitForStatus = (status: string) =>
            service.subscribe.pipe(
              Stream.filter((snapshot) => snapshot.threads[0]?.status === status),
              Stream.runHead,
            );

          yield* quietTurn;
          yield* takeSent;
          yield* quietTurn;
          yield* takeSent;
          // Budget (2) exhausted: the next quiet turn stops the pipeline.
          yield* quietTurn;
          yield* waitForStatus("waiting_input");

          const continuations = sent.slice(1).map((input) => input.text);
          assert.lengthOf(continuations, 2);
          assert.isTrue(continuations[0]!.includes("Continue where you left off"));
          assert.isTrue(continuations.every((text) => text.includes("PIPELINE: DONE")));
          assert.lengthOf(sent, 3);
          const states = yield* savedStages(service);
          assert.equal(states[0]?.status, "waiting_input");
          assert.equal(states[0]?.continuations, 2);

          // A later turn (an answer, a PR watch wake-up) resumes the stage only with a new verdict.
          yield* turn("PIPELINE: WAITING on review");
          yield* turn(null);
          yield* turn("merged.\nPIPELINE: DONE");
          yield* waitForStatus("done");
          assert.lengthOf(sent, 3);
        }),
      ).pipe(Effect.provide(layerConfig())),
  );

  it.effect("an auto pipeline advances on DONE without a human", () =>
    withService(makeThread(), (service, sent, publish) =>
      Effect.gen(function* () {
        yield* service.startStage({
          pipelineId: goal,
          stageId: work,
          commandId: CommandId.make("command:work"),
          threadId,
          expected: null,
          creationSource: "web",
        });
        yield* publish({
          type: "message.updated",
          threadId,
          payload: {
            threadId,
            role: "assistant",
            streaming: false,
            text: "finished.\nPIPELINE: DONE",
          },
        } as never);
        yield* publish({
          type: "run.updated",
          threadId,
          payload: { status: "completed" },
        } as never);
        yield* service.subscribe.pipe(
          Stream.filter((snapshot) => snapshot.threads[0]?.status === "done"),
          Stream.runHead,
        );

        const states = yield* savedStages(service);
        assert.equal(states[0]?.status, "done");
        assert.lengthOf(sent, 1);
        assert.ok(
          sent[0]?.text.includes("auto mode"),
          "an auto pipeline's stage prompt carries the autonomy instruction",
        );
      }),
    ).pipe(Effect.provide(layerConfig())),
  );

  it.effect("an auto pipeline waits for a queued turn of yours instead of advancing", () => {
    const thread = makeThread();
    return withService(thread, (service, sent, publish) => {
      const ending = (text: string) =>
        publish({
          type: "message.updated",
          threadId,
          payload: { threadId, role: "assistant", streaming: false, text },
        } as never).pipe(
          Effect.andThen(
            publish({
              type: "run.updated",
              threadId,
              payload: { status: "completed" },
            } as never),
          ),
        );
      return Effect.gen(function* () {
        yield* service.startStage({
          pipelineId: autoFlow,
          stageId: stepA,
          commandId: CommandId.make("command:step-a"),
          threadId,
          expected: null,
          creationSource: "web",
        });
        assert.lengthOf(sent, 1);

        // Step B's prompt would land behind your turn, and your turn decides what happens next.
        thread.queuedHumanTurn = true;
        yield* ending("done with A.\nPIPELINE: DONE");
        // Either outcome ends the wait, so a regression fails on the assertion below, not a timeout.
        const settled = yield* service.subscribe.pipe(
          Stream.filter((snapshot) => {
            const state = snapshot.threads[0];
            return state?.status === "waiting_input" || state?.stageId === stepB;
          }),
          Stream.runHead,
        );

        assert.lengthOf(sent, 1);
        const waited = Option.getOrThrow(settled).threads[0];
        assert.equal(waited?.status, "waiting_input");
        assert.equal(waited?.stageId, stepA);
        assert.ok((waited?.detail ?? "").includes("Step B"));

        // They used their turn to pause, so their reason is what the thread now waits on.
        thread.queuedHumanTurn = false;
        yield* ending("stopping here.\nPIPELINE: WAITING: paused at your request");
        const paused = yield* service.subscribe.pipe(
          Stream.filter((snapshot) =>
            (snapshot.threads[0]?.detail ?? "").includes("paused at your request"),
          ),
          Stream.runHead,
        );
        const atPause = Option.getOrThrow(paused).threads[0];
        assert.equal(atPause?.stageId, stepA);
        assert.equal(atPause?.status, "waiting_input");

        // Their answer ends with DONE, so the stage moves on.
        yield* ending("carrying on.\nPIPELINE: DONE");
        yield* service.subscribe.pipe(
          Stream.filter((snapshot) => snapshot.threads[0]?.stageId === stepB),
          Stream.runHead,
        );
        assert.lengthOf(sent, 2);
        assert.ok((sent[1]?.text ?? "").includes("Do B"));
      });
    }).pipe(Effect.provide(layerConfig()));
  });

  it.effect("a queued turn of yours also holds the idle continuation", () => {
    const thread = makeThread();
    thread.queuedHumanTurn = true;
    return withService(thread, (service, sent, publish, takeSent) =>
      Effect.gen(function* () {
        yield* service.startStage({
          pipelineId: goal,
          stageId: work,
          commandId: CommandId.make("command:work"),
          threadId,
          expected: null,
          creationSource: "web",
        });
        yield* takeSent;
        yield* publish({
          type: "message.updated",
          threadId,
          payload: {
            threadId,
            role: "assistant",
            streaming: false,
            text: "still working on it",
          },
        } as never);
        yield* publish({
          type: "run.updated",
          threadId,
          payload: { status: "completed" },
        } as never);
        // A nudge arriving first ends the race, so a regression fails on the assertion, not a timeout.
        const parked = service.subscribe.pipe(
          Stream.filter((snapshot) => snapshot.threads[0]?.status === "waiting_input"),
          Stream.runHead,
          Effect.as("parked" as const),
        );
        const nudged = takeSent.pipe(Effect.as("nudged" as const));
        assert.equal(yield* Effect.race(parked, nudged), "parked");

        assert.lengthOf(sent, 1);
        const states = yield* savedStages(service);
        assert.equal(states[0]?.continuations, 0);
        assert.equal(states[0]?.detail, "No PIPELINE: verdict line in the final reply.");
      }),
    ).pipe(Effect.provide(layerConfig()));
  });

  it.effect("a WAITING verdict's reason lands in the waiting detail", () =>
    withService(makeThread(), (service, sent, publish) =>
      Effect.gen(function* () {
        yield* service.startStage({
          pipelineId: goal,
          stageId: work,
          commandId: CommandId.make("command:work"),
          threadId,
          expected: null,
          creationSource: "web",
        });
        yield* publish({
          type: "message.updated",
          threadId,
          payload: {
            threadId,
            role: "assistant",
            streaming: false,
            text: "stuck.\nPIPELINE: WAITING: waiting for PR #12 review",
          },
        } as never);
        yield* publish({
          type: "run.updated",
          threadId,
          payload: { status: "completed" },
        } as never);
        yield* service.subscribe.pipe(
          Stream.filter((snapshot) => snapshot.threads[0]?.detail === "waiting for PR #12 review"),
          Stream.runHead,
        );

        const states = yield* savedStages(service);
        assert.equal(states[0]?.status, "waiting_input");
        assert.equal(states[0]?.detail, "waiting for PR #12 review");
        assert.lengthOf(sent, 1);
      }),
    ).pipe(Effect.provide(layerConfig())),
  );

  it.effect(
    "the automation override chosen at start applies, and setAutomation flips it on the fly",
    () =>
      withService(makeThread(), (service, sent, publish) =>
        Effect.gen(function* () {
          // Started with an explicit manual override: an auto pipeline's DONE does not advance.
          yield* service.startStage({
            pipelineId: goal,
            stageId: work,
            commandId: CommandId.make("command:work"),
            threadId,
            expected: null,
            creationSource: "web",
            automation: "manual",
          });
          let states = yield* savedStages(service);
          assert.equal(states[0]?.automation, "manual");
          const turn = (text: string) =>
            publish({
              type: "message.updated",
              threadId,
              payload: { threadId, role: "assistant", streaming: false, text },
            } as never).pipe(
              Effect.andThen(
                publish({
                  type: "run.updated",
                  threadId,
                  payload: { status: "completed" },
                } as never),
              ),
            );
          yield* turn("finished.\nPIPELINE: DONE");
          states = yield* savedStages(service);
          assert.equal(states[0]?.status, "running");
          assert.lengthOf(sent, 1);
          assert.ok(
            !sent[0]?.text.includes("auto mode"),
            "a manual override drops the autonomy instruction from the stage prompt",
          );

          // Flipped to auto mid-run: the next DONE finishes the single-stage pipeline.
          yield* service.setAutomation({ threadId, automation: "auto" });
          states = yield* savedStages(service);
          assert.equal(states[0]?.automation, "auto");
          yield* turn("finished.\nPIPELINE: DONE");
          yield* service.subscribe.pipe(
            Stream.filter((snapshot) => snapshot.threads[0]?.status === "done"),
            Stream.runHead,
          );
          states = yield* savedStages(service);
          assert.equal(states[0]?.status, "done");
          assert.equal(states[0]?.automation, "auto");
          assert.lengthOf(sent, 1);
        }),
      ).pipe(Effect.provide(layerConfig())),
  );

  it.effect(
    "a start without an override inherits the pipeline's mode, and setAutomation refuses threads outside pipelines",
    () =>
      withService(makeThread(), (service) =>
        Effect.gen(function* () {
          yield* service.startStage({
            pipelineId: goal,
            stageId: work,
            commandId: CommandId.make("command:work"),
            threadId,
            expected: null,
            creationSource: "web",
          });
          const states = yield* savedStages(service);
          assert.equal(states[0]?.automation, undefined);

          const otherThread = ThreadId.make("thread-other");
          const exit = yield* Effect.exit(
            service.setAutomation({ threadId: otherThread, automation: "manual" }),
          );
          assert.isTrue(Exit.isFailure(exit));
        }),
      ).pipe(Effect.provide(layerConfig())),
  );

  it.effect("a bare WAITING verdict is recorded as waiting without a reason", () =>
    withService(makeThread(), (service, sent, publish) =>
      Effect.gen(function* () {
        yield* service.startStage({
          pipelineId: goal,
          stageId: work,
          commandId: CommandId.make("command:work"),
          threadId,
          expected: null,
          creationSource: "web",
        });
        yield* publish({
          type: "message.updated",
          threadId,
          payload: {
            threadId,
            role: "assistant",
            streaming: false,
            text: "need your call.\nPIPELINE: WAITING",
          },
        } as never);
        yield* publish({
          type: "run.updated",
          threadId,
          payload: { status: "completed" },
        } as never);
        yield* service.subscribe.pipe(
          Stream.filter((snapshot) => snapshot.threads[0]?.status === "waiting_input"),
          Stream.runHead,
        );

        const states = yield* savedStages(service);
        assert.equal(states[0]?.status, "waiting_input");
        assert.include(states[0]?.detail ?? "", "without a reason");
        assert.lengthOf(sent, 1);
      }),
    ).pipe(Effect.provide(layerConfig())),
  );

  it.effect("a stage with a verifier and approval is verified before it waits for approval", () =>
    withService(makeThread(), (service, sent, publish, takeSent) =>
      Effect.gen(function* () {
        yield* service.startStage({
          pipelineId: epic,
          stageId: breakdown,
          commandId: CommandId.make("command:breakdown"),
          threadId,
          expected: null,
          creationSource: "web",
        });
        yield* takeSent;
        const turn = (text: string) =>
          publish({
            type: "message.updated",
            threadId,
            payload: { threadId, role: "assistant", streaming: false, text },
          } as never).pipe(
            Effect.andThen(
              publish({ type: "run.updated", threadId, payload: { status: "completed" } } as never),
            ),
          );

        yield* turn("split.\nPIPELINE: DONE");
        const verify = yield* takeSent;
        assert.isTrue(verify.text.includes("Each story is one PR."));

        yield* turn("PIPELINE: VERIFIED");
        yield* service.subscribe.pipe(
          Stream.filter((snapshot) => snapshot.threads[0]?.status === "waiting_approval"),
          Stream.runHead,
        );
        const states = yield* savedStages(service);
        assert.equal(states[0]?.stageId, breakdown);
        assert.deepEqual(
          states[0]?.history.map(({ stageId, outcome }) => ({ stageId, outcome })),
          [{ stageId: breakdown, outcome: "done" }],
        );
        assert.lengthOf(sent, 2);
      }),
    ).pipe(Effect.provide(layerConfig())),
  );

  it.effect("a paused (interrupted) run does not end the stage turn", () =>
    withService(makeThread(), (service, sent, publish) =>
      Effect.gen(function* () {
        yield* service.startStage({
          pipelineId: autoFlow,
          stageId: stepA,
          commandId: CommandId.make("command:a"),
          threadId,
          expected: null,
          creationSource: "web",
        });
        const assistant = (text: string) =>
          publish({
            type: "message.updated",
            threadId,
            payload: { threadId, role: "assistant", streaming: false, text },
          } as never);
        const runEnd = (status: string, ordinal: number) =>
          publish({ type: "run.updated", threadId, payload: { status, ordinal } } as never);
        const sawStepB = yield* Deferred.make<void>();
        const collector = yield* service.subscribe.pipe(
          Stream.filter((snapshot) => snapshot.threads[0]?.stageId === stepB),
          Stream.runForEach(() => Deferred.succeed(sawStepB, void 0)),
          Effect.forkScoped,
        );

        yield* assistant("plan done.\nPIPELINE: DONE");
        yield* runEnd("interrupted", 1);
        // The resumed run ends normally and carries the stage forward.
        yield* runEnd("completed", 2);
        yield* Deferred.await(sawStepB);
        // Let any (buggy) extra evaluation of the interrupted run finish before reading state.
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
        yield* Fiber.interrupt(collector);

        const states = yield* savedStages(service);
        assert.equal(states[0]?.stageId, stepB);
        assert.equal(states[0]?.status, "running");
        assert.lengthOf(sent, 2);
        assert.isTrue(sent[1]?.text.includes("Do B") ?? false);
      }),
    ).pipe(Effect.provide(layerConfig())),
  );

  it.effect("a repeated terminal run.updated for the same run is evaluated only once", () =>
    withService(makeThread(), (service, sent, publish, takeSent) =>
      Effect.gen(function* () {
        yield* service.startStage({
          pipelineId: goal,
          stageId: work,
          commandId: CommandId.make("command:work"),
          threadId,
          expected: null,
          creationSource: "web",
        });
        const assistant = (text: string) =>
          publish({
            type: "message.updated",
            threadId,
            payload: { threadId, role: "assistant", streaming: false, text },
          } as never);
        const runEnd = (status: string, ordinal: number) =>
          publish({ type: "run.updated", threadId, payload: { status, ordinal } } as never);

        yield* assistant("working on it");
        yield* runEnd("completed", 1);
        // The turn-end checkpoint capture repeats the terminal update for the same run.
        yield* runEnd("completed", 1);
        yield* takeSent; // the stage prompt
        yield* takeSent; // the one continuation the single evaluation sends
        yield* service.subscribe.pipe(
          Stream.filter((snapshot) => snapshot.threads[0]?.continuations === 1),
          Stream.runHead,
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        const states = yield* savedStages(service);
        assert.equal(states[0]?.status, "running");
        assert.equal(states[0]?.continuations, 1);
        assert.lengthOf(sent, 2);
        assert.isTrue(sent[1]?.text.includes("Continue where you left off") ?? false);
      }),
    ).pipe(Effect.provide(layerConfig())),
  );

  it.effect("sends a declared stage model resolved against the thread's instance", () =>
    withService(makeThread(), (service, sent) =>
      Effect.gen(function* () {
        yield* service.startStage({
          pipelineId: modelFlow,
          stageId: plan,
          commandId: CommandId.make("command:model-plan"),
          threadId,
          expected: null,
          creationSource: "web",
        });
        assert.deepEqual(sent[0]?.modelSelection, {
          instanceId: threadInstanceId,
          model: "claude-haiku-4-5",
        });
      }),
    ).pipe(Effect.provide(layerConfig())),
  );

  it.effect("prefers an explicit startStage modelSelection over the declared model", () =>
    withService(makeThread(), (service, sent) =>
      Effect.gen(function* () {
        const explicit: ModelSelection = {
          instanceId: ProviderInstanceId.make("other"),
          model: "other-model",
        };
        yield* service.startStage({
          pipelineId: modelFlow,
          stageId: plan,
          commandId: CommandId.make("command:model-explicit"),
          threadId,
          expected: null,
          creationSource: "web",
          modelSelection: explicit,
        });
        assert.deepEqual(sent[0]?.modelSelection, explicit);
      }),
    ).pipe(Effect.provide(layerConfig())),
  );

  it.effect("sends no modelSelection for a stage that declares none", () =>
    withService(makeThread(), (service, sent) =>
      Effect.gen(function* () {
        yield* service.startStage(startInput(plan, null));
        assert.isUndefined(sent[0]?.modelSelection);
      }),
    ).pipe(Effect.provide(layerConfig())),
  );

  it.effect("falls back to the thread's selection when the declaration does not resolve", () =>
    withService(
      makeThread(),
      (service, sent) =>
        Effect.gen(function* () {
          yield* service.startStage({
            pipelineId: modelFlow,
            stageId: plan,
            commandId: CommandId.make("command:model-miss"),
            threadId,
            expected: null,
            creationSource: "web",
          });
          assert.isUndefined(sent[0]?.modelSelection);
        }),
      ["claude-sonnet-4-6"],
    ).pipe(Effect.provide(layerConfig())),
  );

  it.effect("carries the next stage's declared model on auto-advance", () =>
    withService(makeThread(), (service, sent, publish) =>
      Effect.gen(function* () {
        yield* service.startStage({
          pipelineId: modelAuto,
          stageId: stepA,
          commandId: CommandId.make("command:model-a"),
          threadId,
          expected: null,
          creationSource: "web",
        });
        yield* publish({
          type: "message.updated",
          threadId,
          payload: {
            threadId,
            role: "assistant",
            streaming: false,
            text: "done.\nPIPELINE: DONE",
          },
        } as never);
        yield* publish({
          type: "run.updated",
          threadId,
          payload: { status: "completed", ordinal: 1 },
        } as never);
        yield* service.subscribe.pipe(
          Stream.filter((snapshot) => snapshot.threads[0]?.stageId === stepB),
          Stream.runHead,
        );
        assert.deepEqual(sent[1]?.modelSelection, {
          instanceId: threadInstanceId,
          model: "claude-sonnet-4-6",
        });
      }),
    ).pipe(Effect.provide(layerConfig())),
  );

  it.effect("carries the declared model on the verifier turn", () =>
    withService(makeThread(), (service, sent, publish) =>
      Effect.gen(function* () {
        yield* service.startStage({
          pipelineId: modelVerify,
          stageId: work,
          commandId: CommandId.make("command:model-work"),
          threadId,
          expected: null,
          creationSource: "web",
        });
        yield* publish({
          type: "message.updated",
          threadId,
          payload: {
            threadId,
            role: "assistant",
            streaming: false,
            text: "done.\nPIPELINE: DONE",
          },
        } as never);
        yield* publish({
          type: "run.updated",
          threadId,
          payload: { status: "completed", ordinal: 1 },
        } as never);
        yield* service.subscribe.pipe(
          Stream.filter((snapshot) => snapshot.threads[0]?.status === "verifying"),
          Stream.runHead,
        );
        assert.deepEqual(sent[1]?.modelSelection, {
          instanceId: threadInstanceId,
          model: "claude-haiku-4-5",
        });
      }),
    ).pipe(Effect.provide(layerConfig())),
  );

  it.effect("carries the declared model on continuation turns", () =>
    withService(makeThread(), (service, sent, publish, takeSent) =>
      Effect.gen(function* () {
        yield* service.startStage({
          pipelineId: modelVerify,
          stageId: work,
          commandId: CommandId.make("command:model-continue"),
          threadId,
          expected: null,
          creationSource: "web",
        });
        yield* takeSent;
        yield* publish({
          type: "message.updated",
          threadId,
          payload: { threadId, role: "assistant", streaming: false, text: "still working" },
        } as never);
        yield* publish({
          type: "run.updated",
          threadId,
          payload: { status: "completed", ordinal: 1 },
        } as never);
        yield* takeSent;
        assert.deepEqual(sent[1]?.modelSelection, {
          instanceId: threadInstanceId,
          model: "claude-haiku-4-5",
        });
      }),
    ).pipe(Effect.provide(layerConfig())),
  );

  describe("sub-agent stages", () => {
    const childId = ThreadId.make(`child-${threadId}`);

    const subAgentStart = (
      stageId: PipelineStageId = subWork,
      expected: PipelinesStartStageInput["expected"] = null,
    ) => ({
      pipelineId: subAgentFlow,
      stageId,
      commandId: CommandId.make(`command:sub:${stageId}`),
      threadId,
      expected,
      creationSource: "web" as const,
    });

    const childTurn = (
      publish: (event: OrchestrationV2DomainEvent) => Effect.Effect<boolean>,
      text: string | null,
      status = "completed",
    ) =>
      Effect.gen(function* () {
        if (text !== null) {
          yield* publish({
            type: "message.updated",
            threadId: childId,
            payload: { threadId: childId, role: "assistant", streaming: false, text },
          } as never);
        }
        yield* publish({
          type: "run.updated",
          threadId: childId,
          payload: { status, ordinal: 1 },
        } as never);
      });

    const waitForStatus = (service: PipelineService.PipelineService["Service"], status: string) =>
      service.subscribe.pipe(
        Stream.filter((snapshot) => snapshot.threads[0]?.status === status),
        Stream.runHead,
      );

    const waitForStage = (
      service: PipelineService.PipelineService["Service"],
      stageId: PipelineStageId,
    ) =>
      service.subscribe.pipe(
        Stream.filter((snapshot) => snapshot.threads[0]?.stageId === stageId),
        Stream.runHead,
      );

    it.effect("spawns a child thread, saves childThreadId, sends nothing to parent", () =>
      withService(makeThread(), (service, sent, _publish, _takeSent, spawned) =>
        Effect.gen(function* () {
          yield* service.startStage(subAgentStart());
          assert.lengthOf(spawned, 1);
          assert.equal(spawned[0]!.parentThreadId, threadId);
          assert.include(spawned[0]!.prompt, "Work");
          assert.lengthOf(sent, 0);
          const states = yield* savedStages(service);
          assert.equal(states[0]?.childThreadId, childId);
          assert.equal(states[0]?.status, "running");
        }),
      ).pipe(Effect.provide(layerConfig())),
    );

    it.effect("live stage spawn dispatches a native detached sub-agent of the parent", () =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread-stage-parent-live");
        const parentRunId = RunId.make("run-stage-parent-live");
        const parentNodeId = NodeId.make("node-stage-parent-root");
        const childThreadId = ThreadId.make("thread-stage-child-live");
        const modelSelection = makeThread().modelSelection;
        let dispatched: unknown;
        const threads = {
          getThreadShell: (threadId: ThreadId) =>
            Effect.sync(() => {
              assert.equal(threadId, parentThreadId);
              return { latestRunId: parentRunId };
            }),
          getThreadRecords: (threadId: ThreadId, fields: unknown, filter: unknown) =>
            Effect.sync(() => {
              assert.equal(threadId, parentThreadId);
              assert.deepEqual(fields, ["runs"]);
              assert.deepEqual(filter, { runIds: [parentRunId] });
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
                        worktreePath: "/fake/parent-worktree",
                        lineage: { parentThreadId, relationshipToParent: "subagent" },
                      },
                    },
                  },
                ],
              };
            }),
        } as unknown as Pick<
          ThreadManagementService.ThreadManagementServiceShape,
          "getThreadShell" | "getThreadRecords" | "dispatch"
        >;

        const launched = yield* PipelineService.launchStageSubAgent(threads, {
          parentThreadId,
          title: "Challenge design (Standard local)",
          prompt: "Run /challenge-design on the spec.",
          modelSelection,
        });

        // No workspaceStrategy: the child inherits the parent's checkout, and the
        // system/server pair makes it a detached sub-agent (no parent completion wake).
        const { commandId, ...command } = dispatched as { commandId: string };
        assert.match(commandId, /^pipeline-subagent:/);
        assert.deepEqual(command, {
          type: "delegated_task.request",
          parentThreadId,
          parentRunId,
          parentNodeId,
          task: "Run /challenge-design on the spec.",
          title: "Challenge design (Standard local)",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "system",
          creationSource: "server",
        });
        assert.deepEqual(launched, { childThreadId });
      }),
    );

    it.effect("live stage spawn dispatches a run-less native detached sub-agent", () =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread-stage-parent-runless-live");
        const childThreadId = ThreadId.make("thread-stage-child-runless-live");
        const modelSelection = makeThread().modelSelection;
        let readRuns = false;
        let dispatched: unknown;
        const threads = {
          getThreadShell: (threadId: ThreadId) =>
            Effect.sync(() => {
              assert.equal(threadId, parentThreadId);
              return { latestRunId: null };
            }),
          getThreadRecords: () =>
            Effect.sync(() => {
              readRuns = true;
              return { runs: [] };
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
                        worktreePath: "/fake/parent-worktree",
                        lineage: { parentThreadId, relationshipToParent: "subagent" },
                      },
                    },
                  },
                ],
              };
            }),
        } as unknown as Pick<
          ThreadManagementService.ThreadManagementServiceShape,
          "getThreadShell" | "getThreadRecords" | "dispatch"
        >;

        const launched = yield* PipelineService.launchStageSubAgent(threads, {
          parentThreadId,
          title: "Breakdown (Epic)",
          prompt: "Split the epic into stories.",
          modelSelection,
        });

        assert.isFalse(readRuns);
        const { commandId, ...command } = dispatched as { commandId: string };
        assert.match(commandId, /^pipeline-subagent:/);
        assert.deepEqual(command, {
          type: "delegated_task.request",
          parentThreadId,
          parentRunId: null,
          parentNodeId: null,
          task: "Split the epic into stories.",
          title: "Breakdown (Epic)",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "system",
          creationSource: "server",
        });
        assert.deepEqual(launched, { childThreadId });
      }),
    );

    it.effect("duplicate start is rejected while childThreadId is set", () =>
      withService(makeThread(), (service) =>
        Effect.gen(function* () {
          yield* service.startStage(subAgentStart());
          const result = yield* Effect.result(
            service.startStage(
              subAgentStart(subWork, { pipelineId: subAgentFlow, stageId: subWork }),
            ),
          );
          assert.isTrue(Result.isFailure(result));
          if (Result.isFailure(result)) {
            assert.include(result.failure.message, "already running");
          }
        }),
      ).pipe(Effect.provide(layerConfig())),
    );

    it.effect("child DONE verdict advances the pipeline and clears childThreadId", () =>
      withService(makeThread(), (service, sent, publish) =>
        Effect.gen(function* () {
          yield* service.startStage(subAgentStart());
          yield* childTurn(publish, "done.\nPIPELINE: DONE");
          yield* waitForStage(service, subNext);
          const states = yield* savedStages(service);
          assert.equal(states[0]?.stageId, subNext);
          assert.equal(states[0]?.childThreadId, null);
          assert.lengthOf(sent, 1);
          assert.include(sent[0]!.text, "Next");
        }),
      ).pipe(Effect.provide(layerConfig())),
    );

    it.effect("child FAILED verdict marks the stage failed and clears childThreadId", () =>
      withService(makeThread(), (service, _sent, publish) =>
        Effect.gen(function* () {
          yield* service.startStage(subAgentStart());
          yield* childTurn(publish, "PIPELINE: FAILED: tests broke");
          yield* waitForStatus(service, "failed");
          const states = yield* savedStages(service);
          assert.equal(states[0]?.status, "failed");
          assert.equal(states[0]?.childThreadId, null);
          assert.include(states[0]?.detail ?? "", "tests broke");
        }),
      ).pipe(Effect.provide(layerConfig())),
    );

    it.effect("quiet sub-agent turn marks waiting_input (continuation unsupported)", () =>
      withService(makeThread(), (service, sent, publish) =>
        Effect.gen(function* () {
          yield* service.startStage(subAgentStart());
          yield* childTurn(publish, "still working on it");
          yield* waitForStatus(service, "waiting_input");
          const states = yield* savedStages(service);
          assert.equal(states[0]?.status, "waiting_input");
          assert.include(states[0]?.detail ?? "", "Continuation is not supported");
          assert.equal(states[0]?.childThreadId, null);
          assert.lengthOf(sent, 0);
        }),
      ).pipe(Effect.provide(layerConfig())),
    );

    it.effect("quiet-turn guard does not hijack waiting_input resumes", () =>
      withService(makeThread(), (service, sent, publish) =>
        Effect.gen(function* () {
          yield* service.startStage(subAgentStart());
          // Child reports WAITING — childThreadId is preserved.
          yield* childTurn(publish, "PIPELINE: WAITING on review");
          yield* waitForStatus(service, "waiting_input");
          let states = yield* savedStages(service);
          assert.equal(states[0]?.status, "waiting_input");
          assert.equal(states[0]?.childThreadId, childId);

          // The person answers in the parent thread with a quiet turn (no verdict).
          // The guard must NOT fire — this is a resume, not a quiet child turn.
          yield* publish({
            type: "message.updated",
            threadId,
            payload: { threadId, role: "assistant", streaming: false, text: "ok sounds good" },
          } as never);
          yield* publish({
            type: "run.updated",
            threadId,
            payload: { status: "completed", ordinal: 1 },
          } as never);
          // A quiet parent turn is a resume, not a new verdict.
          // The original WAITING detail must remain.
          states = yield* savedStages(service);
          assert.equal(states[0]?.status, "waiting_input");
          assert.include(states[0]?.detail ?? "", "review");
          assert.notInclude(states[0]?.detail ?? "", "Continuation is not supported");
        }),
      ).pipe(Effect.provide(layerConfig())),
    );

    it.effect("child interrupted run is treated as terminal", () =>
      withService(makeThread(), (service, _sent, publish) =>
        Effect.gen(function* () {
          yield* service.startStage(subAgentStart());
          yield* childTurn(publish, null, "interrupted");
          yield* waitForStatus(service, "failed");
          const states = yield* savedStages(service);
          assert.equal(states[0]?.childThreadId, null);
        }),
      ).pipe(Effect.provide(layerConfig())),
    );

    it.effect("child cancelled run is treated as terminal", () =>
      withService(makeThread(), (service, _sent, publish) =>
        Effect.gen(function* () {
          yield* service.startStage(subAgentStart());
          yield* childTurn(publish, null, "cancelled");
          yield* waitForStatus(service, "failed");
          const states = yield* savedStages(service);
          assert.equal(states[0]?.childThreadId, null);
        }),
      ).pipe(Effect.provide(layerConfig())),
    );
  });
});
