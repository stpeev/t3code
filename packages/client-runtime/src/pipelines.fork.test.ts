import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PipelineId,
  PipelineRunId,
  type PipelineRunState,
  PipelineStageId,
} from "@t3tools/contracts/pipeline";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PipelinesWriteFileInput } from "@t3tools/contracts/pipelineFiles.fork";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  copyPipelinesTree,
  isPipelineRunLive,
  isPipelineRunPaused,
  labelThreadPipelineStage,
  pipelineRunCycleLabel,
  pipelineRunPipelineName,
  pipelineRunStatusLabel,
  pipelineRunTotalsLabel,
  pipelineRunWaitingLabel,
  planPipelineAutomationCommand,
  planPipelineCommand,
  resolveThreadPipelineProgress,
  type PipelinesCopyAdapter,
} from "./pipelines.fork.ts";

const threadId = ThreadId.make("thread-1");
const stage = (id: string, name: string, color?: string) => ({
  id: PipelineStageId.make(id),
  name,
  prompt: `${name} {input}.`,
  ...(color === undefined ? {} : { color }),
});
const ticket = {
  id: PipelineId.make("ticket"),
  name: "Ticket",
  stages: [
    stage("plan", "Plan"),
    stage("develop", "Develop", "#0ea5e9"),
    stage("review", "Review"),
  ],
};
const savedAt = (pipelineId: string, stageId: string, entered: ReadonlyArray<string> = []) => ({
  pipelines: [ticket],
  threads: [
    {
      threadId,
      pipelineId: PipelineId.make(pipelineId),
      stageId: PipelineStageId.make(stageId),
      input: "Fix the login bug",
      enteredStages: entered.map((id) => PipelineStageId.make(id)),
      status: "running" as const,
      detail: null,
      history: [],
      continuations: 0,
      childThreadId: null,
      updatedAt: "2026-10-29T00:00:00.000Z",
    },
  ],
});

describe("resolveThreadPipelineProgress", () => {
  it("places the thread's stage in its pipeline and names the stage after it", () => {
    const develop = resolveThreadPipelineProgress(savedAt("ticket", "develop"), threadId);
    const review = resolveThreadPipelineProgress(savedAt("ticket", "review"), threadId);

    expect([develop?.position, develop?.next?.id]).toEqual([2, "review"]);
    expect([review?.position, review?.next]).toEqual([3, null]);
    expect(develop && labelThreadPipelineStage(develop)).toEqual({
      short: "Develop 2/3",
      spoken: "pipeline Ticket, stage Develop, 2 of 3",
      pipelineId: "ticket",
      stageName: "Develop",
      color: "#0ea5e9",
      position: 2,
      stageCount: 3,
      // The current stage counts as entered even when enteredStages is empty.
      entered: [false, true, false],
      status: "running",
      detail: null,
      execution: "thread",
      childThreadId: null,
    });
    // No explicit color: amber first, then the cyan-blue-violet drift.
    expect(
      labelThreadPipelineStage(resolveThreadPipelineProgress(savedAt("ticket", "plan"), threadId)!)
        .color,
    ).toBe("hsl(35 70% 45%)");
    expect(labelThreadPipelineStage(review!).color).toBe("hsl(290 70% 45%)");
  });

  it("speaks the waiting reason when a stage is waiting for a person", () => {
    const snapshot = savedAt("ticket", "develop");
    const waiting = {
      ...snapshot,
      threads: snapshot.threads.map((t) => ({
        ...t,
        status: "waiting_input" as const,
        detail: "waiting for PR #12 review",
      })),
    };
    const labels = labelThreadPipelineStage(resolveThreadPipelineProgress(waiting, threadId)!);
    expect(labels.detail).toBe("waiting for PR #12 review");
    expect(labels.spoken).toBe(
      "pipeline Ticket, stage Develop, waiting: waiting for PR #12 review",
    );
    expect(resolveThreadPipelineProgress(savedAt("ticket", "plan"), ThreadId.make("other"))).toBe(
      null,
    );
  });

  it("marks only the stages the thread entered, so a skipped stage stays empty", () => {
    const jumped = labelThreadPipelineStage(
      resolveThreadPipelineProgress(savedAt("ticket", "review", ["review"]), threadId)!,
    );
    expect(jumped.entered).toEqual([false, false, true]);

    const revisited = labelThreadPipelineStage(
      resolveThreadPipelineProgress(savedAt("ticket", "review", ["plan", "review"]), threadId)!,
    );
    expect(revisited.entered).toEqual([true, false, true]);
  });

  it("keeps a thread whose stage or pipeline left pipelines.yaml, with no place or next stage", () => {
    for (const [pipelineId, stageId] of [
      ["ticket", "deploy"],
      ["bugfix", "plan"],
    ] as const) {
      const progress = resolveThreadPipelineProgress(savedAt(pipelineId, stageId), threadId);

      expect([progress?.stage, progress?.next]).toEqual([null, null]);
      expect(progress && labelThreadPipelineStage(progress).short).toBe(stageId);
    }
  });
});

describe("planPipelineAutomationCommand", () => {
  it("reads auto and manual, case-insensitively, and leaves other prompts alone", () => {
    expect(planPipelineAutomationCommand("/pipeline-automation auto")).toBe("auto");
    expect(planPipelineAutomationCommand("  /pipeline-automation MANUAL  ")).toBe("manual");
    expect(planPipelineAutomationCommand("/pipeline-automation true")).toBe("auto");
    expect(planPipelineAutomationCommand("/pipeline-automation ON")).toBe("auto");
    expect(planPipelineAutomationCommand("/pipeline-automation 1")).toBe("auto");
    expect(planPipelineAutomationCommand("/pipeline-automation false")).toBe("manual");
    expect(planPipelineAutomationCommand("/pipeline-automation Off")).toBe("manual");
    expect(planPipelineAutomationCommand("/pipeline-automation 0")).toBe("manual");
    expect(planPipelineAutomationCommand("/pipeline-automation")).toBe(null);
    expect(planPipelineAutomationCommand("/pipeline-automation sometimes")).toBe(null);
    expect(planPipelineAutomationCommand("/pipeline ticket do it")).toBe(null);
    expect(planPipelineAutomationCommand("/pipeline-automation auto extra")).toBe(null);
  });
});

describe("planPipelineCommand", () => {
  const plan = (prompt: string, newThread = false) =>
    planPipelineCommand({ prompt, pipelines: [ticket], newThread }, mSource);

  it("reads the pipeline and the task, keeping the task's own lines", () => {
    expect(plan("/pipeline ticket Fix the login bug")).toMatchObject({
      ok: true,
      stage: { id: "plan" },
      task: "Fix the login bug",
    });
    expect(plan("  /pipeline ticket\nFix it\n\nwith details  ")).toMatchObject({
      task: "Fix it\n\nwith details",
    });
    expect(plan("/pipeline ticket")).toMatchObject({ ok: true, task: "" });
  });

  it("accepts loop-direct as a pipeline id", () => {
    const loopDirect = { ...ticket, id: PipelineId.make("loop-direct"), name: "Loop direct" };
    expect(
      planPipelineCommand(
        { prompt: "/pipeline loop-direct research this", pipelines: [loopDirect], newThread: true },
        mSource,
      ),
    ).toMatchObject({ ok: true, pipeline: { id: "loop-direct" }, task: "research this" });
  });

  it("leaves other prompts alone and says why it can't start a pipeline", () => {
    expect(plan("/pipelines ticket")).toBe(null);
    expect(plan("Run /pipeline ticket")).toBe(null);
    expect(plan("/pipeline")).toEqual({
      ok: false,
      message: "Name a pipeline: /pipeline <id> <task>",
    });
    expect(plan("/pipeline bugfix Fix it")).toEqual({
      ok: false,
      message: 'There is no pipeline "bugfix" in pipelines.yaml.',
    });
    expect(plan("/pipeline ticket", true)).toEqual({
      ok: false,
      message: "Add the task after the pipeline: /pipeline ticket '<task>'",
    });
  });
});

describe("copyPipelinesTree", () => {
  const machine = (id: string) => ({ environmentId: EnvironmentId.make(id), label: id });
  const file = (path: string) => ({ path, included: true });
  const list = (files: ReadonlyArray<ReturnType<typeof file>>) => ({
    root: "pipelines.yaml",
    configDir: "/config",
    homeDir: "/home",
    sourceRoot: null,
    files,
  });

  it("preserves relative paths, reads sources once, and uses each target revision", async () => {
    const source = machine("source");
    const target = machine("target");
    const sourceFiles = [
      file("pipelines.yaml"),
      file("pipelines/one.yaml"),
      file("pipelines/draft.yaml"),
      file("pipelines/stage.md"),
    ];
    const lists: string[] = [];
    const reads: string[] = [];
    const writes: PipelinesWriteFileInput[] = [];
    const adapter: PipelinesCopyAdapter = {
      canWrite: () => true,
      listFiles: async (environmentId) => {
        lists.push(environmentId);
        return list(sourceFiles);
      },
      readFile: async (environmentId, path) => {
        reads.push(`${environmentId}:${path}`);
        return {
          text: environmentId === source.environmentId ? `source:${path}` : `target:${path}`,
          revision: `${environmentId}:${path}`,
        };
      },
      writeFile: async (_environmentId, input) => {
        writes.push(input);
        return { saved: true, current: { text: input.text, revision: "new" } };
      },
    };

    const report = await copyPipelinesTree(source, [target], adapter);

    expect(lists).toEqual([source.environmentId]);
    expect(writes.map((write) => write.path)).toEqual(sourceFiles.map((entry) => entry.path));
    expect(writes.map((write) => write.expectedRevision)).toEqual(
      sourceFiles.map((entry) => `target:${entry.path}`),
    );
    expect(reads.filter((entry) => entry.startsWith("source:"))).toHaveLength(sourceFiles.length);
    expect(report.targets[0]?.files.map((entry) => entry.status)).toEqual([
      "saved",
      "saved",
      "saved",
      "saved",
    ]);
  });

  it("reports up-to-date, changed, and failed files without stopping the tree", async () => {
    const source = machine("source");
    const target = machine("target");
    const sourceFiles = [
      file("same.yaml"),
      file("changed.yaml"),
      file("write-failure.yaml"),
      file("missing.yaml"),
    ];
    const adapter: PipelinesCopyAdapter = {
      canWrite: () => true,
      listFiles: async () => list(sourceFiles),
      readFile: async (environmentId, path) => {
        if (environmentId === source.environmentId && path === "missing.yaml") {
          throw new Error("source read failed");
        }
        return {
          text:
            path === "same.yaml"
              ? "same"
              : `${environmentId === source.environmentId ? "source" : "target"}:${path}`,
          revision: `revision:${path}`,
        };
      },
      writeFile: async (_environmentId, input) => {
        if (input.path === "write-failure.yaml") throw new Error("write failed");
        return {
          saved: input.path !== "changed.yaml",
          current: { text: input.text, revision: "new" },
        };
      },
    };

    const report = await copyPipelinesTree(source, [target], adapter);

    expect(report.targets[0]?.files.map((entry) => [entry.path, entry.status])).toEqual([
      ["same.yaml", "up-to-date"],
      ["changed.yaml", "changed"],
      ["write-failure.yaml", "failed"],
      ["missing.yaml", "failed"],
    ]);
  });

  it("marks files no-access without reading or writing the target", async () => {
    const source = machine("source");
    const target = machine("target");
    let targetReads = 0;
    const adapter: PipelinesCopyAdapter = {
      canWrite: (environmentId) => environmentId !== target.environmentId,
      listFiles: async () => list([file("pipelines.yaml"), file("pipelines/other.yaml")]),
      readFile: async (environmentId, path) => {
        if (environmentId === target.environmentId) targetReads++;
        return { text: path, revision: `rev:${path}` };
      },
      writeFile: async () => {
        throw new Error("must not write");
      },
    };

    const report = await copyPipelinesTree(source, [target], adapter);

    expect(targetReads).toBe(0);
    expect(report.targets[0]?.files.map((entry) => entry.status)).toEqual([
      "no-access",
      "no-access",
    ]);
  });
});

describe("pipeline run labels", () => {
  const run = (over: Partial<PipelineRunState> = {}): PipelineRunState => ({
    runId: PipelineRunId.make("run-1"),
    commandId: CommandId.make("cmd-1"),
    pipelineId: PipelineId.make("ticket"),
    projectId: ProjectId.make("project-1"),
    input: "Fix the login bug",
    ownerThreadId: threadId,
    ownerModelSelection: {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-sonnet-4-6",
    },
    ownerRuntimeMode: "full-access",
    ownerInteractionMode: "default",
    workspace: { type: "root" },
    cycle: 1,
    maxCycles: 3,
    status: "running",
    detail: null,
    workerThreadId: null,
    verifierThreadId: null,
    verifierReminded: false,
    waiting: null,
    holdUntil: null,
    pendingFindings: null,
    progressNote: null,
    consecutiveFailures: 0,
    consecutiveRejections: 0,
    consecutiveDone: 0,
    totals: { verified: 0, rejected: 0, failed: 0 },
    history: [],
    updatedAt: "2026-12-28T00:00:00.000Z",
    ...over,
  });

  it("labels every status", () => {
    expect(pipelineRunStatusLabel("running", mSource)).toBe("Running");
    expect(pipelineRunStatusLabel("verifying", mSource)).toBe("Verifying");
    expect(pipelineRunStatusLabel("waiting_input", mSource)).toBe("Waiting");
    expect(pipelineRunStatusLabel("waiting_limit", mSource)).toBe("Usage limit");
    expect(pipelineRunStatusLabel("done", mSource)).toBe("Done");
    expect(pipelineRunStatusLabel("failed", mSource)).toBe("Failed");
    expect(pipelineRunStatusLabel("stopped", mSource)).toBe("Stopped");
  });

  it("labels every waiting kind", () => {
    expect(pipelineRunWaitingLabel("worker", mSource)).toBe("Worker waiting");
    expect(pipelineRunWaitingLabel("approval", mSource)).toBe("Approval gate");
    expect(pipelineRunWaitingLabel("escalation", mSource)).toBe("Escalated to you");
    expect(pipelineRunWaitingLabel("rejections", mSource)).toBe("Paused after five rejections");
  });

  it("interpolates the cycle and the totals", () => {
    expect(pipelineRunCycleLabel(run({ cycle: 3, maxCycles: 10 }), mSource)).toBe("Cycle 3 of 10");
    expect(
      pipelineRunTotalsLabel(run({ totals: { verified: 2, rejected: 1, failed: 0 } }), mSource),
    ).toBe("2 verified · 1 rejected · 0 failed");
  });

  it("names the pipeline, falling back to its id", () => {
    expect(pipelineRunPipelineName(run(), [ticket])).toBe("Ticket");
    expect(pipelineRunPipelineName(run({ pipelineId: PipelineId.make("gone") }), [ticket])).toBe(
      "gone",
    );
  });

  it("marks live runs for Stop and paused runs for Resume", () => {
    for (const status of ["running", "verifying", "waiting_input", "waiting_limit"] as const) {
      expect(isPipelineRunLive(run({ status }))).toBe(true);
    }
    for (const status of ["done", "failed", "stopped"] as const) {
      expect(isPipelineRunLive(run({ status }))).toBe(false);
    }
    expect(
      isPipelineRunPaused(
        run({ waiting: { kind: "rejections", detail: "five", ownerNotified: true } }),
      ),
    ).toBe(true);
    expect(
      isPipelineRunPaused(run({ waiting: { kind: "worker", detail: "key", ownerNotified: true } })),
    ).toBe(false);
    expect(isPipelineRunPaused(run())).toBe(false);
  });
});
