import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg, type M } from "gt-i18n";
import type {
  PipelineAutomation,
  PipelineDefinition,
  PipelineId,
  PipelineRunState,
  PipelineRunStatus,
  PipelineStage,
  PipelineStageExecution,
  PipelineStageStatus,
  PipelinesConfigText,
  PipelinesSaveConfigTextResult,
  PipelinesSnapshot,
  ThreadPipelineState,
} from "@t3tools/contracts/pipeline";
import type {
  PipelinesConfigFile,
  PipelinesListFilesResult,
  PipelinesWriteFileInput,
} from "@t3tools/contracts/pipelineFiles.fork";

/** A thread's saved stage, read against the pipelines.yaml the server has now. */
export interface ThreadPipelineProgress {
  readonly state: ThreadPipelineState;
  /** Null once pipelines.yaml no longer defines the thread's pipeline. */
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
      message: m(msg`There is no pipeline "${{ id: pipelineId }}" in pipelines.yaml.`),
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
   * The stage's own `color` from pipelines.yaml, else the position gradient:
   * amber early, cool blues later;
   * position; null only when the stage left pipelines.yaml (chip falls back to
   * the pipeline hue).
   */
  readonly color: string | null;
  /** 1-based; 0 once the stage left pipelines.yaml. */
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
  /** The current stage's execution mode; "thread" when undeclared. */
  readonly execution: PipelineStageExecution;
  /** The child thread running the current stage, when sub-agent. */
  readonly childThreadId: ThreadId | null;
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

/** A stage pipelines.yaml no longer lists keeps its saved id and loses its place. */
export function labelThreadPipelineStage(progress: ThreadPipelineProgress): PipelineStageLabels {
  const { pipeline, stage, state } = progress;
  const pipelineName = pipeline?.name ?? state.pipelineId;
  const count = pipeline?.stages.length ?? 0;
  const enteredIds = new Set([...state.enteredStages, state.stageId]);
  const execution = stage?.execution ?? "thread";
  const base = {
    pipelineId: state.pipelineId,
    stageName: stage?.name ?? state.stageId,
    color: stage === null ? null : (stage.color ?? progressColor(progress.position, count)),
    position: progress.position,
    stageCount: count,
    entered: (pipeline?.stages ?? []).map((entry) => enteredIds.has(entry.id)),
    status: state.status,
    detail: state.detail,
    execution,
    childThreadId: state.childThreadId ?? null,
  };
  if (pipeline === null || stage === null) {
    return {
      ...base,
      short: state.stageId,
      spoken: `pipeline ${pipelineName}, stage ${state.stageId}, no longer in pipelines.yaml`,
    };
  }
  const executionSpoken = execution === "sub-agent" ? ", running as sub-agent" : "";
  return {
    ...base,
    short: `${stage.name} ${progress.position}/${count}`,
    spoken:
      state.status === "waiting_input" && state.detail !== null
        ? `pipeline ${pipelineName}, stage ${stage.name}, waiting: ${state.detail}`
        : `pipeline ${pipelineName}, stage ${stage.name}${executionSpoken}, ${progress.position} of ${count}`,
  };
}

export type PipelinesCopyFileStatus = "saved" | "up-to-date" | "changed" | "no-access" | "failed";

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
    if (!adapter.canWrite(machine.environmentId)) {
      files.push(
        ...sourceFiles.map((sourceFile) => ({
          path: sourceFile.file.path,
          status: "no-access" as const,
          detail: null,
        })),
      );
      targetsOutcomes.push({ machine, files });
      continue;
    }

    for (const sourceFile of sourceFiles) {
      if (sourceFile.error !== null || sourceFile.text === null) {
        files.push({
          path: sourceFile.file.path,
          status: "failed",
          detail: sourceFile.error,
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
          status: "failed",
          detail: copyErrorDetail(error),
        });
      }
    }
    targetsOutcomes.push({ machine, files });
  }
  return { source, targets: targetsOutcomes };
}

/** Human label for a run's status. */
export function pipelineRunStatusLabel(status: PipelineRunStatus, m: M): string {
  switch (status) {
    case "running":
      return m(msg("Running"));
    case "verifying":
      return m(msg("Verifying"));
    case "waiting_input":
      return m(msg("Waiting"));
    case "waiting_limit":
      return m(msg("Usage limit"));
    case "done":
      return m(msg("Done"));
    case "failed":
      return m(msg("Failed"));
    case "stopped":
      return m(msg("Stopped"));
  }
}

/** Human label for what a run waits on. */
export function pipelineRunWaitingLabel(
  kind: NonNullable<PipelineRunState["waiting"]>["kind"],
  m: M,
): string {
  switch (kind) {
    case "worker":
      return m(msg("Worker waiting"));
    case "approval":
      return m(msg("Approval gate"));
    case "escalation":
      return m(msg("Escalated to you"));
    case "rejections":
      return m(msg("Paused after five rejections"));
  }
}

/** "Cycle 3 of 10" for a run. */
export function pipelineRunCycleLabel(run: PipelineRunState, m: M): string {
  return m(msg`Cycle ${{ cycle: run.cycle }} of ${{ maxCycles: run.maxCycles }}`);
}

/** "2 verified · 1 rejected · 0 failed" for a run's totals. */
export function pipelineRunTotalsLabel(run: PipelineRunState, m: M): string {
  return m(
    msg`${{ verified: run.totals.verified }} verified · ${{ rejected: run.totals.rejected }} rejected · ${{ failed: run.totals.failed }} failed`,
  );
}

/** The pipeline's name for a run, falling back to its id. */
export function pipelineRunPipelineName(
  run: PipelineRunState,
  pipelines: ReadonlyArray<PipelineDefinition>,
): string {
  return pipelines.find((pipeline) => pipeline.id === run.pipelineId)?.name ?? run.pipelineId;
}

/** True while Stop applies: the run has not ended. */
export function isPipelineRunLive(run: PipelineRunState): boolean {
  return (
    run.status === "running" ||
    run.status === "verifying" ||
    run.status === "waiting_input" ||
    run.status === "waiting_limit"
  );
}

/** True while Resume applies: the run paused after five rejections. */
export function isPipelineRunPaused(run: PipelineRunState): boolean {
  return run.waiting?.kind === "rejections";
}
