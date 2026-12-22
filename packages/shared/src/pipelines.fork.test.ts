import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_AUTO_STAGE_SUFFIX,
  DEFAULT_PIPELINE_FILES,
  DEFAULT_STAGE_SUFFIX,
} from "@t3tools/contracts";
import { parse } from "yaml";

import { decodePipelinesValue, pipelinesStarterFiles } from "./pipelines.fork.ts";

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
});

describe("canonical YAML starter", () => {
  it("keeps the generated files and engine suffixes in sync with pipeline-yaml", () => {
    const byPath = new Map(DEFAULT_PIPELINE_FILES.map((file) => [file.path, file.text]));
    expect(byPath.get("suffixes/stage.md")).toBe(DEFAULT_STAGE_SUFFIX);
    expect(byPath.get("suffixes/auto.md")).toBe(DEFAULT_AUTO_STAGE_SUFFIX);
    expect(byPath.get("pipelines.yaml")).toContain("stageSuffix: !includeText ./suffixes/stage.md");
    expect(byPath.get("pipelines.yaml")).toContain("  - !include ./pipelines/standard.yaml");
  });

  it("returns the complete canonical tree from the generated YAML defaults", () => {
    const files = pipelinesStarterFiles();
    expect(files).toEqual(DEFAULT_PIPELINE_FILES);
    expect(files.map((file) => file.path)).toEqual([
      "pipelines.yaml",
      "suffixes/stage.md",
      "suffixes/auto.md",
      "pipelines/standard.yaml",
      "pipelines/goal.yaml",
      "pipelines/epic.yaml",
      "pipelines/epic-story.yaml",
    ]);
  });
});
