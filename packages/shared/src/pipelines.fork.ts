import {
  DEFAULT_PIPELINE_FILES,
  MAX_PIPELINES,
  PipelineDefinition,
  PipelinesFileEnvelope,
} from "@t3tools/contracts";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export interface PipelinesFileState {
  readonly pipelines: ReadonlyArray<PipelineDefinition>;
  readonly issues: ReadonlyArray<string>;
  /** Top-level "stageSuffix" from the file, appended to every stage prompt; null: the default. */
  readonly stageSuffix: string | null;
  /** Top-level "autoStageSuffix", appended only in auto mode; null: the default. */
  readonly autoStageSuffix: string | null;
}

const decodeEnvelope = Schema.decodeUnknownResult(PipelinesFileEnvelope);
const decodeDefinition = Schema.decodeUnknownResult(PipelineDefinition);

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
      stageSuffix: null,
      autoStageSuffix: null,
    };
  }
  const pipelines: PipelineDefinition[] = [];
  const issues: string[] = [];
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
    const duplicateStageId = firstDuplicate(pipeline.stages.map((stage) => stage.id));
    if (pipelines.some((other) => other.id === pipeline.id)) {
      issues.push(`${label}: id "${pipeline.id}" is already used by another pipeline.`);
    } else if (duplicateStageId !== undefined) {
      issues.push(`${label} ("${pipeline.id}"): stage id "${duplicateStageId}" is used twice.`);
    } else {
      pipelines.push(pipeline);
    }
  }
  return {
    pipelines,
    issues,
    stageSuffix: file.success.stageSuffix ?? null,
    autoStageSuffix: file.success.autoStageSuffix ?? null,
  };
}

export interface PipelinesStarterFile {
  readonly path: string;
  readonly text: string;
}

/** Returns the canonical YAML source tree generated from pipeline-yaml/. */
export function pipelinesStarterFiles(): ReadonlyArray<PipelinesStarterFile> {
  return DEFAULT_PIPELINE_FILES.map((file) => ({ path: file.path, text: file.text }));
}
