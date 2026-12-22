import { DEFAULT_PIPELINES_CONFIG_TEXT } from "@t3tools/contracts";
import { decodePipelinesFile, decodePipelinesValue } from "@t3tools/shared/pipelines";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { stringify as toYaml } from "yaml";

import {
  parseYamlWithIncludes,
  PipelinesIncludeError,
  type IncludeHost,
} from "./pipelinesIncludes.fork.ts";

const normalize = (path: string) => {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
};

const host = (files: Record<string, string>): IncludeHost => ({
  readFile: (path) => {
    const content = files[path];
    return content === undefined
      ? Effect.fail(new PipelinesIncludeError({ message: `cannot read ${path}` }))
      : Effect.succeed(content);
  },
  resolve: (fromDir, target) => normalize(`${fromDir}/${target}`),
  dirname: (path) => path.slice(0, path.lastIndexOf("/")) || "/",
});

const stage = (id: string, prompt: string) =>
  `  - id: ${id}\n    name: ${id}\n    prompt: ${prompt}\n    approval: false`;

const files = {
  "/cfg/pipelines.yaml": [
    "stageSuffix: !includeText ./suffixes/stage.md",
    "autoStageSuffix: !includeText ./suffixes/auto.md",
    "pipelines:",
    "  - !include ./pipelines/standard.yaml",
    "  - !include ./pipelines/goal.yaml",
    "",
  ].join("\n"),
  "/cfg/suffixes/stage.md": "Pipeline rule: report progress for {stageId}.",
  "/cfg/suffixes/auto.md": "Auto stages may push.",
  "/cfg/pipelines/standard.yaml": [
    "id: standard",
    "name: Standard",
    "automation: manual",
    "maxContinuations: 1",
    "stages:",
    stage("plan", "/plan {input}"),
    stage("done", "Summarize what changed."),
    "",
  ].join("\n"),
  "/cfg/pipelines/goal.yaml": [
    "id: goal",
    "name: Goal",
    "automation: manual",
    "maxContinuations: 1",
    "stages:",
    "  - !include ./stages/plan.yaml",
    stage("done", "Summarize the goal."),
    "",
  ].join("\n"),
  "/cfg/pipelines/stages/plan.yaml": [
    "id: plan",
    "name: Plan",
    "prompt: /goal {input}",
    "approval: false",
    "",
  ].join("\n"),
};

it.effect("resolves nested includes relative to each file, and text includes as raw strings", () =>
  Effect.gen(function* () {
    const value = yield* parseYamlWithIncludes({
      text: files["/cfg/pipelines.yaml"]!,
      dir: "/cfg",
      host: host(files),
    });

    const state = decodePipelinesValue(value);
    assert.deepEqual(state.issues, []);
    assert.deepEqual(
      state.pipelines.map((pipeline) => pipeline.id),
      ["standard", "goal"],
    );
    assert.strictEqual(state.pipelines[1]!.stages[0]!.prompt, "/goal {input}");
    assert.strictEqual(state.stageSuffix, "Pipeline rule: report progress for {stageId}.");
    assert.strictEqual(state.autoStageSuffix, "Auto stages may push.");
  }),
);

it.effect("names the file it could not read", () =>
  Effect.gen(function* () {
    const result = yield* Effect.result(
      parseYamlWithIncludes({
        text: "pipelines:\n  - !include ./missing.yaml\n",
        dir: "/cfg",
        host: host({}),
      }),
    );
    assert.isTrue(Result.isFailure(result));
    if (Result.isFailure(result)) {
      assert.isTrue(result.failure.message.includes("/cfg/missing.yaml"));
    }
  }),
);

it.effect("reports the include cycle instead of recursing", () =>
  Effect.gen(function* () {
    const cyclic = {
      "/cfg/a.yaml": "value: !include ./b.yaml\n",
      "/cfg/b.yaml": "value: !include ./a.yaml\n",
    };
    const result = yield* Effect.result(
      parseYamlWithIncludes({
        text: cyclic["/cfg/a.yaml"]!,
        dir: "/cfg",
        file: "/cfg/a.yaml",
        host: host(cyclic),
      }),
    );
    assert.isTrue(Result.isFailure(result));
    if (Result.isFailure(result)) {
      assert.isTrue(result.failure.message.includes("/cfg/a.yaml -> /cfg/b.yaml -> /cfg/a.yaml"));
      assert.isTrue(result.failure.message.includes("include cycle"));
    }
  }),
);

it.effect("allows the same file twice when it is not on the current path", () =>
  Effect.gen(function* () {
    const shared = {
      "/cfg/root.yaml": "first: !include ./shared.yaml\nsecond: !include ./shared.yaml\n",
      "/cfg/shared.yaml": "id: shared\n",
    };
    const value = yield* parseYamlWithIncludes({
      text: shared["/cfg/root.yaml"]!,
      dir: "/cfg",
      host: host(shared),
    });
    assert.deepEqual(value, { first: { id: "shared" }, second: { id: "shared" } });
  }),
);

it.effect("reassembles the shipped default after splitting it into files", () =>
  Effect.gen(function* () {
    const shipped = JSON.parse(DEFAULT_PIPELINES_CONFIG_TEXT) as {
      pipelines: ReadonlyArray<{ id: string }>;
      stageSuffix: string;
      autoStageSuffix: string;
    };
    const split: Record<string, string> = {
      "/cfg/suffixes/stage.md": shipped.stageSuffix,
      "/cfg/suffixes/auto.md": shipped.autoStageSuffix,
    };
    for (const pipeline of shipped.pipelines) {
      split[`/cfg/pipelines/${pipeline.id}.yaml`] = toYaml(pipeline);
    }
    const rootText = [
      "stageSuffix: !includeText ./suffixes/stage.md",
      "autoStageSuffix: !includeText ./suffixes/auto.md",
      "pipelines:",
      ...shipped.pipelines.map((pipeline) => `  - !include ./pipelines/${pipeline.id}.yaml`),
      "",
    ].join("\n");

    const value = yield* parseYamlWithIncludes({
      text: rootText,
      dir: "/cfg",
      file: "/cfg/pipelines.yaml",
      host: host(split),
    });

    // Splitting the 4-pipeline default into 6 files must decode to the same config.
    assert.deepEqual(
      decodePipelinesValue(value),
      decodePipelinesFile(DEFAULT_PIPELINES_CONFIG_TEXT),
    );
  }),
);
