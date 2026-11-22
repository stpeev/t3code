import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PipelineId, PipelineStageId } from "@t3tools/contracts/pipeline";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  labelThreadPipelineStage,
  planPipelineAutomationCommand,
  planPipelineCommand,
  resolveThreadPipelineProgress,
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

  it("keeps a thread whose stage or pipeline left pipelines.json, with no place or next stage", () => {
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

  it("leaves other prompts alone and says why it can't start a pipeline", () => {
    expect(plan("/pipelines ticket")).toBe(null);
    expect(plan("Run /pipeline ticket")).toBe(null);
    expect(plan("/pipeline")).toEqual({
      ok: false,
      message: "Name a pipeline: /pipeline <id> <task>",
    });
    expect(plan("/pipeline bugfix Fix it")).toEqual({
      ok: false,
      message: 'There is no pipeline "bugfix" in pipelines.json.',
    });
    expect(plan("/pipeline ticket", true)).toEqual({
      ok: false,
      message: "Add the task after the pipeline: /pipeline ticket <task>",
    });
  });
});
