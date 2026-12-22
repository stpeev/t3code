import {
  DEFAULT_PIPELINES_CONFIG_TEXT,
  MAX_PIPELINES,
  PipelineDefinition,
  PipelinesFileEnvelope,
} from "@t3tools/contracts";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { stringify } from "yaml";

import { fromLenientJson } from "./schemaJson.ts";

export interface PipelinesFileState {
  readonly pipelines: ReadonlyArray<PipelineDefinition>;
  readonly issues: ReadonlyArray<string>;
  /** Top-level "stageSuffix" from the file, appended to every stage prompt; null: the default. */
  readonly stageSuffix: string | null;
  /** Top-level "autoStageSuffix", appended only in auto mode; null: the default. */
  readonly autoStageSuffix: string | null;
}

const decodeFile = Schema.decodeUnknownResult(fromLenientJson(PipelinesFileEnvelope));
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
        `${options?.file ?? "pipelines.json"} must be { "pipelines": [ … ] }: ${file.failure.message}`,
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

/** Reads a `pipelines.json` file: lenient JSON, then the same checks as {@link decodePipelinesValue}. */
export function decodePipelinesFile(raw: string): PipelinesFileState {
  const file = decodeFile(raw);
  if (Result.isFailure(file)) {
    return {
      pipelines: [],
      issues: [`pipelines.json must be { "pipelines": [ … ] }: ${file.failure.message}`],
      stageSuffix: null,
      autoStageSuffix: null,
    };
  }
  return decodePipelinesValue(file.success);
}

export interface PipelinesStarterFile {
  readonly path: string;
  readonly text: string;
}

/** Builds the split YAML starter from the canonical default, so the two cannot drift. */
export function pipelinesStarterFiles(): ReadonlyArray<PipelinesStarterFile> {
  const config = JSON.parse(DEFAULT_PIPELINES_CONFIG_TEXT) as {
    readonly pipelines: ReadonlyArray<{ readonly id: string }>;
    readonly stageSuffix: string;
    readonly autoStageSuffix: string;
  };
  const files: PipelinesStarterFile[] = [
    {
      path: "pipelines.yaml",
      text: [
        "# Edit these files in your editor. !include splices YAML; !includeText splices text.",
        "stageSuffix: !includeText ./suffixes/stage.md",
        "autoStageSuffix: !includeText ./suffixes/auto.md",
        "pipelines:",
        ...config.pipelines.map((pipeline) => `  - !include ./pipelines/${pipeline.id}.yaml`),
        "",
      ].join("\n"),
    },
    { path: "suffixes/stage.md", text: config.stageSuffix },
    { path: "suffixes/auto.md", text: config.autoStageSuffix },
    ...config.pipelines.map((pipeline) => ({
      path: `pipelines/${pipeline.id}.yaml`,
      text: stringify(pipeline),
    })),
  ];
  return files;
}
