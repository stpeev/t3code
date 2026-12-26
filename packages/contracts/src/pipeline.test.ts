import { describe, expect, it } from "vite-plus/test";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { PipelineStage, PipelineStageId } from "./pipeline.ts";
import {
  pipelineVerdictOf,
  renderPipelineContinuationPrompt,
  renderPipelineStagePrompt,
  renderPipelineVerifyPrompt,
} from "./pipeline.ts";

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
  it("names the stage, the criteria and the verdict lines", () => {
    const rendered = renderPipelineVerifyPrompt(
      "Review",
      PipelineStageId.make("review"),
      "check {input} is covered by tests",
      "the login bug",
    );
    expect(rendered).toContain('"Review"');
    expect(rendered).toContain("check the login bug is covered by tests");
    expect(rendered).toContain(".pipeline-reports/review.verify.md");
    expect(rendered).toContain("PIPELINE: VERIFIED");
    expect(rendered).toContain("PIPELINE: REJECTED: <what is missing or wrong>");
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
