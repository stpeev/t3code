import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { renderPipelineStagePrompt } from "@t3tools/contracts/pipeline";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { pipelinesStarterFiles } from "@t3tools/shared/pipelinesNode";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { stringify as toYaml } from "yaml";

import * as ServerConfig from "../config.ts";
import * as PipelineDefinitions from "./PipelineDefinitions.fork.ts";

const layerConfig = () =>
  Layer.mergeAll(
    NodeCrypto.layer,
    Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-pipelines-test-" })),
  );

const layerDefinitions = () => PipelineDefinitions.layer.pipe(Layer.provideMerge(layerConfig()));

const pipeline = (id: string, stageIds: ReadonlyArray<string> = ["plan"]) => ({
  id,
  name: `Pipeline ${id}`,
  stages: stageIds.map((stageId) => ({ id: stageId, name: stageId, prompt: `Do ${stageId}.` })),
});

const pipelineIds = (state: PipelineDefinitions.PipelineDefinitionsState) =>
  state.pipelines.map((entry) => entry.id);

it.layer(NodeServices.layer)("PipelineDefinitions", (it) => {
  it.effect("fills in every {input} and leaves other braces alone", () =>
    Effect.sync(() => {
      const rendered = renderPipelineStagePrompt(
        "Plan {input}; keep {input} and {title} as {they} are.",
        "X",
        undefined,
        false,
        { stageSuffix: "PIPELINE: DONE" },
      );
      // The stage prompt itself is unchanged; the configured rule is appended after it.
      assert.isTrue(rendered.startsWith("Plan X; keep X and {title} as {they} are.\n"));
      assert.isTrue(rendered.includes("PIPELINE: DONE"));
    }),
  );

  it.effect("has no pipelines and no problem while the file is missing", () =>
    Effect.gen(function* () {
      const definitions = yield* PipelineDefinitions.PipelineDefinitions;
      const state = yield* definitions.current;

      assert.deepEqual(state, {
        pipelines: [],
        issues: [],
        stageSuffix: null,
        autoStageSuffix: null,
        loopSuffix: null,
        loopVerifyPrompt: null,
        stageVerifyPrompt: null,
        runModes: {},
      });
    }).pipe(Effect.provide(layerDefinitions())),
  );

  it.effect("writes the starter tree and loads its pipelines", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const definitions = yield* PipelineDefinitions.PipelineDefinitions;
      const starterFiles = pipelinesStarterFiles();

      const result = yield* definitions.ensureConfigFile;
      const state = yield* definitions.current;

      assert.deepEqual(result, { path: definitions.configPath, created: true });
      // The seeded tree is exactly the canonical default, suffixes included.
      assert.deepEqual(pipelineIds(state), [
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
      ]);
      assert.deepEqual(state.issues, []);
      assert.equal(state.runModes["goal"], "owner");
      assert.equal(state.runModes["goal-direct"], "direct");
      assert.equal(state.runModes["goal-loop"], "owner");
      assert.equal(state.runModes["goal-loop-direct"], "direct");
      assert.equal(state.runModes["standard"], "direct");
      assert.equal(state.runModes["loop-direct"], "direct");
      assert.strictEqual(
        state.stageSuffix,
        starterFiles.find((file) => file.path === "pipelines/stage.md")!.text,
      );
      assert.strictEqual(
        state.autoStageSuffix,
        starterFiles.find((file) => file.path === "pipelines/auto.md")!.text,
      );
      assert.strictEqual(
        state.loopSuffix,
        starterFiles.find((file) => file.path === "pipelines/loop.md")!.text,
      );
      assert.strictEqual(
        state.loopVerifyPrompt,
        starterFiles.find((file) => file.path === "pipelines/loop-verify.md")!.text,
      );
      assert.strictEqual(
        state.stageVerifyPrompt,
        starterFiles.find((file) => file.path === "pipelines/stage-verify.md")!.text,
      );
      for (const file of starterFiles) {
        assert.strictEqual(yield* fs.readFileString(path.join(stateDir, file.path)), file.text);
      }
    }).pipe(Effect.provide(layerDefinitions())),
  );

  it.effect("leaves an existing file as it is", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const definitions = yield* PipelineDefinitions.PipelineDefinitions;
      const contents = toYaml({ pipelines: [pipeline("mine")] });
      yield* fs.writeFileString(definitions.configPath, contents);

      const result = yield* definitions.ensureConfigFile;

      assert.deepEqual(result, { path: definitions.configPath, created: false });
      assert.equal(yield* fs.readFileString(definitions.configPath), contents);
    }).pipe(Effect.provide(layerDefinitions())),
  );

  it.effect("loads pipelines.yaml with resolved includes when one exists", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(path.join(stateDir, "pipelines"), { recursive: true });
      yield* fs.writeFileString(
        path.join(stateDir, "pipelines", "mine.yaml"),
        "id: mine\nname: Mine\nstages:\n  - id: plan\n    name: Plan\n    prompt: Do {input}.\n",
      );
      yield* fs.writeFileString(path.join(stateDir, "pipelines", "rule.md"), "RULE for {stageId}");
      yield* fs.writeFileString(
        path.join(stateDir, "pipelines.yaml"),
        [
          "stageSuffix: !includeText ./pipelines/rule.md",
          "pipelines:",
          "  - !include ./pipelines/mine.yaml",
          "",
        ].join("\n"),
      );

      const definitions = yield* PipelineDefinitions.PipelineDefinitions.pipe(
        Effect.provide(PipelineDefinitions.layer),
      );
      const state = yield* definitions.current;

      assert.strictEqual(path.basename(definitions.configPath), "pipelines.yaml");
      assert.deepEqual(state.issues, []);
      assert.deepEqual(pipelineIds(state), ["mine"]);
      assert.strictEqual(state.stageSuffix, "RULE for {stageId}");
    }).pipe(Effect.provide(layerConfig())),
  );

  it.effect("reports a pipelines.yaml it can't resolve as a problem, not a failure", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      yield* fs.writeFileString(
        path.join(stateDir, "pipelines.yaml"),
        "pipelines:\n  - !include ./missing.yaml\n",
      );

      const definitions = yield* PipelineDefinitions.PipelineDefinitions.pipe(
        Effect.provide(PipelineDefinitions.layer),
      );
      const state = yield* definitions.current;

      assert.deepEqual(state.pipelines, []);
      assert.lengthOf(state.issues, 1);
      assert.match(state.issues[0] ?? "", /^Could not read .*missing\.yaml: /);
    }).pipe(Effect.provide(layerConfig())),
  );

  it.effect("ignores an old JSON config and seeds YAML without touching it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const legacyPath = path.join(stateDir, "pipelines.json");
      const contents = JSON.stringify({ pipelines: [pipeline("legacy")] });
      yield* fs.writeFileString(legacyPath, contents);

      const definitions = yield* PipelineDefinitions.PipelineDefinitions.pipe(
        Effect.provide(PipelineDefinitions.layer),
      );
      assert.deepEqual(yield* definitions.current, {
        pipelines: [],
        issues: [],
        stageSuffix: null,
        autoStageSuffix: null,
        loopSuffix: null,
        loopVerifyPrompt: null,
        stageVerifyPrompt: null,
        runModes: {},
      });
      assert.deepEqual((yield* definitions.listFiles()).files, []);
      const readError = yield* Effect.flip(definitions.readFile({ path: "pipelines.json" }));
      assert.match(readError.message, /Not a pipelines config file/);

      const ensured = yield* definitions.ensureConfigFile;
      assert.isTrue(ensured.created);
      assert.isTrue(yield* fs.exists(path.join(stateDir, "pipelines.yaml")));
      assert.strictEqual(yield* fs.readFileString(legacyPath), contents);
    }).pipe(Effect.provide(layerConfig())),
  );

  it.effect("saves text an editor sends, valid or not, and refuses a save over a newer file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const definitions = yield* PipelineDefinitions.PipelineDefinitions;
      const valid = toYaml({ pipelines: [pipeline("mine")] });
      const staleText = "pipelines: []\n";
      const brokenText = "pipelines: [\n";

      assert.deepEqual(yield* definitions.readConfigText, { text: "", revision: null });

      const first = yield* definitions.saveConfigText({ text: valid, expectedRevision: null });
      assert.isTrue(first.saved);
      assert.equal(yield* fs.readFileString(definitions.configPath), valid);
      assert.deepEqual(yield* definitions.readConfigText, first.current);
      assert.deepEqual(pipelineIds(yield* definitions.current), ["mine"]);

      // Another machine's edit lands first, so this editor's revision is stale.
      yield* fs.writeFileString(definitions.configPath, staleText);
      const stale = yield* definitions.saveConfigText({
        text: "mine",
        expectedRevision: first.current.revision,
      });
      assert.isFalse(stale.saved);
      assert.equal(stale.current.text, staleText);
      assert.equal(yield* fs.readFileString(definitions.configPath), staleText);

      const broken = yield* definitions.saveConfigText({
        text: brokenText,
        expectedRevision: stale.current.revision,
      });
      assert.isTrue(broken.saved);
      assert.equal(yield* fs.readFileString(definitions.configPath), brokenText);
      assert.lengthOf((yield* definitions.current).issues, 1);
    }).pipe(Effect.provide(layerDefinitions())),
  );

  it.effect("lists every config file and marks the ones the root includes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(path.join(stateDir, "pipelines"), { recursive: true });
      yield* fs.writeFileString(
        path.join(stateDir, "pipelines.yaml"),
        [
          "stageSuffix: !includeText ./rule.md",
          "pipelines:",
          "  - !include ./pipelines/mine.yaml",
          "",
        ].join("\n"),
      );
      yield* fs.writeFileString(path.join(stateDir, "rule.md"), "RULE for {stageId}");
      yield* fs.writeFileString(
        path.join(stateDir, "pipelines", "mine.yaml"),
        "id: mine\nname: Mine\nstages:\n  - id: plan\n    name: Plan\n    prompt: Do {input}.\n",
      );
      yield* fs.writeFileString(
        path.join(stateDir, "pipelines", "draft.yaml"),
        "id: draft\nname: Draft\nstages: []\n",
      );
      yield* fs.writeFileString(path.join(stateDir, "notes.txt"), "not a config file");

      const definitions = yield* PipelineDefinitions.PipelineDefinitions.pipe(
        Effect.provide(PipelineDefinitions.layer),
      );
      const listed = yield* definitions.listFiles();

      assert.strictEqual(listed.root, "pipelines.yaml");
      assert.deepEqual(listed.files, [
        { path: "pipelines.yaml", included: true },
        { path: "pipelines/draft.yaml", included: false },
        { path: "pipelines/mine.yaml", included: true },
        { path: "rule.md", included: true },
      ]);
    }).pipe(Effect.provide(layerConfig())),
  );

  it.effect("reads one config file and refuses paths outside the config directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(path.join(stateDir, "pipelines"), { recursive: true });
      yield* fs.writeFileString(
        path.join(stateDir, "pipelines.yaml"),
        "pipelines:\n  - !include ./pipelines/mine.yaml\n",
      );
      yield* fs.writeFileString(
        path.join(stateDir, "pipelines", "mine.yaml"),
        "id: mine\nname: Mine\nstages: []\n",
      );

      const definitions = yield* PipelineDefinitions.PipelineDefinitions.pipe(
        Effect.provide(PipelineDefinitions.layer),
      );

      const found = yield* definitions.readFile({ path: "pipelines/mine.yaml" });
      assert.isTrue(found.revision !== null);
      assert.isTrue(found.text.includes("id: mine"));

      assert.deepEqual(yield* definitions.readFile({ path: "pipelines/nope.yaml" }), {
        text: "",
        revision: null,
      });

      const escaped = yield* Effect.flip(definitions.readFile({ path: "../outside.yaml" }));
      assert.match(escaped.message, /outside the pipelines config directory/);
    }).pipe(Effect.provide(layerConfig())),
  );

  it.effect("writes a config file only over the revision it was read at", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      yield* fs.writeFileString(path.join(stateDir, "pipelines.yaml"), "pipelines: []\n");

      const definitions = yield* PipelineDefinitions.PipelineDefinitions.pipe(
        Effect.provide(PipelineDefinitions.layer),
      );

      const created = yield* definitions.writeFile({
        path: "pipelines/new.yaml",
        text: "id: new\n",
        expectedRevision: null,
      });
      assert.isTrue(created.saved);
      assert.strictEqual(
        yield* fs.readFileString(path.join(stateDir, "pipelines", "new.yaml")),
        "id: new\n",
      );

      const stale = yield* definitions.writeFile({
        path: "pipelines/new.yaml",
        text: "id: newer\n",
        expectedRevision: null,
      });
      assert.isFalse(stale.saved);

      const current = yield* definitions.readFile({ path: "pipelines/new.yaml" });
      const rewritten = yield* definitions.writeFile({
        path: "pipelines/new.yaml",
        text: "id: newer\n",
        expectedRevision: current.revision,
      });
      assert.isTrue(rewritten.saved);

      const escaped = yield* Effect.flip(
        definitions.writeFile({ path: "../escape.yaml", text: "x", expectedRevision: null }),
      );
      assert.match(escaped.message, /outside the pipelines config directory/);
    }).pipe(Effect.provide(layerConfig())),
  );

  it.effect("does not expose unrelated userdata files through file APIs or includes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(path.join(stateDir, "logs"), { recursive: true });
      yield* fs.makeDirectory(path.join(stateDir, "themes"), { recursive: true });
      yield* fs.makeDirectory(path.join(stateDir, "suffixes"), { recursive: true });
      yield* fs.writeFileString(path.join(stateDir, "logs", "secret.yaml"), "do not read");
      yield* fs.writeFileString(path.join(stateDir, "themes", "theme.yaml"), "do not read");
      yield* fs.writeFileString(path.join(stateDir, "suffixes", "secret.yaml"), "do not read");
      yield* fs.writeFileString(path.join(stateDir, "settings.json"), "do not read");
      yield* fs.writeFileString(path.join(stateDir, "statev2.sqlite"), "do not read");
      yield* fs.writeFileString(
        path.join(stateDir, "pipelines.yaml"),
        "stageSuffix: !includeText ./logs/secret.yaml\nautoStageSuffix: !includeText ./suffixes/secret.yaml\npipelines: []\n",
      );

      const definitions = yield* PipelineDefinitions.PipelineDefinitions.pipe(
        Effect.provide(PipelineDefinitions.layer),
      );
      const state = yield* definitions.current;
      assert.match(state.issues.join("\n"), /Refusing to include a non-pipeline file/);
      assert.isFalse(state.issues.join("\n").includes("do not read"));

      const listed = yield* definitions.listFiles();
      assert.deepEqual(
        listed.files.map((file) => file.path),
        ["pipelines.yaml"],
      );
      for (const candidate of [
        "pipelines.json",
        "logs/secret.yaml",
        "suffixes/secret.yaml",
        "themes/theme.yaml",
        "settings.json",
        "statev2.sqlite",
      ]) {
        const readError = yield* Effect.flip(definitions.readFile({ path: candidate }));
        assert.match(readError.message, /Not a pipelines config file/);
        const writeError = yield* Effect.flip(
          definitions.writeFile({ path: candidate, text: "changed", expectedRevision: null }),
        );
        assert.match(writeError.message, /Not a pipelines config file/);
      }
    }).pipe(Effect.provide(layerConfig())),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "refuses symlink escapes for reads, writes, listings, and includes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { baseDir, stateDir } = yield* ServerConfig.ServerConfig;
        const outsideFile = path.join(baseDir, "outside.yaml");
        const outsideDir = path.join(baseDir, "outside-dir");
        yield* fs.makeDirectory(outsideDir, { recursive: true });
        yield* fs.writeFileString(outsideFile, "outside secret");
        yield* fs.writeFileString(path.join(outsideDir, "secret.yaml"), "outside secret");
        yield* fs.makeDirectory(path.join(stateDir, "pipelines"), { recursive: true });
        yield* fs.symlink(outsideFile, path.join(stateDir, "pipelines", "link.yaml"));
        yield* fs.symlink(outsideDir, path.join(stateDir, "pipelines", "linked"));
        yield* fs.writeFileString(
          path.join(stateDir, "pipelines.yaml"),
          "pipelines:\n  - !include ./pipelines/link.yaml\n",
        );

        const definitions = yield* PipelineDefinitions.PipelineDefinitions.pipe(
          Effect.provide(PipelineDefinitions.layer),
        );
        assert.match((yield* definitions.current).issues.join("\n"), /outside/);
        assert.deepEqual(
          (yield* definitions.listFiles()).files.map((file) => file.path),
          ["pipelines.yaml"],
        );
        const readError = yield* Effect.flip(definitions.readFile({ path: "pipelines/link.yaml" }));
        assert.match(readError.message, /outside the pipelines config directory/);
        const writeError = yield* Effect.flip(
          definitions.writeFile({
            path: "pipelines/linked/new.yaml",
            text: "changed",
            expectedRevision: null,
          }),
        );
        assert.match(writeError.message, /outside the pipelines config directory/);
        assert.strictEqual(yield* fs.readFileString(outsideFile), "outside secret");
        assert.isFalse(yield* fs.exists(path.join(outsideDir, "new.yaml")));
      }).pipe(Effect.provide(layerConfig())),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "refuses to read or save a root symlink that escapes the config directory",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { baseDir, stateDir } = yield* ServerConfig.ServerConfig;
        const outsideFile = path.join(baseDir, "outside-root.yaml");
        const outsideText =
          "pipelines:\n  - id: outside\n    name: Outside Secret\n    stages: []\n";
        yield* fs.writeFileString(outsideFile, outsideText);
        yield* fs.symlink(outsideFile, path.join(stateDir, "pipelines.yaml"));

        const definitions = yield* PipelineDefinitions.PipelineDefinitions.pipe(
          Effect.provide(PipelineDefinitions.layer),
        );
        const state = yield* definitions.current;
        assert.deepEqual(state.pipelines, []);
        assert.match(state.issues.join("\n"), /outside|Refusing/);
        const readError = yield* Effect.flip(definitions.readConfigText);
        assert.match(readError.message, /outside the pipelines config directory/);
        const saveError = yield* Effect.flip(
          definitions.saveConfigText({ text: "pipelines: []\n", expectedRevision: null }),
        );
        assert.match(saveError.message, /outside the pipelines config directory/);
        assert.strictEqual(yield* fs.readFileString(outsideFile), outsideText);
      }).pipe(Effect.provide(layerConfig())),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "rejects a dangling root symlink before writing any starter includes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { baseDir, stateDir } = yield* ServerConfig.ServerConfig;
        const outsideFile = path.join(baseDir, "missing", "outside.yaml");
        yield* fs.symlink(outsideFile, path.join(stateDir, "pipelines.yaml"));

        const definitions = yield* PipelineDefinitions.PipelineDefinitions.pipe(
          Effect.provide(PipelineDefinitions.layer),
        );
        const error = yield* Effect.flip(definitions.ensureConfigFile);
        assert.match(error.message, /Could not create the pipelines YAML files/);
        assert.isFalse(yield* fs.exists(path.join(stateDir, "pipelines", "standard.yaml")));
        assert.isFalse(yield* fs.exists(path.join(stateDir, "pipelines", "stage.md")));
        assert.isFalse(yield* fs.exists(outsideFile));
      }).pipe(Effect.provide(layerConfig())),
  );
});
