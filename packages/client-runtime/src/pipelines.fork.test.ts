import {
  EnvironmentId,
  PipelineId,
  PipelineStageId,
  ThreadId,
  type PipelinesWriteFileInput,
} from "@t3tools/contracts";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  copyPipelinesTree,
  labelThreadPipelineStage,
  PipelinesCopyReadOnlyError,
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

describe("copyPipelinesTree", () => {
  const machine = (id: string) => ({ environmentId: EnvironmentId.make(id), label: id });
  const file = (path: string, readonly = false) => ({
    path,
    readonly,
    included: true,
  });
  const list = (files: ReadonlyArray<ReturnType<typeof file>>) => ({
    root: "pipelines.yaml",
    configDir: "/config",
    homeDir: "/home",
    files,
  });

  it("preserves relative paths, reads sources once, and uses each target revision", async () => {
    const source = machine("source");
    const target = machine("target");
    const sourceFiles = [
      file("pipelines.yaml"),
      file("pipelines/one.yaml"),
      file("pipelines/draft.yaml"),
      file("suffixes/stage.md"),
    ];
    const reads: string[] = [];
    const writes: PipelinesWriteFileInput[] = [];
    const adapter: PipelinesCopyAdapter = {
      canWrite: () => true,
      listFiles: async (environmentId) =>
        list(
          environmentId === source.environmentId
            ? sourceFiles
            : [...sourceFiles, file("pipelines/target-only.yaml")],
        ),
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

    expect(writes.map((write) => write.path)).toEqual(sourceFiles.map((entry) => entry.path));
    expect(writes.map((write) => write.expectedRevision)).toEqual(
      sourceFiles.map((entry) => `target:${entry.path}`),
    );
    expect(reads.filter((entry) => entry.startsWith("source:"))).toHaveLength(sourceFiles.length);
    expect(reads.some((entry) => entry.endsWith("target-only.yaml"))).toBe(false);
    expect(report.targets[0]?.files.map((entry) => entry.status)).toEqual([
      "saved",
      "saved",
      "saved",
      "saved",
    ]);
  });

  it("reports up-to-date, changed, read-only, and failed files without stopping the tree", async () => {
    const source = machine("source");
    const target = machine("target");
    const sourceFiles = [
      file("same.yaml"),
      file("changed.yaml"),
      file("legacy.json", true),
      file("target-legacy.yaml"),
      file("write-legacy.yaml"),
      file("missing.yaml"),
    ];
    const adapter: PipelinesCopyAdapter = {
      canWrite: () => true,
      listFiles: async (environmentId) =>
        list(
          environmentId === source.environmentId
            ? sourceFiles
            : sourceFiles.map((entry) =>
                entry.path === "target-legacy.yaml" ? file(entry.path, true) : entry,
              ),
        ),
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
        if (input.path === "write-legacy.yaml") {
          throw new PipelinesCopyReadOnlyError({ message: "legacy read-only" });
        }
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
      ["legacy.json", "read-only"],
      ["target-legacy.yaml", "read-only"],
      ["write-legacy.yaml", "read-only"],
      ["missing.yaml", "failed"],
    ]);
  });

  it("marks writable files no-access without listing or writing that target", async () => {
    const source = machine("source");
    const target = machine("target");
    let targetLists = 0;
    const adapter: PipelinesCopyAdapter = {
      canWrite: (environmentId) => environmentId !== target.environmentId,
      listFiles: async (environmentId) => {
        if (environmentId === target.environmentId) targetLists++;
        return list([file("pipelines.yaml"), file("pipelines.json", true)]);
      },
      readFile: async (_environmentId, path) => ({ text: path, revision: `rev:${path}` }),
      writeFile: async () => {
        throw new Error("must not write");
      },
    };

    const report = await copyPipelinesTree(source, [target], adapter);

    expect(targetLists).toBe(0);
    expect(report.targets[0]?.files.map((entry) => entry.status)).toEqual([
      "no-access",
      "read-only",
    ]);
  });
});
