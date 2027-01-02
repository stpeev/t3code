import { pipelinesStarterFiles } from "@t3tools/shared/pipelinesNode";
import { decodePipelinesValue } from "@t3tools/shared/pipelines";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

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
    "stageSuffix: !includeText ./pipelines/stage.md",
    "autoStageSuffix: !includeText ./pipelines/auto.md",
    "loopSuffix: !includeText ./pipelines/loop.md",
    "loopVerifyPrompt: !includeText ./pipelines/loop-verify.md",
    "pipelines:",
    "  - !include ./pipelines/standard.yaml",
    "  - !include ./pipelines/goal.yaml",
    "",
  ].join("\n"),
  "/cfg/pipelines/stage.md": "Pipeline rule: report progress for {stageId}.",
  "/cfg/pipelines/auto.md": "Auto stages may push.",
  "/cfg/pipelines/loop.md": "Loop cycle {cycle} of {maxCycles}: {input}.",
  "/cfg/pipelines/loop-verify.md": "Verify cycle {cycle}: {input}.",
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
    assert.strictEqual(state.loopSuffix, "Loop cycle {cycle} of {maxCycles}: {input}.");
    assert.strictEqual(state.loopVerifyPrompt, "Verify cycle {cycle}: {input}.");
  }),
);

it.effect("splices an included sequence into the containing sequence", () =>
  Effect.gen(function* () {
    const value = yield* parseYamlWithIncludes({
      text: "stages:\n  - !include ./stages.yaml\n  - id: done\n",
      dir: "/cfg",
      host: host({
        "/cfg/stages.yaml": "- id: plan\n- id: test\n",
      }),
    });

    assert.deepEqual(value, {
      stages: [{ id: "plan" }, { id: "test" }, { id: "done" }],
    });
  }),
);

it.effect("selects one property with structured !include", () =>
  Effect.gen(function* () {
    const value = yield* parseYamlWithIncludes({
      text: "stages:\n  - !include { file: ./plan.yaml, select: stages }\n  - id: implement\n",
      dir: "/cfg",
      host: host({
        "/cfg/plan.yaml": [
          "id: standard-plan",
          "name: Standard plan",
          "stages:",
          "  - id: plan",
          "  - id: design-review",
          "",
        ].join("\n"),
      }),
    });

    assert.deepEqual(value, {
      stages: [{ id: "plan" }, { id: "design-review" }, { id: "implement" }],
    });
  }),
);

it.effect("projects selected properties with structured !include", () =>
  Effect.gen(function* () {
    const value = yield* parseYamlWithIncludes({
      text: "value: !include { file: ./plan.yaml, properties: [id, stages] }\n",
      dir: "/cfg",
      host: host({
        "/cfg/plan.yaml": [
          "id: standard-plan",
          "name: Standard plan",
          "automation: manual",
          "stages:",
          "  - id: plan",
          "",
        ].join("\n"),
      }),
    });

    assert.deepEqual(value, {
      value: { id: "standard-plan", stages: [{ id: "plan" }] },
    });
  }),
);

it.effect("accepts a structured include without a selector", () =>
  Effect.gen(function* () {
    const value = yield* parseYamlWithIncludes({
      text: "value: !include { file: ./plan.yaml }\n",
      dir: "/cfg",
      host: host({ "/cfg/plan.yaml": "id: plan\nname: Plan\n" }),
    });

    assert.deepEqual(value, { value: { id: "plan", name: "Plan" } });
  }),
);

it.effect("validates structured include options and selected properties", () =>
  Effect.gen(function* () {
    const cases = [
      {
        text: "value: !include { file: ./plan.yaml, select: missing }\n",
        files: { "/cfg/plan.yaml": "id: plan\n" },
        message: 'property "missing"',
      },
      {
        text: "value: !include { file: ./plan.yaml, properties: [id, missing] }\n",
        files: { "/cfg/plan.yaml": "id: plan\n" },
        message: "missing",
      },
      {
        text: "value: !include { file: ./plan.yaml, select: id, properties: [id] }\n",
        files: { "/cfg/plan.yaml": "id: plan\n" },
        message: "mutually exclusive",
      },
      {
        text: "value: !include { file: ./plan.yaml, properties: [] }\n",
        files: { "/cfg/plan.yaml": "id: plan\n" },
        message: "non-empty array",
      },
      {
        text: "value: !include { file: ./plan.yaml, unknown: true }\n",
        files: { "/cfg/plan.yaml": "id: plan\n" },
        message: "unknown option",
      },
    ];

    for (const testCase of cases) {
      const result = yield* Effect.result(
        parseYamlWithIncludes({
          text: testCase.text,
          dir: "/cfg",
          host: host(testCase.files),
        }),
      );
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.isTrue(result.failure.message.includes(testCase.message));
      }
    }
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

it.effect("reassembles the canonical YAML source tree", () =>
  Effect.gen(function* () {
    const split = Object.fromEntries(
      pipelinesStarterFiles().map((file) => [`/cfg/${file.path}`, file.text]),
    );
    const localSource = split["/cfg/pipelines/standard-local.yaml"]!;
    const standardSource = split["/cfg/pipelines/standard.yaml"]!;
    const directSource = split["/cfg/pipelines/goal-direct.yaml"]!;
    const goalSource = split["/cfg/pipelines/goal.yaml"]!;
    assert.isTrue(localSource.includes("file: ./standard-plan.yaml"));
    assert.isTrue(standardSource.includes("file: ./standard-local.yaml"));
    assert.isFalse(directSource.includes("runMode:"));
    assert.isTrue(directSource.includes("file: ./goal.yaml"));
    assert.isTrue(goalSource.includes("runMode: owner"));
    const value = yield* parseYamlWithIncludes({
      text: split["/cfg/pipelines.yaml"]!,
      dir: "/cfg",
      file: "/cfg/pipelines.yaml",
      host: host(split),
    });

    const state = decodePipelinesValue(value);
    assert.deepEqual(state.issues, []);
    assert.deepEqual(
      state.pipelines.map((pipeline) => pipeline.id),
      [
        "standard",
        "standard-local",
        "standard-plan",
        "goal",
        "goal-direct",
        "goal-loop",
        "goal-loop-direct",
        "epic",
        "epic-story",
        "loop",
        "loop-direct",
      ],
    );
    const planPipeline = state.pipelines.find((pipeline) => pipeline.id === "standard-plan")!;
    const standard = state.pipelines.find((pipeline) => pipeline.id === "standard")!;
    const local = state.pipelines.find((pipeline) => pipeline.id === "standard-local")!;
    const goal = state.pipelines.find((pipeline) => pipeline.id === "goal")!;
    const direct = state.pipelines.find((pipeline) => pipeline.id === "goal-direct")!;
    const goalLoop = state.pipelines.find((pipeline) => pipeline.id === "goal-loop")!;
    const goalLoopDirect = state.pipelines.find((pipeline) => pipeline.id === "goal-loop-direct")!;
    const epicStory = state.pipelines.find((pipeline) => pipeline.id === "epic-story")!;
    const loopOwner = state.pipelines.find((pipeline) => pipeline.id === "loop")!;
    const loopDirect = state.pipelines.find((pipeline) => pipeline.id === "loop-direct")!;
    const planStageIds = ["plan", "create-worktree", "challenge-design", "design-review"];
    const sharedStageIds = [...planStageIds, "in-progress", "code-review", "test", "local-done"];
    assert.deepEqual(
      planPipeline.stages.map((stage) => stage.id),
      planStageIds,
    );
    assert.deepEqual(
      standard.stages.map((stage) => stage.id),
      [
        ...sharedStageIds,
        "pr",
        "testing-done",
        "screenshots",
        "babysit-pr",
        "ready-to-merge",
        "followups",
        "done",
      ],
    );
    assert.deepEqual(
      local.stages.map((stage) => stage.id),
      sharedStageIds,
    );
    assert.deepEqual(standard.stages.slice(0, planStageIds.length), planPipeline.stages);
    assert.deepEqual(local.stages.slice(0, planStageIds.length), planPipeline.stages);
    assert.deepEqual(standard.stages.slice(0, sharedStageIds.length), local.stages);
    assert.deepEqual(direct.stages, goal.stages);
    assert.deepEqual(goalLoopDirect.stages, goalLoop.stages);
    assert.isTrue(goalLoop.stages.every((stage) => stage.verifyPrompt === undefined));

    const createWorktree = planPipeline.stages[1]!;
    const challenge = planPipeline.stages[2]!;
    const implement = local.stages.find((stage) => stage.id === "in-progress")!;
    const localTest = local.stages.find((stage) => stage.id === "test")!;
    const epicTest = epicStory.stages.find((stage) => stage.id === "test")!;
    const ready = epicStory.stages.find((stage) => stage.id === "ready")!;
    const report = epicStory.stages.find((stage) => stage.id === "report")!;
    const epicDone = epicStory.stages.find((stage) => stage.id === "done")!;
    assert.include(createWorktree.prompt, ".pipeline-reports/plan.md");
    assert.include(challenge.prompt, ".pipeline-reports/create-worktree.md");
    assert.include(implement.prompt, "Implement that spec");
    assert.isFalse(implement.prompt.includes("Implement ."));
    assert.include(localTest.prompt, "independent review of the final diff");
    assert.include(epicTest.prompt, "independent review of the final diff");
    assert.include(goal.stages[0]!.verifyPrompt ?? "", "current cycle task");
    assert.equal(ready.approval, true);
    assert.isUndefined(report.approval);
    assert.include(report.prompt, "preceding approval gate authorizes");
    assert.include(epicDone.prompt, "keep the existing PR watch active");
    assert.include(loopDirect.stages[0]!.prompt, "target run continues independently");
    assert.include(loopDirect.stages[0]!.prompt, 'default "goal-loop-direct"');
    assert.include(loopOwner.stages[0]!.prompt, "asynchronous run is an external wait");
    assert.include(loopOwner.stages[0]!.prompt, 'default "goal-loop"');
    assert.include(loopOwner.stages[1]!.prompt, "`failed`");

    assert.equal(state.runModes["goal"], "owner");
    assert.equal(state.runModes["goal-direct"], "direct");
    assert.equal(state.runModes["goal-loop"], "owner");
    assert.equal(state.runModes["goal-loop-direct"], "direct");
    assert.equal(state.runModes["standard"], "direct");
    assert.equal(state.runModes["loop-direct"], "direct");
    assert.strictEqual(state.stageSuffix, split["/cfg/pipelines/stage.md"]);
    assert.strictEqual(state.autoStageSuffix, split["/cfg/pipelines/auto.md"]);
    assert.strictEqual(state.loopSuffix, split["/cfg/pipelines/loop.md"]);
    assert.strictEqual(state.loopVerifyPrompt, split["/cfg/pipelines/loop-verify.md"]);
    assert.strictEqual(state.stageVerifyPrompt, split["/cfg/pipelines/stage-verify.md"]);
    assert.isFalse(state.stageVerifyPrompt!.endsWith("\n"));
    assert.include(state.stageVerifyPrompt ?? "", "PIPELINE: VERIFIED");
    assert.include(state.stageVerifyPrompt ?? "", ".pipeline-reports/{stageId}.verify.md");
    assert.include(state.stageSuffix ?? "", "assigned work");
    assert.include(state.loopSuffix ?? "", "overrides any broader stage or goal wording");
    assert.include(
      state.loopVerifyPrompt ?? "",
      "when the pipeline calls for one, pull request state",
    );
  }),
);
