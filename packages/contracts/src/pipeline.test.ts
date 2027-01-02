import { describe, expect, it } from "vite-plus/test";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  PipelineRunState,
  PipelinesResumeRunInput,
  PipelinesSnapshot,
  PipelinesStopRunInput,
  PipelineStage,
  PipelineStageId,
} from "./pipeline.ts";

import {
  pipelineVerdictOf,
  renderPipelineContinuationPrompt,
  renderPipelineStagePrompt,
  renderPipelineVerifyPrompt,
} from "./pipeline.ts";

const decodeSnapshot = Schema.decodeUnknownResult(PipelinesSnapshot);
describe("renderPipelineStagePrompt", () => {
  const suffixes = {
    stageSuffix:
      "Reports: .pipeline-reports/{stageId}.md. PIPELINE: DONE PIPELINE: FAILED: <why> PIPELINE: WAITING: <what you're waiting for",
    autoStageSuffix:
      "auto mode autonomously already authorized the pushes and PRs this stage's prompt calls for; anything past that still needs their go-ahead. fair judgement skip it PIPELINE: DONE",
  };
  const render = (prompt: string, input: string, stageId?: PipelineStageId, auto = false) =>
    renderPipelineStagePrompt(prompt, input, stageId, auto, suffixes);

  it("replaces {input} and appends the configured verdict and reports rule", () => {
    const rendered = render("Plan {input}.", "Fix the login bug", PipelineStageId.make("plan"));
    expect(rendered.startsWith("Plan Fix the login bug.\n")).toBe(true);
    expect(rendered).toContain(".pipeline-reports/plan.md");
    expect(rendered).toContain("PIPELINE: DONE");
    expect(rendered).toContain("PIPELINE: FAILED: <why>");
    expect(rendered).toContain("PIPELINE: WAITING: <what you're waiting for");
  });

  it("replaces every {input} occurrence", () => {
    expect(render("{input} then {input}", "X")).toContain("X then X");
  });

  it("appends the configured autonomy instruction only in auto mode", () => {
    const manual = render("Plan {input}.", "X", PipelineStageId.make("plan"));
    expect(manual).not.toContain("autonomously");
    const auto = render("Plan {input}.", "X", PipelineStageId.make("plan"), true);
    expect(auto).toContain("auto mode");
    expect(auto).toContain("autonomously");
  });

  it("tells auto-mode stages that the pipeline's own pushes and PRs are already authorized", () => {
    const manual = render("/pr-push", "X", PipelineStageId.make("pr"));
    expect(manual).not.toContain("already authorized");
    const auto = render("/pr-push", "X", PipelineStageId.make("pr"), true);
    expect(auto).toContain("already authorized the pushes and PRs this stage's prompt calls for");
    expect(auto).toContain("anything past that still needs their go-ahead");
  });

  it("tells auto-mode stages to skip inapplicable steps instead of failing, never in manual mode", () => {
    const manual = render("Plan {input}.", "X", PipelineStageId.make("plan"));
    expect(manual).not.toContain("fair judgement");
    const auto = render("Plan {input}.", "X", PipelineStageId.make("plan"), true);
    expect(auto).toContain("fair judgement");
    expect(auto).toContain("skip it");
    expect(auto).toContain("PIPELINE: DONE");
  });
});

describe("renderPipelineStagePrompt suffixes", () => {
  it("uses the config's stageSuffix, filling {input} and {stageId}", () => {
    const rendered = renderPipelineStagePrompt(
      "Plan {input}.",
      "X",
      PipelineStageId.make("plan"),
      false,
      {
        stageSuffix: "CUSTOM RULE for {stageId} on {input}.",
        autoStageSuffix: null,
      },
    );
    expect(rendered).toBe("Plan X.\nCUSTOM RULE for plan on X.");
  });

  it("appends the config's autoStageSuffix only in auto mode", () => {
    const suffixes = { stageSuffix: null, autoStageSuffix: "AUTO {stageId}" };
    const manual = renderPipelineStagePrompt(
      "P.",
      "X",
      PipelineStageId.make("plan"),
      false,
      suffixes,
    );
    const auto = renderPipelineStagePrompt("P.", "X", PipelineStageId.make("plan"), true, suffixes);
    expect(manual).toBe("P.\n");
    expect(auto).toBe("P.\nAUTO plan");
  });

  it("treats an empty suffix as deliberate: nothing is appended", () => {
    const rendered = renderPipelineStagePrompt("P.", "X", PipelineStageId.make("plan"), true, {
      stageSuffix: "",
      autoStageSuffix: "",
    });
    expect(rendered).toBe("P.\n");
  });

  it("appends nothing when suffixes are absent or null", () => {
    const stageId = PipelineStageId.make("plan");
    for (const suffixes of [undefined, {}, { stageSuffix: null, autoStageSuffix: null }]) {
      expect(renderPipelineStagePrompt("P.", "X", stageId, false, suffixes)).toBe("P.\n");
      expect(renderPipelineStagePrompt("P.", "X", stageId, true, suffixes)).toBe("P.\n");
    }
    expect(renderPipelineStagePrompt("P.", "X", stageId)).toBe("P.\n");
    expect(renderPipelineStagePrompt("P.", "X", stageId, true)).toBe("P.\n");
  });
});

describe("renderPipelineVerifyPrompt", () => {
  it("fills the configured template without reprocessing placeholder-like values", () => {
    const rendered = renderPipelineVerifyPrompt(
      'Verify "{stageName}" for {input}: {verifyPrompt}\n.pipeline-reports/{stageId}.verify.md\n{unknown}',
      "Review",
      PipelineStageId.make("review"),
      "check {input} is covered by tests",
      "the {stageName} login bug",
    );
    expect(rendered).toBe(
      'Verify "Review" for the {stageName} login bug: check the {stageName} login bug is covered by tests\n' +
        ".pipeline-reports/review.verify.md\n{unknown}",
    );
  });
});

describe("renderPipelineContinuationPrompt", () => {
  it("names the unfinished stage and restates the verdict lines", () => {
    const rendered = renderPipelineContinuationPrompt("Work");
    expect(rendered).toContain('"Work" stage is not finished');
    expect(rendered).toContain("Continue where you left off");
    expect(rendered).toContain("PIPELINE: DONE");
    expect(rendered).toContain("PIPELINE: WAITING: <what you're waiting for");
  });
});

describe("pipelineVerdictOf", () => {
  it("reads the last PIPELINE: line, not an earlier mention", () => {
    expect(
      pipelineVerdictOf("I considered `PIPELINE: WAITING` but finished.\n\nPIPELINE: DONE"),
    ).toEqual({ verdict: "done", detail: "" });
  });

  it("captures the FAILED / REJECTED detail", () => {
    expect(pipelineVerdictOf("work\nPIPELINE: FAILED: tests red")).toEqual({
      verdict: "failed",
      detail: "tests red",
    });
    expect(pipelineVerdictOf("PIPELINE: REJECTED: no tests added")).toEqual({
      verdict: "rejected",
      detail: "no tests added",
    });
  });

  it("accepts VERIFIED and WAITING, and tolerates markdown around the keyword", () => {
    expect(pipelineVerdictOf("`PIPELINE: **VERIFIED**`")).toEqual({
      verdict: "verified",
      detail: "",
    });
    expect(pipelineVerdictOf("PIPELINE: WAITING")).toEqual({ verdict: "waiting", detail: "" });
    expect(pipelineVerdictOf("PIPELINE: WAITING: waiting for PR #12 review")).toEqual({
      verdict: "waiting",
      detail: "waiting for PR #12 review",
    });
  });

  it("returns null when the reply has no verdict line", () => {
    expect(pipelineVerdictOf("all done, trust me")).toBe(null);
    expect(pipelineVerdictOf("")).toBe(null);
  });
});

const decodeStageUnknown = Schema.decodeUnknownResult(PipelineStage);
const decodeStage = Schema.decodeResult(PipelineStage);

const decodeOrThrow = (result: ReturnType<typeof decodeStageUnknown>) => {
  if (Result.isFailure(result)) throw new Error(result.failure.message);
  return result.success;
};

describe("PipelineStage model field", () => {
  it("decodes an optional model slug or family prefix", () => {
    const stage = decodeOrThrow(
      decodeStage({ id: "plan", name: "Plan", prompt: "Plan.", model: "claude-haiku" }),
    );
    expect(stage.model).toBe("claude-haiku");
  });

  it("decodes without a model and strips unknown keys", () => {
    const stage = decodeOrThrow(
      decodeStageUnknown({ id: "plan", name: "Plan", prompt: "Plan.", bogus: true }),
    );
    expect(stage.model).toBeUndefined();
    expect("bogus" in stage).toBe(false);
  });

  it("rejects a model that is not a trimmed non-empty string", () => {
    expect(
      Result.isFailure(decodeStage({ id: "plan", name: "Plan", prompt: "Plan.", model: "  " })),
    ).toBe(true);
  });
});

describe("PipelineStage execution field", () => {
  it("decodes thread and sub-agent", () => {
    const thread = decodeOrThrow(
      decodeStage({ id: "plan", name: "Plan", prompt: "Plan.", execution: "thread" }),
    );
    expect(thread.execution).toBe("thread");
    const subAgent = decodeOrThrow(
      decodeStage({ id: "plan", name: "Plan", prompt: "Plan.", execution: "sub-agent" }),
    );
    expect(subAgent.execution).toBe("sub-agent");
  });

  it("decodes without execution (absent = thread default)", () => {
    const stage = decodeOrThrow(decodeStage({ id: "plan", name: "Plan", prompt: "Plan." }));
    expect(stage.execution).toBeUndefined();
  });

  it("rejects an invalid execution value", () => {
    expect(
      Result.isFailure(
        decodeStage({
          id: "plan",
          name: "Plan",
          prompt: "Plan.",
          execution: "sub-thread" as never,
        }),
      ),
    ).toBe(true);
  });
});

describe("loop run record", () => {
  const run = {
    runId: "run-1",
    commandId: "cmd-1",
    pipelineId: "standard",
    projectId: "project-1",
    input: "Fix the login bug",
    ownerThreadId: "thread-owner",
    ownerThreadTitle: "Owner thread",
    ownerModelSelection: { instanceId: "claude", model: "claude-sonnet-4-6" },
    ownerRuntimeMode: "full-access",
    ownerInteractionMode: "default",
    workspace: { type: "root" },
    cycle: 2,
    maxCycles: 100,
    status: "verifying",
    detail: null,
    workerThreadId: "thread-worker",
    verifierThreadId: "thread-verifier",
    verifierReminded: false,
    waiting: { kind: "approval", detail: "Design gate", ownerNotified: true },
    holdUntil: null,
    pendingFindings: "add tests",
    progressNote: null,
    consecutiveFailures: 0,
    consecutiveRejections: 1,
    consecutiveDone: 0,
    totals: { verified: 1, rejected: 1, failed: 0 },
    history: [
      {
        cycle: 1,
        outcome: "rejected",
        detail: "empty input unhandled",
        workerThreadId: "thread-worker-0",
        verifierThreadId: "thread-verifier-0",
        at: "2026-12-28T00:00:00.000Z",
      },
    ],
    updatedAt: "2026-12-28T00:00:00.000Z",
  };

  const decodeRun = Schema.decodeUnknownResult(PipelineRunState);

  it("decodes a record without an owner thread title (pre-field records)", () => {
    const { ownerThreadTitle: _ownerThreadTitle, ...withoutTitle } = run;
    expect(Result.isSuccess(decodeRun(withoutTitle))).toBe(true);
  });

  it("decodes a full run record", () => {
    const result = decodeRun(run);
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) {
      expect(result.success.status).toBe("verifying");
      expect(result.success.waiting?.kind).toBe("approval");
      expect(result.success.history[0]?.outcome).toBe("rejected");
      expect(result.success.workspace.type).toBe("root");
    }
  });

  it("decodes a run with null threads and no waiting state", () => {
    const result = decodeRun({
      ...run,
      workspace: { type: "worktree", path: null },
      workerThreadId: null,
      verifierThreadId: null,
      waiting: null,
      history: [],
    });
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) {
      expect(result.success.workerThreadId).toBeNull();
      expect(result.success.workspace.type).toBe("worktree");
    }
  });

  it("rejects an unknown status and an unknown cycle outcome", () => {
    expect(Result.isFailure(decodeRun({ ...run, status: "paused" }))).toBe(true);
    expect(
      Result.isFailure(
        decodeRun({
          ...run,
          history: [
            {
              cycle: 1,
              outcome: "done",
              workerThreadId: "thread-w",
              verifierThreadId: null,
              at: run.updatedAt,
            },
          ],
        }),
      ),
    ).toBe(true);
  });
});

describe("loop run snapshot compatibility", () => {
  it("defaults runs to empty for snapshots from servers without loop runs", () => {
    const input: unknown = {
      configPath: "/x/pipelines.yaml",
      pipelines: [],
      issues: [],
      threads: [],
    };
    const result = decodeSnapshot(input);
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) {
      expect(result.success.runs).toEqual([]);
    }
  });
});

describe("loop run action inputs", () => {
  const decodeStop = Schema.decodeUnknownResult(PipelinesStopRunInput);
  const decodeResume = Schema.decodeUnknownResult(PipelinesResumeRunInput);

  it("decodes a stop input with and without a reason", () => {
    expect(Result.isSuccess(decodeStop({ runId: "run-1" }))).toBe(true);
    expect(Result.isSuccess(decodeStop({ runId: "run-1", reason: "enough" }))).toBe(true);
  });

  it("refuses a stop input without a usable run id", () => {
    expect(Result.isFailure(decodeStop({}))).toBe(true);
    expect(Result.isFailure(decodeStop({ runId: "" }))).toBe(true);
    expect(Result.isFailure(decodeStop({ runId: "run-1", reason: 42 }))).toBe(true);
  });

  it("decodes a resume input and refuses a missing run id", () => {
    expect(Result.isSuccess(decodeResume({ runId: "run-1" }))).toBe(true);
    expect(Result.isFailure(decodeResume({}))).toBe(true);
  });
});
