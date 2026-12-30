import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as PipelineService from "../../../pipelines/PipelineService.fork.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { newCommandId, readCaller } from "../../threadAccess.ts";
import { PipelinesToolkit } from "./tools.fork.ts";

const handlers = {
  pipeline_status: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      yield* readCaller();
      const snapshot = yield* (yield* PipelineService.PipelineService).current;
      const wanted = input.threadIds === undefined ? undefined : new Set(input.threadIds);
      return {
        pipelines: snapshot.pipelines.map(({ id, name, automation, stages }) => ({
          id,
          name,
          ...(automation === undefined ? {} : { automation }),
          stages: stages.map((stage) => ({ id: stage.id, name: stage.name })),
        })),
        threads: snapshot.threads.filter((state) => wanted?.has(state.threadId) ?? true),
        runs: snapshot.runs,
        issues: snapshot.issues,
      };
    }),
  ),
  pipeline_start: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        yield* readCaller();
        const service = yield* PipelineService.PipelineService;
        const snapshot = yield* service.current;
        const stageId =
          input.stageId ??
          snapshot.pipelines.find((pipeline) => pipeline.id === input.pipelineId)?.stages[0]?.id;
        if (stageId === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `There is no pipeline "${input.pipelineId}" in pipelines.yaml.`,
          });
        }
        // An agent starts from where the thread is now; the stale-view guard is for clients.
        const current = snapshot.threads.find((state) => state.threadId === input.threadId);
        return yield* service
          .startStage({
            pipelineId: input.pipelineId,
            stageId,
            commandId: yield* newCommandId(),
            threadId: input.threadId,
            expected:
              current === undefined
                ? null
                : { pipelineId: current.pipelineId, stageId: current.stageId },
            ...(input.input === undefined ? {} : { input: input.input }),
            creationSource: "mcp",
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
            ),
          );
      }),
  ),
  pipeline_run_start: McpToolAccess.startsThreads(
    () => ({}),
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const ownerThreadId = scope.thread?.threadId;
        if (ownerThreadId === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A loop run needs a calling thread to own it.",
          });
        }
        const commandId = input.commandId ?? (yield* newCommandId());
        const service = yield* PipelineService.PipelineService;
        return yield* service
          .startRun({
            commandId,
            pipelineId: input.pipelineId,
            input: input.input,
            maxCycles: input.maxCycles,
            ownerThreadId,
            ...(input.worker === undefined ? {} : { worker: input.worker }),
            ...(input.verifierModel === undefined ? {} : { verifierModel: input.verifierModel }),
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
            ),
          );
      }),
    "stamped",
  ),
  pipeline_run_act: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const requestedBy = scope.thread?.threadId ?? null;
      const service = yield* PipelineService.PipelineService;
      const base = { runId: input.runId, requestedBy };
      const action =
        input.action === "approve_stage"
          ? service.approveRunStage(base)
          : input.action === "resume"
            ? service.resumeRun(base)
            : input.action === "stop"
              ? service.stopRun({
                  ...base,
                  ...(input.reason === undefined ? {} : { reason: input.reason }),
                })
              : input.action === "end_cycle"
                ? service.endRunCycle({ ...base, reason: input.reason ?? "" })
                : service.escalateRun({ ...base, reason: input.reason ?? "" });
      return yield* action.pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
        ),
      );
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof PipelinesToolkit.tools>;

export const layer = McpToolAccess.toLayer(PipelinesToolkit, handlers);
