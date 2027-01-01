// oxlint-disable-next-line effecttsgo/node-builtin-import -- test setup builds temp checkouts on disk before the Effect layer builds.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- test setup builds temp checkouts on disk before the Effect layer builds.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- test setup builds temp checkouts on disk before the Effect layer builds.
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as PipelineDefinitions from "./PipelineDefinitions.fork.ts";
import { detectPipelineSourceRoot, planPipelineCopyToSource } from "./pipelineCopyToSource.fork.ts";

const layerConfig = () =>
  Layer.mergeAll(
    NodeCrypto.layer,
    Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-pipelines-copy-test-" })),
  );

const layerDefinitions = (sourceRoot: string | null) =>
  PipelineDefinitions.layerWithSourceRoot(sourceRoot).pipe(Layer.provideMerge(layerConfig()));

const tempDirs: string[] = [];

// Temp checkouts are created synchronously so the layer can wrap the whole test Effect.
const makeSourceRoot = (prefix: string) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

it.layer(NodeServices.layer)("pipelineCopyToSource", (it) => {
  it.effect("plans added, updated, unchanged, kept and deleted files", () =>
    Effect.sync(() => {
      const live = [
        { path: "pipelines.yaml", text: "root-v2" },
        { path: "pipelines/a.yaml", text: "a-v2" },
        { path: "pipelines/new.yaml", text: "new" },
      ];
      const canonical = [
        { path: "pipelines.yaml", text: "root-v1" },
        { path: "pipelines/a.yaml", text: "a-v2" },
        { path: "pipelines/old.yaml", text: "old" },
      ];
      assert.deepEqual(planPipelineCopyToSource(live, canonical, false), [
        { path: "pipelines.yaml", status: "updated", text: "root-v2" },
        { path: "pipelines/a.yaml", status: "unchanged", text: null },
        { path: "pipelines/new.yaml", status: "added", text: "new" },
        { path: "pipelines/old.yaml", status: "kept", text: null },
      ]);
      assert.deepEqual(planPipelineCopyToSource(live, canonical, true).at(-1), {
        path: "pipelines/old.yaml",
        status: "deleted",
        text: null,
      });
    }),
  );

  it.effect("detects the checkout above a nested directory and null outside one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-detect-" });
      yield* fs.makeDirectory(path.join(root, ".git"), { recursive: true });
      const nested = path.join(root, "apps", "server", "src");
      yield* fs.makeDirectory(nested, { recursive: true });
      yield* fs.makeDirectory(path.join(root, "pipeline-yaml"), { recursive: true });
      yield* fs.writeFileString(
        path.join(root, "pipeline-yaml", "pipelines.yaml"),
        "pipelines: []\n",
      );
      assert.strictEqual(yield* detectPipelineSourceRoot(nested), root);

      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-detect-outside-" });
      assert.strictEqual(yield* detectPipelineSourceRoot(outside), null);
    }),
  );

  it.effect("skips packaged assets and requires a Git checkout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-detect-packaged-" });
      const moduleDir = path.join(root, "apps", "server", "dist", "chunks");
      yield* fs.makeDirectory(moduleDir, { recursive: true });
      yield* fs.makeDirectory(path.join(root, ".git"), { recursive: true });
      for (const dir of [
        path.join(root, "pipeline-yaml"),
        path.join(root, "apps", "server", "dist", "pipeline-yaml"),
      ]) {
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.writeFileString(path.join(dir, "pipelines.yaml"), "pipelines: []\n");
      }
      assert.strictEqual(yield* detectPipelineSourceRoot(moduleDir), root);

      const installed = yield* fs.makeTempDirectoryScoped({ prefix: "t3-detect-installed-" });
      const installedAssets = path.join(installed, "dist", "pipeline-yaml");
      yield* fs.makeDirectory(installedAssets, { recursive: true });
      yield* fs.writeFileString(path.join(installedAssets, "pipelines.yaml"), "pipelines: []\n");
      assert.strictEqual(yield* detectPipelineSourceRoot(installedAssets), null);
    }),
  );

  it.effect("refuses when the server has no source checkout", () =>
    Effect.gen(function* () {
      const definitions = yield* PipelineDefinitions.PipelineDefinitions;
      assert.strictEqual(definitions.sourceRoot, null);
      const error = yield* Effect.flip(definitions.copyToSource({}));
      assert.include(error.message, "not started from a source checkout");
    }).pipe(Effect.provide(layerDefinitions(null))),
  );

  it.effect("copies the live tree into the source checkout", () => {
    const sourceRoot = NodeFS.realpathSync(makeSourceRoot("t3-copy-src-"));
    const sourceDir = NodePath.join(sourceRoot, "pipeline-yaml");
    NodeFS.mkdirSync(NodePath.join(sourceDir, "pipelines"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(sourceDir, "pipelines.yaml"), "pipelines: []\n");
    NodeFS.writeFileSync(NodePath.join(sourceDir, "pipelines", "old.yaml"), "old: true\n");
    NodeFS.writeFileSync(NodePath.join(sourceDir, "pipelines", "standard.yaml"), "stale: true\n");

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const definitions = yield* PipelineDefinitions.PipelineDefinitions;
      yield* definitions.ensureConfigFile;
      const stateDir = path.dirname(definitions.configPath);
      const liveStandard = path.join(stateDir, "pipelines", "standard.yaml");
      const edited = `${yield* fs.readFileString(liveStandard)}\n# edited live\n`;
      yield* fs.writeFileString(liveStandard, edited);

      const list = yield* definitions.listFiles();
      assert.strictEqual(list.sourceRoot, sourceRoot);

      const result = yield* definitions.copyToSource({ force: true });
      assert.strictEqual(result.status, "copied");
      assert.strictEqual(result.sourceRoot, sourceRoot);
      assert.strictEqual(result.regenerationNeeded, true);
      const byPath = new Map(result.files.map((file) => [file.path, file]));
      assert.strictEqual(byPath.get("pipelines.yaml")?.status, "updated");
      assert.strictEqual(byPath.get("pipelines/standard.yaml")?.status, "updated");
      assert.strictEqual(
        yield* fs.exists(NodePath.join(sourceDir, "pipelines", "standard.yaml.bak")),
        false,
      );
      assert.strictEqual(byPath.get("pipelines/old.yaml")?.status, "kept");
      assert.strictEqual(
        yield* fs.readFileString(NodePath.join(sourceDir, "pipelines", "standard.yaml")),
        edited,
      );
      assert.strictEqual(
        yield* fs.readFileString(NodePath.join(sourceDir, "pipelines", "old.yaml")),
        "old: true\n",
      );
    }).pipe(Effect.provide(layerDefinitions(sourceRoot)));
  });

  it.effect("refuses to overwrite uncommitted changes in the source tree", () => {
    const sourceRoot = NodeFS.realpathSync(makeSourceRoot("t3-copy-dirty-"));
    const sourceDir = NodePath.join(sourceRoot, "pipeline-yaml");
    NodeFS.mkdirSync(sourceDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(sourceDir, "pipelines.yaml"), "pipelines: []\n");
    NodeChildProcess.execFileSync("git", ["init", "-q"], { cwd: sourceRoot });
    NodeChildProcess.execFileSync("git", ["add", "pipeline-yaml"], { cwd: sourceRoot });
    NodeChildProcess.execFileSync(
      "git",
      ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "init"],
      { cwd: sourceRoot },
    );
    NodeFS.writeFileSync(NodePath.join(sourceDir, "pipelines.yaml"), "pipelines: []\n# dirty\n");

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const definitions = yield* PipelineDefinitions.PipelineDefinitions;
      yield* definitions.ensureConfigFile;
      const result = yield* definitions.copyToSource({});
      assert.strictEqual(result.status, "refused");
      assert.include(result.reason ?? "", "uncommitted changes");
      assert.strictEqual(
        yield* fs.readFileString(NodePath.join(sourceDir, "pipelines.yaml")),
        "pipelines: []\n# dirty\n",
      );
    }).pipe(Effect.provide(layerDefinitions(sourceRoot)));
  });

  it.effect("refuses when the live tree has configuration problems", () => {
    const sourceRoot = NodeFS.realpathSync(makeSourceRoot("t3-copy-issues-"));
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const definitions = yield* PipelineDefinitions.PipelineDefinitions;
      yield* definitions.ensureConfigFile;
      const stateDir = path.dirname(definitions.configPath);
      yield* fs.writeFileString(
        NodePath.join(stateDir, "pipelines.yaml"),
        "pipelines: [unclosed\n",
      );
      const result = yield* definitions.copyToSource({});
      assert.strictEqual(result.status, "refused");
      assert.isTrue(result.issues.length > 0);
    }).pipe(Effect.provide(layerDefinitions(sourceRoot)));
  });

  it.effect("deletes canonical-only files only when deleteMissing is set", () => {
    const sourceRoot = NodeFS.realpathSync(makeSourceRoot("t3-copy-delete-"));
    const sourceDir = NodePath.join(sourceRoot, "pipeline-yaml");
    NodeFS.mkdirSync(sourceDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(sourceDir, "pipelines.yaml"), "pipelines: []\n");
    NodeFS.writeFileSync(NodePath.join(sourceDir, "old.yaml"), "old: true\n");

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const definitions = yield* PipelineDefinitions.PipelineDefinitions;
      yield* definitions.ensureConfigFile;

      const kept = yield* definitions.copyToSource({ force: true });
      assert.strictEqual(kept.files.find((file) => file.path === "old.yaml")?.status, "kept");
      assert.strictEqual(yield* fs.exists(NodePath.join(sourceDir, "old.yaml")), true);

      const deleted = yield* definitions.copyToSource({ force: true, deleteMissing: true });
      assert.strictEqual(deleted.files.find((file) => file.path === "old.yaml")?.status, "deleted");
      assert.strictEqual(yield* fs.exists(NodePath.join(sourceDir, "old.yaml")), false);
    }).pipe(Effect.provide(layerDefinitions(sourceRoot)));
  });
});
