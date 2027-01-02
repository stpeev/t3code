// oxlint-disable effecttsgo/node-builtin-import -- builds real packaged asset layouts on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

import { pipelinesStarterFiles } from "./pipelinesNode.fork.ts";

const writeFixture = (root: string, relative: string, text: string) => {
  const target = NodePath.join(root, ...relative.split("/"));
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, text);
};

const withTempDirectory = (run: (root: string) => void) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pipelines-node-"));
  try {
    run(root);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
};

describe("pipelinesStarterFiles", () => {
  it("reads and orders a packaged asset tree from a nested module directory", () => {
    withTempDirectory((root) => {
      const source = NodePath.join(root, "dist", "pipeline-yaml");
      writeFixture(
        source,
        "pipelines.yaml",
        [
          "stageSuffix: !includeText ./pipelines/stage.md",
          "autoStageSuffix: !includeText ./pipelines/auto.md",
          "pipelines:",
          "  - !include ./pipelines/standard.yaml",
          "",
        ].join("\n"),
      );
      writeFixture(source, "pipelines/stage.md", "stage");
      writeFixture(source, "pipelines/auto.md", "auto");
      writeFixture(source, "pipelines/standard.yaml", "standard");
      writeFixture(source, "pipelines/extra.yaml", "extra");
      const moduleDirectory = NodePath.join(root, "dist", "chunks");
      NodeFS.mkdirSync(moduleDirectory, { recursive: true });

      const files = pipelinesStarterFiles({ moduleDirectory });

      expect(files.map((file) => file.path)).toEqual([
        "pipelines.yaml",
        "pipelines/stage.md",
        "pipelines/auto.md",
        "pipelines/standard.yaml",
        "pipelines/extra.yaml",
      ]);
      expect(files.map((file) => file.text)).toEqual([
        NodeFS.readFileSync(NodePath.join(source, "pipelines.yaml"), "utf8"),
        "stage",
        "auto",
        "standard",
        "extra",
      ]);
    });
  });

  it("loads the repository canonical tree by default", () => {
    const files = pipelinesStarterFiles();
    const source = NodeURL.fileURLToPath(new URL("../../../pipeline-yaml/", import.meta.url));

    expect(files.map((file) => file.path)).toEqual([
      "pipelines.yaml",
      "pipelines/stage.md",
      "pipelines/auto.md",
      "pipelines/loop.md",
      "pipelines/loop-verify.md",
      "pipelines/stage-verify.md",
      "pipelines/standard.yaml",
      "pipelines/standard-local.yaml",
      "pipelines/standard-plan.yaml",
      "pipelines/goal.yaml",
      "pipelines/goal-direct.yaml",
      "pipelines/goal-loop.yaml",
      "pipelines/goal-loop-direct.yaml",
      "pipelines/epic.yaml",
      "pipelines/epic-story.yaml",
      "pipelines/loop.yaml",
      "pipelines/loop-direct.yaml",
    ]);
    for (const file of files) {
      expect(file.text).toBe(
        NodeFS.readFileSync(NodePath.join(source, ...file.path.split("/")), "utf8"),
      );
    }
  });
});
