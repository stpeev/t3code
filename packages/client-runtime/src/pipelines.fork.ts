import { msg, type M } from "gt-i18n";
import * as Schema from "effect/Schema";
import type {
  EnvironmentId,
  PipelineAutomation,
  PipelineDefinition,
  PipelineId,
  PipelineStage,
  PipelineStageStatus,
  PipelinesConfigFile,
  PipelinesConfigText,
  PipelinesListFilesResult,
  PipelinesSaveConfigTextResult,
  PipelinesSnapshot,
  PipelinesWriteFileInput,
  ThreadId,
  ThreadPipelineState,
} from "@t3tools/contracts";

/** A thread's saved stage, read against the pipelines.json the server has now. */
export interface ThreadPipelineProgress {
  readonly state: ThreadPipelineState;
  /** Null once pipelines.json no longer defines the thread's pipeline. */
  readonly pipeline: PipelineDefinition | null;
  /** Null once the pipeline no longer has the thread's stage. */
  readonly stage: PipelineStage | null;
  /** 1-based place of `stage` in its pipeline. */
  readonly position: number;
  readonly next: PipelineStage | null;
}

export function resolveThreadPipelineProgress(
  snapshot: Pick<PipelinesSnapshot, "pipelines" | "threads">,
  threadId: ThreadId,
): ThreadPipelineProgress | null {
  const state = snapshot.threads.find((entry) => entry.threadId === threadId);
  if (state === undefined) return null;
  const pipeline = snapshot.pipelines.find((entry) => entry.id === state.pipelineId) ?? null;
  const index = pipeline?.stages.findIndex((entry) => entry.id === state.stageId) ?? -1;
  const stage = pipeline?.stages[index] ?? null;
  return {
    state,
    pipeline,
    stage,
    position: index + 1,
    next: stage === null ? null : (pipeline?.stages[index + 1] ?? null),
  };
}

const PIPELINE_COMMAND = /^\/pipeline(?=\s|$)\s*(\S*)\s*([\s\S]*)$/;
const PIPELINE_AUTOMATION_COMMAND =
  /^\/pipeline-automation\s+(auto|manual|true|false|on|off|1|0)\s*$/i;
const PIPELINE_AUTOMATION_ALIASES: Record<string, PipelineAutomation> = {
  auto: "auto",
  true: "auto",
  on: "auto",
  "1": "auto",
  manual: "manual",
  false: "manual",
  off: "manual",
  "0": "manual",
};

/** Reads `/pipeline-automation <auto|manual>` (true/false, on/off, 1/0 work too); null for any other prompt. */
export function planPipelineAutomationCommand(prompt: string): PipelineAutomation | null {
  const match = PIPELINE_AUTOMATION_COMMAND.exec(prompt.trim());
  return match === null ? null : (PIPELINE_AUTOMATION_ALIASES[match[1]!.toLowerCase()] ?? null);
}

export type PipelineCommandPlan =
  | {
      readonly ok: true;
      readonly pipeline: PipelineDefinition;
      readonly stage: PipelineStage;
      readonly task: string;
    }
  | { readonly ok: false; readonly message: string };

/** Reads `/pipeline <id> <task>`; null for any other prompt. A new thread has no title to fall back on. */
export function planPipelineCommand(
  input: {
    readonly prompt: string;
    readonly pipelines: ReadonlyArray<PipelineDefinition>;
    readonly newThread: boolean;
  },
  m: M,
): PipelineCommandPlan | null {
  const match = PIPELINE_COMMAND.exec(input.prompt.trim());
  if (match === null) return null;
  const pipelineId = match[1] ?? "";
  const task = (match[2] ?? "").trim();
  if (pipelineId === "")
    return { ok: false, message: m(msg("Name a pipeline: /pipeline <id> <task>")) };
  const pipeline = input.pipelines.find((entry) => entry.id === pipelineId);
  const stage = pipeline?.stages[0];
  if (pipeline === undefined || stage === undefined) {
    return {
      ok: false,
      message: m(msg`There is no pipeline "${{ id: pipelineId }}" in pipelines.json.`),
    };
  }
  if (input.newThread && task === "") {
    return {
      ok: false,
      message: m(msg`Add the task after the pipeline: /pipeline ${{ id: pipelineId }} '<task>'`),
    };
  }
  return { ok: true, pipeline, stage, task };
}

export interface PipelineStageLabels {
  /** "Develop 2/4" */
  readonly short: string;
  /** "pipeline Ticket, stage Develop, 2 of 4" */
  readonly spoken: string;
  /** Drives the chip's hue, so one pipeline's rows share a color. */
  readonly pipelineId: PipelineId;
  readonly stageName: string;
  /**
   * The stage's own `color` from pipelines.json, else the position gradient:
   * amber early, cool blues later;
   * position; null only when the stage left pipelines.json (chip falls back to
   * the pipeline hue).
   */
  readonly color: string | null;
  /** 1-based; 0 once the stage left pipelines.json. */
  readonly position: number;
  readonly stageCount: number;
  /**
   * One flag per stage in pipeline order: true when the thread was at that
   * stage, so a stage skipped by jumping ahead keeps an empty dot. The current
   * stage always counts as entered.
   */
  readonly entered: ReadonlyArray<boolean>;
  /** Where the thread is in the pipeline: running, verifying, waiting on a person, failed, done. */
  readonly status: PipelineStageStatus;
  /** The last FAILED/REJECTED/waiting detail, null while healthy. */
  readonly detail: string | null;
}

/**
 * Amber over the first quarter of the pipeline (planning reads warm), then a
 * gradual cyan -> blue -> violet drift over the rest — never green, which
 * reads as done before the pipeline is. The hue moves at every position, so
 * adjacent stages never share a color.
 */
function progressColor(position: number, stageCount: number): string {
  const t = stageCount <= 1 ? 1 : (position - 1) / (stageCount - 1);
  const hue = t < 0.25 ? 35 + t * 100 : 185 + ((t - 0.25) / 0.75) * 105;
  return `hsl(${Math.round(hue)} 70% 45%)`;
}

/** A stage pipelines.json no longer lists keeps its saved id and loses its place. */
export function labelThreadPipelineStage(progress: ThreadPipelineProgress): PipelineStageLabels {
  const { pipeline, stage, state } = progress;
  const pipelineName = pipeline?.name ?? state.pipelineId;
  const count = pipeline?.stages.length ?? 0;
  const enteredIds = new Set([...state.enteredStages, state.stageId]);
  const base = {
    pipelineId: state.pipelineId,
    stageName: stage?.name ?? state.stageId,
    color: stage === null ? null : (stage.color ?? progressColor(progress.position, count)),
    position: progress.position,
    stageCount: count,
    entered: (pipeline?.stages ?? []).map((entry) => enteredIds.has(entry.id)),
    status: state.status,
    detail: state.detail,
  };
  if (pipeline === null || stage === null) {
    return {
      ...base,
      short: state.stageId,
      spoken: `pipeline ${pipelineName}, stage ${state.stageId}, no longer in pipelines.json`,
    };
  }
  return {
    ...base,
    short: `${stage.name} ${progress.position}/${count}`,
    spoken:
      state.status === "waiting_input" && state.detail !== null
        ? `pipeline ${pipelineName}, stage ${stage.name}, waiting: ${state.detail}`
        : `pipeline ${pipelineName}, stage ${stage.name}, ${progress.position} of ${count}`,
  };
}

export type PipelinesCopyFileStatus =
  | "saved"
  | "up-to-date"
  | "changed"
  | "read-only"
  | "no-access"
  | "failed";

export interface PipelinesCopyMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export interface PipelinesCopyFileOutcome {
  readonly path: string;
  readonly status: PipelinesCopyFileStatus;
  readonly detail: string | null;
}

export interface PipelinesCopyTargetOutcome {
  readonly machine: PipelinesCopyMachine;
  readonly files: ReadonlyArray<PipelinesCopyFileOutcome>;
}

export interface PipelinesCopyReport {
  readonly source: PipelinesCopyMachine;
  readonly targets: ReadonlyArray<PipelinesCopyTargetOutcome>;
}

export interface PipelinesCopyAdapter {
  readonly canWrite: (environmentId: EnvironmentId) => boolean;
  readonly listFiles: (environmentId: EnvironmentId) => Promise<PipelinesListFilesResult>;
  readonly readFile: (environmentId: EnvironmentId, path: string) => Promise<PipelinesConfigText>;
  readonly writeFile: (
    environmentId: EnvironmentId,
    input: PipelinesWriteFileInput,
  ) => Promise<PipelinesSaveConfigTextResult>;
}

export class PipelinesCopyReadOnlyError extends Schema.TaggedError<PipelinesCopyReadOnlyError>()(
  "PipelinesCopyReadOnlyError",
  { message: Schema.String },
) {}

const isPipelinesCopyReadOnlyError = Schema.is(PipelinesCopyReadOnlyError);

const copyErrorDetail = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

interface PipelinesCopySourceFile {
  readonly file: PipelinesConfigFile;
  readonly text: string | null;
  readonly error: string | null;
}

/**
 * Copies the listed tree without flattening paths or deleting files that exist only on a target.
 * Source files are read once; every target is re-read immediately before its revision-checked write.
 */
export async function copyPipelinesTree(
  source: PipelinesCopyMachine,
  targets: ReadonlyArray<PipelinesCopyMachine>,
  adapter: PipelinesCopyAdapter,
): Promise<PipelinesCopyReport> {
  if (targets.length === 0) return { source, targets: [] };
  const sourceList = await adapter.listFiles(source.environmentId);
  const sourceFiles: PipelinesCopySourceFile[] = [];
  for (const file of sourceList.files) {
    if (file.readonly) {
      sourceFiles.push({ file, text: null, error: null });
      continue;
    }
    try {
      const current = await adapter.readFile(source.environmentId, file.path);
      if (current.revision === null) {
        throw new Error("The source file disappeared before it could be read.");
      }
      sourceFiles.push({ file, text: current.text, error: null });
    } catch (error) {
      sourceFiles.push({ file, text: null, error: copyErrorDetail(error) });
    }
  }

  const targetsOutcomes: PipelinesCopyTargetOutcome[] = [];
  for (const machine of targets) {
    const files: PipelinesCopyFileOutcome[] = [];
    const blocked = (
      sourceFile: PipelinesCopySourceFile,
      status: "no-access" | "failed",
      detail: string | null,
    ) =>
      ({
        path: sourceFile.file.path,
        status: sourceFile.file.readonly ? "read-only" : status,
        detail: sourceFile.file.readonly ? null : detail,
      }) satisfies PipelinesCopyFileOutcome;

    if (!adapter.canWrite(machine.environmentId)) {
      files.push(...sourceFiles.map((sourceFile) => blocked(sourceFile, "no-access", null)));
      targetsOutcomes.push({ machine, files });
      continue;
    }

    let targetList: PipelinesListFilesResult;
    try {
      targetList = await adapter.listFiles(machine.environmentId);
    } catch (error) {
      const detail = copyErrorDetail(error);
      files.push(...sourceFiles.map((sourceFile) => blocked(sourceFile, "failed", detail)));
      targetsOutcomes.push({ machine, files });
      continue;
    }

    for (const sourceFile of sourceFiles) {
      if (sourceFile.file.readonly) {
        files.push(blocked(sourceFile, "failed", null));
        continue;
      }
      if (sourceFile.error !== null || sourceFile.text === null) {
        files.push({
          path: sourceFile.file.path,
          status: "failed",
          detail: sourceFile.error,
        });
        continue;
      }
      if (targetList.files.some((file) => file.path === sourceFile.file.path && file.readonly)) {
        files.push({
          path: sourceFile.file.path,
          status: "read-only",
          detail: null,
        });
        continue;
      }

      try {
        const current = await adapter.readFile(machine.environmentId, sourceFile.file.path);
        if (current.revision !== null && current.text === sourceFile.text) {
          files.push({ path: sourceFile.file.path, status: "up-to-date", detail: null });
          continue;
        }
        const saved = await adapter.writeFile(machine.environmentId, {
          path: sourceFile.file.path,
          text: sourceFile.text,
          expectedRevision: current.revision,
        });
        files.push({
          path: sourceFile.file.path,
          status: saved.saved ? "saved" : "changed",
          detail: null,
        });
      } catch (error) {
        files.push({
          path: sourceFile.file.path,
          status: isPipelinesCopyReadOnlyError(error) ? "read-only" : "failed",
          detail: copyErrorDetail(error),
        });
      }
    }
    targetsOutcomes.push({ machine, files });
  }
  return { source, targets: targetsOutcomes };
}
