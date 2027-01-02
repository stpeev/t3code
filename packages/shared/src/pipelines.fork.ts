import { NonBlankString } from "@t3tools/contracts/baseSchemas";
import {
  MAX_PIPELINES,
  PipelineDefinition,
  PipelinesFileEnvelope,
} from "@t3tools/contracts/pipeline";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const PIPELINE_DEFAULTS_DIRECTORY = "pipeline-yaml";

export const PipelineRunMode = Schema.Literals(["owner", "direct"]);
export type PipelineRunMode = typeof PipelineRunMode.Type;

export interface PipelinesFileState {
  readonly pipelines: ReadonlyArray<PipelineDefinition>;
  readonly issues: ReadonlyArray<string>;
  /** Fork-owned per-pipeline loop behavior; absent in YAML means "direct". */
  readonly runModes: Readonly<Record<string, PipelineRunMode>>;
  /** Top-level "stageSuffix" from the file, appended to every stage prompt; null: the default. */
  readonly stageSuffix: string | null;
  /** Top-level "autoStageSuffix", appended only in auto mode; null: the default. */
  readonly autoStageSuffix: string | null;
  /** Top-level "loopSuffix", appended to every loop cycle's stage-1 prompt; null: missing; loop runs fail fast. */
  readonly loopSuffix: string | null;
  /** Top-level "loopVerifyPrompt", the loop verifier's first message; null: missing; loop runs fail fast. */
  readonly loopVerifyPrompt: string | null;
  /** Top-level "stageVerifyPrompt" template; null: missing; stages with verifyPrompt fail rather than use a TS fallback. */
  readonly stageVerifyPrompt: string | null;
}

const decodeEnvelope = Schema.decodeUnknownResult(PipelinesFileEnvelope);
const decodeDefinition = Schema.decodeUnknownResult(PipelineDefinition);
/** Fork-owned extension of the envelope: the loop prompts live outside the upstream schema. */
const LoopPromptsFields = Schema.Struct({
  loopSuffix: Schema.optional(Schema.String),
  loopVerifyPrompt: Schema.optional(Schema.String),
});
const decodeLoopPrompts = Schema.decodeUnknownResult(LoopPromptsFields);
const StageVerifyPromptFields = Schema.Struct({
  stageVerifyPrompt: Schema.optional(NonBlankString),
});
const decodeStageVerifyPrompt = Schema.decodeUnknownResult(StageVerifyPromptFields);
const RunModeFields = Schema.Struct({ runMode: Schema.optional(PipelineRunMode) });
const decodeRunMode = Schema.decodeUnknownResult(RunModeFields);

const firstDuplicate = (values: ReadonlyArray<string>) =>
  values.find((value, index) => values.indexOf(value) !== index);

/** Checks each pipeline on its own, so a mistake skips only the pipeline it is in. */
export function decodePipelinesValue(
  value: unknown,
  options?: { readonly file?: string },
): PipelinesFileState {
  const file = decodeEnvelope(value);
  if (Result.isFailure(file)) {
    return {
      pipelines: [],
      issues: [
        `${options?.file ?? "pipelines.yaml"} must contain a pipelines list: ${file.failure.message}`,
      ],
      runModes: {},
      stageSuffix: null,
      autoStageSuffix: null,
      loopSuffix: null,
      loopVerifyPrompt: null,
      stageVerifyPrompt: null,
    };
  }
  const pipelines: PipelineDefinition[] = [];
  const issues: string[] = [];
  const runModes: Record<string, PipelineRunMode> = {};
  for (const [index, entry] of file.success.pipelines.entries()) {
    const label = `Pipeline ${index + 1}`;
    if (pipelines.length === MAX_PIPELINES) {
      issues.push(`${label} and the ones after it are skipped: the limit is ${MAX_PIPELINES}.`);
      break;
    }
    const decoded = decodeDefinition(entry);
    if (Result.isFailure(decoded)) {
      issues.push(`${label}: ${decoded.failure.message}`);
      continue;
    }
    const pipeline = decoded.success;
    const decodedRunMode = decodeRunMode(entry);
    if (Result.isFailure(decodedRunMode)) {
      issues.push(`${label}: runMode must be "owner" or "direct".`);
      continue;
    }
    const duplicateStageId = firstDuplicate(pipeline.stages.map((stage) => stage.id));
    if (pipelines.some((other) => other.id === pipeline.id)) {
      issues.push(`${label}: id "${pipeline.id}" is already used by another pipeline.`);
    } else if (duplicateStageId !== undefined) {
      issues.push(`${label} ("${pipeline.id}"): stage id "${duplicateStageId}" is used twice.`);
    } else {
      pipelines.push(pipeline);
      runModes[pipeline.id] = decodedRunMode.success.runMode ?? "direct";
    }
  }
  const loopPrompts = decodeLoopPrompts(value);
  if (Result.isFailure(loopPrompts)) {
    issues.push(`loopSuffix and loopVerifyPrompt must be strings: ${loopPrompts.failure.message}`);
  }
  const loopPromptFields = Result.isFailure(loopPrompts) ? undefined : loopPrompts.success;
  const decodedStageVerifyPrompt = decodeStageVerifyPrompt(value);
  if (Result.isFailure(decodedStageVerifyPrompt)) {
    issues.push(
      `stageVerifyPrompt must be a non-blank string: ${decodedStageVerifyPrompt.failure.message}`,
    );
  }
  const stageVerifyPromptField = Result.isFailure(decodedStageVerifyPrompt)
    ? undefined
    : decodedStageVerifyPrompt.success;
  return {
    pipelines,
    issues,
    runModes,
    stageSuffix: file.success.stageSuffix ?? null,
    autoStageSuffix: file.success.autoStageSuffix ?? null,
    loopSuffix: loopPromptFields?.loopSuffix ?? null,
    loopVerifyPrompt: loopPromptFields?.loopVerifyPrompt ?? null,
    stageVerifyPrompt: stageVerifyPromptField?.stageVerifyPrompt ?? null,
  };
}

export interface PipelinesStarterFile {
  readonly path: string;
  readonly text: string;
}
