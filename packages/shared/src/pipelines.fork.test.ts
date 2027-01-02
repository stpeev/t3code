import { describe, expect, it } from "vite-plus/test";

import { parse } from "yaml";

import { decodePipelinesValue } from "./pipelines.fork.ts";

const pipeline = (id: string, stageIds: ReadonlyArray<string> = ["plan"]) => ({
  id,
  name: `Pipeline ${id}`,
  stages: stageIds.map((stageId) => ({ id: stageId, name: stageId, prompt: `Do ${stageId}.` })),
});

const decode = (value: unknown) => decodePipelinesValue(value);
const decodeYaml = (raw: string) => decodePipelinesValue(parse(raw));
const ids = (value: unknown) => decode(value).pipelines.map((entry) => entry.id);

describe("decodePipelinesValue", () => {
  it("reads pipelines from YAML and accepts comments", () => {
    const state = decodeYaml(`# mine
pipelines:
  - id: ticket
    name: Ticket
    stages:
      - id: plan
        name: Plan
        prompt: "Plan {input}."
`);

    expect(state.pipelines.map((entry) => entry.id)).toEqual(["ticket"]);
    expect(state.issues).toEqual([]);
  });

  it("reads run modes and defaults undeclared pipelines to direct", () => {
    const state = decode({
      pipelines: [
        { ...pipeline("direct"), runMode: "direct" },
        { ...pipeline("explicit"), runMode: "owner" },
        pipeline("default"),
      ],
    });

    expect(state.issues).toEqual([]);
    expect(state.runModes).toEqual({ direct: "direct", explicit: "owner", default: "direct" });
  });

  it("skips only a pipeline with an invalid run mode", () => {
    const state = decode({
      pipelines: [{ ...pipeline("bad"), runMode: "other" }, pipeline("good")],
    });

    expect(state.pipelines.map((entry) => entry.id)).toEqual(["good"]);
    expect(state.issues).toEqual(['Pipeline 1: runMode must be "owner" or "direct".']);
    expect(state.runModes).toEqual({ good: "direct" });
  });

  it("reports a value that is not a pipelines mapping as one problem", () => {
    for (const raw of ["", "[]", "pipelines: {}"]) {
      const state = decodeYaml(raw);
      expect(state.pipelines).toEqual([]);
      expect(state.issues).toHaveLength(1);
    }
  });

  it("skips only the pipelines with a problem and names each one", () => {
    const value = {
      pipelines: [
        pipeline("ticket"),
        pipeline("Bad Id"),
        pipeline("ticket"),
        pipeline("bugfix", ["fix", "fix"]),
        { ...pipeline("empty"), stages: [] },
        pipeline("review"),
      ],
    };
    const { issues } = decode(value);

    expect(ids(value)).toEqual(["ticket", "review"]);
    expect(issues).toHaveLength(4);
    expect(issues[0]).toMatch(/^Pipeline 2: /);
    expect(issues[1]).toBe('Pipeline 3: id "ticket" is already used by another pipeline.');
    expect(issues[2]).toBe('Pipeline 4 ("bugfix"): stage id "fix" is used twice.');
    expect(issues[3]).toMatch(/^Pipeline 5: /);
  });

  it("accepts any CSS color for a stage and only rejects over-length values", () => {
    for (const color of ["#0EA5E9", "blue", "hsl(210 90% 45%)", "color(srgb 0.1 0.6 0.9)"]) {
      const state = decode({
        pipelines: [
          {
            ...pipeline("ticket"),
            stages: [{ id: "plan", name: "Plan", prompt: "Plan.", color }],
          },
        ],
      });
      expect(state.issues).toEqual([]);
      expect(state.pipelines[0]?.stages[0]?.color).toBe(color);
    }

    const tooLong = decode({
      pipelines: [
        {
          ...pipeline("ticket"),
          stages: [{ id: "plan", name: "Plan", prompt: "Plan.", color: `red ${"x".repeat(60)}` }],
        },
      ],
    });
    expect(tooLong.pipelines).toEqual([]);
    expect(tooLong.issues[0]).toMatch(/^Pipeline 1: /);
  });

  it("stops at the pipeline limit", () => {
    const names = Array.from({ length: 52 }, (_, index) => `p${index}`);
    const state = decode({ pipelines: names.map((id) => pipeline(id)) });

    expect(state.pipelines).toHaveLength(50);
    expect(state.issues).toEqual([
      "Pipeline 51 and the ones after it are skipped: the limit is 50.",
    ]);
  });

  it("reads the top-level stageSuffix/autoStageSuffix, null when absent", () => {
    const withSuffixes = decode({
      pipelines: [pipeline("a")],
      stageSuffix: "S {stageId}",
      autoStageSuffix: "A",
    });
    expect(withSuffixes.stageSuffix).toBe("S {stageId}");
    expect(withSuffixes.autoStageSuffix).toBe("A");

    const without = decode({ pipelines: [pipeline("a")] });
    expect(without.stageSuffix).toBeNull();
    expect(without.autoStageSuffix).toBeNull();
  });

  it("reads stageVerifyPrompt without inventing a fallback", () => {
    const configured = decode({ pipelines: [], stageVerifyPrompt: "Verify {stageName}" });
    expect(configured.stageVerifyPrompt).toBe("Verify {stageName}");
    expect(decode({ pipelines: [] }).stageVerifyPrompt).toBeNull();

    const invalid = decode({ pipelines: [], stageVerifyPrompt: 42 });
    expect(invalid.stageVerifyPrompt).toBeNull();
    expect(invalid.issues[0]).toMatch(/^stageVerifyPrompt must be a non-blank string: /);

    const empty = decode({ pipelines: [], stageVerifyPrompt: "" });
    expect(empty.stageVerifyPrompt).toBeNull();
    expect(empty.issues[0]).toMatch(/^stageVerifyPrompt must be a non-blank string: /);

    const padded = decode({ pipelines: [], stageVerifyPrompt: "\nVerify {stageName}\n" });
    expect(padded.stageVerifyPrompt).toBe("\nVerify {stageName}\n");
    expect(padded.issues).toEqual([]);
  });
});
