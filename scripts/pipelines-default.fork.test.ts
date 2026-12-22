// oxlint-disable effecttsgo/node-builtin-import -- Verifies generated defaults against the canonical source files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_AUTO_STAGE_SUFFIX,
  DEFAULT_PIPELINE_FILES,
  DEFAULT_STAGE_SUFFIX,
} from "../packages/contracts/src/pipelines.default.generated.ts";

const sourceDirectory = NodeURL.fileURLToPath(new URL("../pipeline-yaml/", import.meta.url));
const sourcePath = (relative: string) => NodePath.join(sourceDirectory, ...relative.split("/"));
const readSource = (relative: string) => NodeFS.readFileSync(sourcePath(relative), "utf8");

const walk = (directory = ""): Array<{ readonly path: string; readonly text: string }> =>
  NodeFS.readdirSync(sourcePath(directory), { withFileTypes: true }).flatMap((entry) => {
    const relative = directory === "" ? entry.name : `${directory}/${entry.name}`;
    if (entry.isDirectory()) return walk(relative);
    return [{ path: relative, text: readSource(relative) }];
  });

const byPath = (files: ReadonlyArray<{ readonly path: string; readonly text: string }>) =>
  Object.fromEntries(files.map((file) => [file.path, file.text]));

describe("generated pipeline defaults", () => {
  it("matches every canonical YAML source file and suffix", () => {
    expect(byPath(DEFAULT_PIPELINE_FILES)).toEqual(byPath(walk()));
    expect(readSource("suffixes/stage.md")).toBe(DEFAULT_STAGE_SUFFIX);
    expect(readSource("suffixes/auto.md")).toBe(DEFAULT_AUTO_STAGE_SUFFIX);
  });
});
