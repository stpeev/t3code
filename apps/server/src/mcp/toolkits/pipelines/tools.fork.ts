import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  PipelineAutomation,
  PipelineId,
  PipelineRunId,
  PipelineRunState,
  PipelineStageId,
  ThreadPipelineState,
} from "@t3tools/contracts/pipeline";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PipelineService from "../../../pipelines/PipelineService.fork.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  PipelineService.PipelineService,
  SecureRandom.SecureRandom,
];

const PipelineStatusTool = Tool.make("pipeline_status", {
  description:
    "List the pipelines in pipelines.yaml with their stage ids, and where threads are in them: stage, status, history. `threadIds` narrows the threads.",
  parameters: Schema.Struct({
    threadIds: Schema.optional(Schema.Array(ThreadId).check(Schema.isMaxLength(100))),
  }),
  success: Schema.Struct({
    pipelines: Schema.Array(
      Schema.Struct({
        id: PipelineId,
        name: Schema.String,
        automation: Schema.optional(PipelineAutomation),
        stages: Schema.Array(Schema.Struct({ id: PipelineStageId, name: Schema.String })),
      }),
    ),
    threads: Schema.Array(ThreadPipelineState),
    runs: Schema.Array(PipelineRunState),
    issues: Schema.Array(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read pipeline progress")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const PipelineStartTool = Tool.make("pipeline_start", {
  description:
    "Start a pipeline stage in another, idle thread, as `/pipeline` does: its prompt is sent there and an `auto` pipeline then advances by itself. For a new thread, `t3_thread_launch` without `message` first. Default stage: the first. `input` fills `{input}`; omitted, the thread's saved input or title.",
  parameters: Schema.Struct({
    threadId: ThreadId,
    pipelineId: PipelineId,
    stageId: Schema.optional(PipelineStageId),
    input: Schema.optional(Schema.String.check(Schema.isMaxLength(20000))),
  }),
  success: ThreadPipelineState,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Start a pipeline stage")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

const PipelineRunStartTool = Tool.make("pipeline_run_start", {
  description:
    "Start a loop run: the pipeline repeats on the same input up to maxCycles. Pipelines default to direct mode: one worker is reused with freshContext each cycle and owner-agent wake-ups are skipped. A pipeline declaring runMode: owner instead uses a fresh worker thread each cycle and sends owner-agent wake-ups. Both modes launch a fresh verifier sub-agent of the cycle's worker and keep the calling thread for human stop/approvals. Runs end at the cycle limit, after two cycles in a row find nothing left, or after three failed cycles in a row. Retries with the same commandId return the existing run.",
  parameters: Schema.Struct({
    commandId: Schema.optional(CommandId),
    pipelineId: PipelineId,
    input: Schema.String.check(Schema.isMaxLength(20000)),
    maxCycles: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
    worker: Schema.optional(
      Schema.Struct({
        title: Schema.optional(Schema.String),
        branch: Schema.optional(Schema.String),
        baseRef: Schema.optional(Schema.String),
      }),
    ),
    verifierModel: Schema.optional(Schema.String),
  }),
  success: PipelineRunState,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Start a loop run")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

const PipelineRunActTool = Tool.make("pipeline_run_act", {
  description:
    "Act on a loop run your thread owns. approve_stage: start the worker's next stage when the run waits at an approval gate. end_cycle: reject the waiting cycle, with a reason. escalate: hand the waiting detail to the human, with a reason. resume: continue a run paused after five rejections. stop: interrupt the active turn and end the run, with an optional reason. A run that does not exist or belongs to another thread gives one uniform error.",
  parameters: Schema.Struct({
    runId: PipelineRunId,
    action: Schema.Literals(["approve_stage", "end_cycle", "escalate", "resume", "stop"]),
    reason: Schema.optional(Schema.String.check(Schema.isMaxLength(2000))),
  }),
  success: PipelineRunState,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Act on a loop run")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

export const PipelinesToolkit = Toolkit.make(
  PipelineStatusTool,
  PipelineStartTool,
  PipelineRunStartTool,
  PipelineRunActTool,
);
