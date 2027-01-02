import * as Effect from "effect/Effect";
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  EnvironmentAuthorizationError,
} from "./auth.ts";
import {
  CommandId,
  IsoDateTime,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { OrchestrationV2CreationSource } from "./orchestrationV2.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

export const PIPELINES_FILE_NAME = "pipelines.yaml";
export const MAX_PIPELINES = 50;
const MAX_PIPELINE_STAGES = 20;
const MAX_PIPELINES_CONFIG_CHARS = 200_000;

// Typed after `/pipeline` in the composer, so ids stay lowercase words.
const PipelineSlug = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/),
);

export const PipelineId = PipelineSlug.pipe(Schema.brand("PipelineId"));
export type PipelineId = typeof PipelineId.Type;

export const PipelineStageId = PipelineSlug.pipe(Schema.brand("PipelineStageId"));
export type PipelineStageId = typeof PipelineStageId.Type;

/**
 * Optional CSS color for the stage chip's background. Any valid CSS color is
 * accepted (`#rrggbb`, names, `hsl(…)`, …) and passed through to the browser;
 * the schema only bounds the length, since validating CSS colors needs a CSS
 * engine, not a regex. Invalid values simply don't paint.
 */
export const PipelineStageColor = TrimmedNonEmptyString.check(Schema.isMaxLength(48));
export type PipelineStageColor = typeof PipelineStageColor.Type;

export const PipelineStageExecution = Schema.Literals(["thread", "sub-agent"]);
export type PipelineStageExecution = typeof PipelineStageExecution.Type;

export const PipelineStage = Schema.Struct({
  id: PipelineStageId,
  name: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  color: Schema.optional(PipelineStageColor),
  /**
   * When true, the pipeline stops after this stage's DONE verdict until a
   * person accepts it — even in an `auto` pipeline. Approval always wins
   * over automation.
   */
  approval: Schema.optional(Schema.Boolean),
  /**
   * Sent as a separate verifier turn after the stage reports DONE: the
   * verifier judges the stage's report and diff against these acceptance
   * criteria and answers `PIPELINE: VERIFIED` or `PIPELINE: REJECTED: <why>`.
   * Only a VERIFIED stage advances automatically.
   */
  verifyPrompt: Schema.optional(TrimmedNonEmptyString),
  /**
   * Slug or family prefix of the model this stage's turns run on, resolved at send
   * time against the thread's current instance: exact wins; a prefix match applies
   * only when unambiguous. No match: thread's selection plus a logged warning.
   */
  model: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  /**
   * How this stage's work turn runs. "thread" (default): sent as a turn in
   * the pipeline's thread. "sub-agent": a native sub-agent child thread sharing
   * the parent's checkout. Verifier runs in parent; continuations unsupported.
   */
  execution: Schema.optional(PipelineStageExecution),
});
export type PipelineStage = typeof PipelineStage.Type;

export const PipelineAutomation = Schema.Literals(["manual", "auto"]);
export type PipelineAutomation = typeof PipelineAutomation.Type;

export const PipelineDefinition = Schema.Struct({
  id: PipelineId,
  name: TrimmedNonEmptyString,
  stages: Schema.Array(PipelineStage).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAX_PIPELINE_STAGES),
  ),
  /**
   * "auto" lets the server send the next stage's prompt as soon as the
   * current one ends with `PIPELINE: DONE` (and passes verification), with
   * no human in the loop. Absent or "manual": stages start only from the UI.
   */
  automation: Schema.optional(PipelineAutomation),
  /**
   * In an "auto" pipeline, how many times the server re-prompts a stage whose
   * turn ended without a verdict line before waiting on a person. Absent: 0.
   * Makes a one-stage auto pipeline behave like a /goal: the runtime keeps
   * the thread going until it says DONE.
   */
  maxContinuations: Schema.optional(PositiveInt),
});
export type PipelineDefinition = typeof PipelineDefinition.Type;

const ThreadPipelinePosition = Schema.Struct({
  pipelineId: PipelineId,
  stageId: PipelineStageId,
});

export const PipelineStageStatus = Schema.Literals([
  /** A stage's (or verifier's) prompt was sent and its turn has not ended yet. */
  "running",
  /** The verifier prompt was sent after a DONE verdict; its turn has not ended. */
  "verifying",
  /** DONE on an `approval` stage: waiting for a person to accept the next stage. */
  "waiting_approval",
  /** WAITING verdict, no verdict line, or the run needs input: waiting on a person. */
  "waiting_input",
  /** FAILED verdict, REJECTED verification, or the run itself failed. */
  "failed",
  /** The last stage's verdict was DONE (and verified, when a verifier is set). */
  "done",
]);
export type PipelineStageStatus = typeof PipelineStageStatus.Type;

export const PipelineStageRun = Schema.Struct({
  stageId: PipelineStageId,
  outcome: Schema.Literals(["done", "failed"]),
  /** The FAILED/REJECTED reason, when there was one. */
  detail: Schema.optional(Schema.String),
  at: IsoDateTime,
});
export type PipelineStageRun = typeof PipelineStageRun.Type;

/** The pipeline a thread is in, at the last stage sent to it. */
export const ThreadPipelineState = Schema.Struct({
  ...ThreadPipelinePosition.fields,
  threadId: ThreadId,
  /** What `{input}` becomes in each of the pipeline's stages. */
  input: Schema.String,
  /**
   * Per-thread override of the pipeline's automation mode, chosen before the
   * first stage starts or switched on the fly. Absent: the pipeline
   * definition's own mode applies.
   */
  automation: Schema.optional(PipelineAutomation),
  /**
   * Every stage the thread has been at, so a stage skipped by jumping ahead
   * keeps an empty dot. Defaults to empty for state files written before this
   * field existed; the current stage always counts as entered.
   */
  enteredStages: Schema.Array(PipelineStageId)
    .check(Schema.isMaxLength(MAX_PIPELINE_STAGES))
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /**
   * Where the thread is in the pipeline. Defaults to "running" for state
   * files written before this field existed: their stage prompt was sent and
   * unanswered at the time.
   */
  status: PipelineStageStatus.pipe(Schema.withDecodingDefaultKey(Effect.succeed("running"))),
  /** The last FAILED/REJECTED/waiting detail, null while healthy. */
  detail: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** Finished stages in order. Defaults to empty for older state files. */
  history: Schema.Array(PipelineStageRun).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /**
   * Continuation turns sent for the current stage because it ended without a
   * verdict line. Reset to 0 whenever a stage (or the verifier) is sent.
   * Defaults to 0 for older state files.
   */
  continuations: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
  /**
   * The native sub-agent child thread running the current stage when the
   * stage's execution mode is "sub-agent". Null/absent for "thread" stages.
   * Cleared when the stage's work turn ends (verdict read, stage advanced).
   * Defaults to null for older state files.
   */
  childThreadId: Schema.NullOr(ThreadId).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  updatedAt: IsoDateTime,
});
export type ThreadPipelineState = typeof ThreadPipelineState.Type;

export const PIPELINE_RUNS_FILE_NAME = "pipeline-runs.json";

export const PipelineRunId = TrimmedNonEmptyString.pipe(Schema.brand("PipelineRunId"));
export type PipelineRunId = typeof PipelineRunId.Type;

/** Lifecycle of a loop run; "verifying" and "waiting_limit" are server-driven states. */
export const PipelineRunStatus = Schema.Literals([
  "running",
  "verifying",
  "waiting_input",
  "waiting_limit",
  "done",
  "failed",
  "stopped",
]);
export type PipelineRunStatus = typeof PipelineRunStatus.Type;

export const PipelineRunCycle = Schema.Struct({
  cycle: PositiveInt,
  outcome: Schema.Literals(["verified", "rejected", "failed", "stopped"]),
  /** At most 500 characters; full findings live in the run directory. */
  detail: Schema.optional(Schema.String),
  /** Null when the cycle never launched a worker (a launch failure). */
  workerThreadId: Schema.NullOr(ThreadId),
  verifierThreadId: Schema.NullOr(ThreadId),
  at: IsoDateTime,
});
export type PipelineRunCycle = typeof PipelineRunCycle.Type;

/** A loop run. All control state is persisted here; the feature is unshipped, so no migration. */
export const PipelineRunState = Schema.Struct({
  runId: PipelineRunId,
  commandId: CommandId,
  pipelineId: PipelineId,
  /** The project the run works in; persisted so a run outlives its owner thread. */
  projectId: ProjectId,
  input: Schema.String,
  ownerThreadId: ThreadId,
  /**
   * Owner thread's title snapshotted at start; prefixes worker/verifier titles so
   * their threads stay relatable to the owner. Optional: older records lack it.
   */
  ownerThreadTitle: Schema.optional(Schema.String),
  /** Where each cycle's worker starts; the worker may move to another worktree mid-cycle. */
  workspace: Schema.Union([
    Schema.Struct({ type: Schema.Literal("root") }),
    Schema.Struct({ type: Schema.Literal("worktree"), path: Schema.NullOr(Schema.String) }),
  ]),
  /**
   * The worker options the run started with. baseRef makes cycle 1 create the
   * starting worktree; later cycles reuse the path stored in workspace.
   */
  worker: Schema.optional(
    Schema.Struct({
      title: Schema.optional(Schema.String),
      branch: Schema.optional(Schema.String),
      baseRef: Schema.optional(Schema.String),
    }),
  ),
  /** Slug or family prefix for the verifier; omitted means the worker's model. */
  verifierModel: Schema.optional(Schema.String),
  /**
   * The owner's selections when the run started. Persisted so a run keeps
   * launching workers after its owner thread is gone.
   */
  ownerModelSelection: ModelSelection,
  ownerRuntimeMode: RuntimeMode,
  ownerInteractionMode: ProviderInteractionMode,
  cycle: PositiveInt,
  maxCycles: PositiveInt,
  status: PipelineRunStatus,
  detail: Schema.NullOr(Schema.String),
  workerThreadId: Schema.NullOr(ThreadId),
  verifierThreadId: Schema.NullOr(ThreadId),
  verifierReminded: Schema.Boolean,
  waiting: Schema.NullOr(
    Schema.Struct({
      kind: Schema.Literals(["worker", "approval", "escalation", "rejections"]),
      detail: Schema.String,
      ownerNotified: Schema.Boolean,
    }),
  ),
  holdUntil: Schema.NullOr(IsoDateTime),
  pendingFindings: Schema.NullOr(Schema.String),
  /** Set when the last cycle left no new progress file; carried into the next prompt. */
  progressNote: Schema.NullOr(Schema.String),
  consecutiveFailures: Schema.Int,
  consecutiveRejections: Schema.Int,
  consecutiveDone: Schema.Int,
  totals: Schema.Struct({ verified: Schema.Int, rejected: Schema.Int, failed: Schema.Int }),
  /** The last 20 cycles; the server trims older entries when recording. */
  history: Schema.Array(PipelineRunCycle),
  updatedAt: IsoDateTime,
});
export type PipelineRunState = typeof PipelineRunState.Type;

/**
 * Top-level shape of pipelines.yaml: the pipelines plus the optional prompt
 * suffixes appended to every stage prompt. Unknown keys are ignored so additive
 * config changes do not invalidate the whole file.
 */
export const PipelinesFileEnvelope = Schema.Struct({
  pipelines: Schema.Array(Schema.Unknown),
  stageSuffix: Schema.optional(Schema.String),
  autoStageSuffix: Schema.optional(Schema.String),
});
export type PipelinesFileEnvelope = typeof PipelinesFileEnvelope.Type;

export const PipelinesSnapshot = Schema.Struct({
  configPath: TrimmedNonEmptyString,
  pipelines: Schema.Array(PipelineDefinition),
  /** Problems found in pipelines.yaml; the pipelines without one are still offered. */
  issues: Schema.Array(Schema.String),
  threads: Schema.Array(ThreadPipelineState),
  /**
   * Loop runs, oldest first; empty until a run starts. Defaulted on decode so
   * snapshots from servers without loop runs still decode.
   */
  runs: Schema.Array(PipelineRunState).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /**
   * The config file's top-level "stageSuffix", appended to every stage prompt;
   * null/absent: no rule is appended. Optional so older servers and test fixtures
   * that predate the field still decode.
   */
  stageSuffix: Schema.optional(Schema.NullOr(Schema.String)),
  /** Same for "autoStageSuffix", appended only in auto mode. */
  autoStageSuffix: Schema.optional(Schema.NullOr(Schema.String)),
});
export type PipelinesSnapshot = typeof PipelinesSnapshot.Type;

export const PipelinesStartStageInput = Schema.Struct({
  ...ThreadPipelinePosition.fields,
  commandId: CommandId,
  threadId: ThreadId,
  /** Omitted: the saved input when the thread stays in this pipeline, else the thread's title. */
  input: Schema.optional(Schema.String),
  /** Where the client saw the thread, null for in no pipeline; a start from a stale view is refused. */
  expected: Schema.NullOr(ThreadPipelinePosition),
  /** The model picked in the thread's composer; omitted, the thread keeps its own. */
  modelSelection: Schema.optional(ModelSelection),
  /** Overrides the pipeline's automation mode for this thread's run; omitted: the definition's mode. */
  automation: Schema.optional(PipelineAutomation),
  /** Appended after the stage suffixes; loop runs use it for the cycle appendix. */
  promptAppendix: Schema.optional(Schema.String),
  creationSource: OrchestrationV2CreationSource,
});
export type PipelinesStartStageInput = typeof PipelinesStartStageInput.Type;

/** Saves a stage the client sent itself, as the first message of a new thread. */
export const PipelinesRecordStageInput = Schema.Struct({
  ...ThreadPipelinePosition.fields,
  threadId: ThreadId,
  input: Schema.String,
});
export type PipelinesRecordStageInput = typeof PipelinesRecordStageInput.Type;

export const PipelinesLeaveInput = Schema.Struct({ threadId: ThreadId });
export type PipelinesLeaveInput = typeof PipelinesLeaveInput.Type;

/** Switches a thread's pipeline between auto and manual while it runs. */
export const PipelinesSetAutomationInput = Schema.Struct({
  threadId: ThreadId,
  automation: PipelineAutomation,
});
export type PipelinesSetAutomationInput = typeof PipelinesSetAutomationInput.Type;

/**
 * Stops a loop run. The RPC caller is a trusted operate-scope client, so the
 * server passes no requesting thread; agent callers go through pipeline_run_act.
 */
export const PipelinesStopRunInput = Schema.Struct({
  runId: PipelineRunId,
  reason: Schema.optional(Schema.String),
});
export type PipelinesStopRunInput = typeof PipelinesStopRunInput.Type;

/** Resumes a loop run paused after five rejections. */
export const PipelinesResumeRunInput = Schema.Struct({ runId: PipelineRunId });
export type PipelinesResumeRunInput = typeof PipelinesResumeRunInput.Type;

export const PipelinesSubscribeInput = Schema.Struct({});
export type PipelinesSubscribeInput = typeof PipelinesSubscribeInput.Type;

export const PipelinesEnsureConfigFileInput = Schema.Struct({});
export type PipelinesEnsureConfigFileInput = typeof PipelinesEnsureConfigFileInput.Type;

export const PipelinesEnsureConfigFileResult = Schema.Struct({
  path: TrimmedNonEmptyString,
  created: Schema.Boolean,
});
export type PipelinesEnsureConfigFileResult = typeof PipelinesEnsureConfigFileResult.Type;

export const PipelinesGetConfigTextInput = Schema.Struct({});
export type PipelinesGetConfigTextInput = typeof PipelinesGetConfigTextInput.Type;

/** What pipelines.yaml holds right now; `revision` is null while there is no file. */
export const PipelinesConfigText = Schema.Struct({
  text: Schema.String,
  revision: Schema.NullOr(Schema.String),
});
export type PipelinesConfigText = typeof PipelinesConfigText.Type;

export const PipelinesSaveConfigTextInput = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(MAX_PIPELINES_CONFIG_CHARS)),
  /** The revision the editor started from; a save over a newer one is refused. */
  expectedRevision: Schema.NullOr(Schema.String),
});
export type PipelinesSaveConfigTextInput = typeof PipelinesSaveConfigTextInput.Type;

export const PipelinesSaveConfigTextResult = Schema.Struct({
  saved: Schema.Boolean,
  /** The file after the call: what was saved, or what is there instead when `saved` is false. */
  current: PipelinesConfigText,
});
export type PipelinesSaveConfigTextResult = typeof PipelinesSaveConfigTextResult.Type;

export class PipelineError extends Schema.TaggedError<PipelineError>()("PipelineError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** Prompt suffixes from the config file; absent/null fields append no rule. */
export interface PipelineStageSuffixes {
  readonly stageSuffix?: string | null | undefined;
  readonly autoStageSuffix?: string | null | undefined;
}

export function renderPipelineStagePrompt(
  prompt: string,
  input: string,
  stageId?: PipelineStageId,
  auto?: boolean,
  suffixes?: PipelineStageSuffixes,
): string {
  const fill = (text: string) =>
    text.replaceAll("{input}", input).replaceAll("{stageId}", stageId ?? "");
  const body = prompt.replaceAll("{input}", input);
  const rule = fill(suffixes?.stageSuffix ?? "");
  const autoRule = auto === true ? fill(suffixes?.autoStageSuffix ?? "") : "";
  return `${body}\n${rule}${autoRule}`;
}

/** The verifier turn sent after a stage reports DONE on a stage with verifyPrompt. */
export function renderPipelineVerifyPrompt(
  stageName: string,
  stageId: PipelineStageId,
  verifyPrompt: string,
  input: string,
): string {
  return (
    `Verify the "${stageName}" stage of this pipeline, which just reported DONE. ` +
    "Read .pipeline-reports/ (especially the stage's own report and any earlier ones) and the " +
    `diff this stage produced. Acceptance criteria: ${verifyPrompt.replaceAll("{input}", input)}\n\n` +
    `Append your verdict to .pipeline-reports/${stageId}.verify.md. End your final reply with ` +
    "exactly one of these lines:\n`PIPELINE: VERIFIED` (the stage meets the criteria)\n" +
    "`PIPELINE: REJECTED: <what is missing or wrong>`"
  );
}

/**
 * Sent when an auto pipeline's stage turn ends without a verdict line, up to
 * the pipeline's maxContinuations: like a /goal, the runtime keeps the thread
 * going instead of stopping on a quiet turn.
 */
export function renderPipelineContinuationPrompt(stageName: string): string {
  return (
    `The previous turn ended without a verdict, so the "${stageName}" stage is not finished. ` +
    "Continue where you left off: don't repeat work that already took effect, finish what " +
    "remains (running tests, builds and checks in the foreground), and end your final reply " +
    "with exactly one of these lines:\n`PIPELINE: DONE`\n`PIPELINE: FAILED: <why>`\n" +
    "`PIPELINE: WAITING: <what you're waiting for, and who or what must act first>` (only if a " +
    "person or something outside this session must act first)"
  );
}

export const PipelineVerdict = Schema.Literals([
  "done",
  "failed",
  "waiting",
  "verified",
  "rejected",
]);
export type PipelineVerdict = typeof PipelineVerdict.Type;

export interface PipelineVerdictReading {
  readonly verdict: PipelineVerdict;
  /** The text after `FAILED:` / `REJECTED:` / `WAITING:`, empty for DONE / VERIFIED. */
  readonly detail: string;
}

const VERDICT_LINE = /PIPELINE:[\s*_`]*(DONE|FAILED|WAITING|VERIFIED|REJECTED)\b[ \t]*:?([^\n]*)/gi;

/**
 * The verdict a stage left in its final reply: the last `PIPELINE: …` line,
 * so a quoted or mentioned line earlier in the reply doesn't win. Null when
 * the reply has none — a quiet turn is not a finished stage.
 */
export function pipelineVerdictOf(text: string): PipelineVerdictReading | null {
  let last: PipelineVerdictReading | null = null;
  for (const match of text.matchAll(VERDICT_LINE)) {
    const verdict = match[1]!.toLowerCase() as PipelineVerdict;
    last = { verdict, detail: (match[2] ?? "").trim().replace(/[\s*_`]+$/u, "") };
  }
  return last;
}

// RPC registration lives here, and rpc.ts plus the auth/metrics maps spread it in.
// One seam line per upstream file keeps rebases onto upstream conflict-free.
export const PIPELINE_WS_METHODS = {
  pipelinesSubscribe: "pipelines.subscribe",
  pipelinesEnsureConfigFile: "pipelines.ensureConfigFile",
  pipelinesGetConfigText: "pipelines.getConfigText",
  pipelinesSaveConfigText: "pipelines.saveConfigText",
  pipelinesStartStage: "pipelines.startStage",
  pipelinesRecordStage: "pipelines.recordStage",
  pipelinesLeave: "pipelines.leave",
  pipelinesSetAutomation: "pipelines.setAutomation",
  pipelinesStopRun: "pipelines.stopRun",
  pipelinesResumeRun: "pipelines.resumeRun",
} as const;

const WsPipelinesSubscribeRpc = Rpc.make(PIPELINE_WS_METHODS.pipelinesSubscribe, {
  payload: PipelinesSubscribeInput,
  success: PipelinesSnapshot,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsPipelinesEnsureConfigFileRpc = Rpc.make(PIPELINE_WS_METHODS.pipelinesEnsureConfigFile, {
  payload: PipelinesEnsureConfigFileInput,
  success: PipelinesEnsureConfigFileResult,
  error: Schema.Union([PipelineError, EnvironmentAuthorizationError]),
});

const WsPipelinesGetConfigTextRpc = Rpc.make(PIPELINE_WS_METHODS.pipelinesGetConfigText, {
  payload: PipelinesGetConfigTextInput,
  success: PipelinesConfigText,
  error: Schema.Union([PipelineError, EnvironmentAuthorizationError]),
});

const WsPipelinesSaveConfigTextRpc = Rpc.make(PIPELINE_WS_METHODS.pipelinesSaveConfigText, {
  payload: PipelinesSaveConfigTextInput,
  success: PipelinesSaveConfigTextResult,
  error: Schema.Union([PipelineError, EnvironmentAuthorizationError]),
});

const WsPipelinesStartStageRpc = Rpc.make(PIPELINE_WS_METHODS.pipelinesStartStage, {
  payload: PipelinesStartStageInput,
  success: ThreadPipelineState,
  error: Schema.Union([PipelineError, EnvironmentAuthorizationError]),
});

const WsPipelinesRecordStageRpc = Rpc.make(PIPELINE_WS_METHODS.pipelinesRecordStage, {
  payload: PipelinesRecordStageInput,
  success: ThreadPipelineState,
  error: Schema.Union([PipelineError, EnvironmentAuthorizationError]),
});

const WsPipelinesLeaveRpc = Rpc.make(PIPELINE_WS_METHODS.pipelinesLeave, {
  payload: PipelinesLeaveInput,
  error: Schema.Union([PipelineError, EnvironmentAuthorizationError]),
});

const WsPipelinesSetAutomationRpc = Rpc.make(PIPELINE_WS_METHODS.pipelinesSetAutomation, {
  payload: PipelinesSetAutomationInput,
  success: ThreadPipelineState,
  error: Schema.Union([PipelineError, EnvironmentAuthorizationError]),
});

const WsPipelinesStopRunRpc = Rpc.make(PIPELINE_WS_METHODS.pipelinesStopRun, {
  payload: PipelinesStopRunInput,
  success: PipelineRunState,
  error: Schema.Union([PipelineError, EnvironmentAuthorizationError]),
});

const WsPipelinesResumeRunRpc = Rpc.make(PIPELINE_WS_METHODS.pipelinesResumeRun, {
  payload: PipelinesResumeRunInput,
  success: PipelineRunState,
  error: Schema.Union([PipelineError, EnvironmentAuthorizationError]),
});

export const pipelineWsRpcs = [
  WsPipelinesSubscribeRpc,
  WsPipelinesEnsureConfigFileRpc,
  WsPipelinesGetConfigTextRpc,
  WsPipelinesSaveConfigTextRpc,
  WsPipelinesStartStageRpc,
  WsPipelinesRecordStageRpc,
  WsPipelinesLeaveRpc,
  WsPipelinesSetAutomationRpc,
  WsPipelinesStopRunRpc,
  WsPipelinesResumeRunRpc,
] as const;

// Writes the starter pipelines.yaml into the server's home, as keybinding edits do.
export const PIPELINE_CLIENT_GUARDED_RPC_SCOPES = {
  [PIPELINE_WS_METHODS.pipelinesEnsureConfigFile]: AuthSettingsWriteScope,
  [PIPELINE_WS_METHODS.pipelinesSaveConfigText]: AuthSettingsWriteScope,
  [PIPELINE_WS_METHODS.pipelinesStartStage]: AuthOrchestrationOperateScope,
  [PIPELINE_WS_METHODS.pipelinesRecordStage]: AuthOrchestrationOperateScope,
  [PIPELINE_WS_METHODS.pipelinesLeave]: AuthOrchestrationOperateScope,
  [PIPELINE_WS_METHODS.pipelinesSetAutomation]: AuthOrchestrationOperateScope,
  [PIPELINE_WS_METHODS.pipelinesStopRun]: AuthOrchestrationOperateScope,
  [PIPELINE_WS_METHODS.pipelinesResumeRun]: AuthOrchestrationOperateScope,
} as const;

export const PIPELINE_RPC_REQUIRED_SCOPES = {
  [PIPELINE_WS_METHODS.pipelinesSubscribe]: AuthOrchestrationReadScope,
  [PIPELINE_WS_METHODS.pipelinesGetConfigText]: AuthOrchestrationReadScope,
} as const;

export const PIPELINE_RPC_AGGREGATES = {
  [PIPELINE_WS_METHODS.pipelinesSubscribe]: "pipelines",
  [PIPELINE_WS_METHODS.pipelinesEnsureConfigFile]: "pipelines",
  [PIPELINE_WS_METHODS.pipelinesGetConfigText]: "pipelines",
  [PIPELINE_WS_METHODS.pipelinesSaveConfigText]: "pipelines",
  [PIPELINE_WS_METHODS.pipelinesStartStage]: "pipelines",
  [PIPELINE_WS_METHODS.pipelinesRecordStage]: "pipelines",
  [PIPELINE_WS_METHODS.pipelinesLeave]: "pipelines",
  [PIPELINE_WS_METHODS.pipelinesSetAutomation]: "pipelines",
  [PIPELINE_WS_METHODS.pipelinesStopRun]: "pipelines",
  [PIPELINE_WS_METHODS.pipelinesResumeRun]: "pipelines",
} as const;
