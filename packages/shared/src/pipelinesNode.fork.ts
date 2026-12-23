// oxlint-disable effecttsgo/node-builtin-import -- Synchronous starter loading is shared by the server and one-shot installer.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { PIPELINE_DEFAULTS_DIRECTORY, type PipelinesStarterFile } from "./pipelines.fork.ts";

const readStarterFiles = (sourceDirectory: string): ReadonlyArray<PipelinesStarterFile> => {
  const sourcePath = (relative: string) => NodePath.join(sourceDirectory, ...relative.split("/"));
  const readSource = (relative: string) => NodeFS.readFileSync(sourcePath(relative), "utf8");

  const walk = (directory = ""): PipelinesStarterFile[] =>
    NodeFS.readdirSync(sourcePath(directory), { withFileTypes: true }).flatMap((entry) => {
      const relative = directory === "" ? entry.name : `${directory}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        throw new Error(`Pipeline source symlinks are not allowed: ${relative}`);
      }
      if (entry.isDirectory()) return walk(relative);
      if (!/\.(?:yaml|yml|md)$/.test(entry.name)) {
        throw new Error(`Unsupported pipeline source file: ${relative}`);
      }
      return [{ path: relative, text: readSource(relative) }];
    });

  const comparePaths = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
  const root = readSource("pipelines.yaml");
  const includedPaths = [...root.matchAll(/!include(?:Text)?\s+(\.[^\s]+)/g)].map((match) =>
    match[1]!.replace(/^\.\//, ""),
  );
  const files = walk();
  const byPath = new Map(files.map((file) => [file.path, file]));
  const orderedPaths = [
    "pipelines.yaml",
    ...includedPaths,
    ...files
      .map((file) => file.path)
      .filter((path) => !includedPaths.includes(path))
      .sort(comparePaths),
  ];
  return [...new Set(orderedPaths)].map((path) => {
    const file = byPath.get(path);
    if (file === undefined) throw new Error(`Pipeline include does not exist: ${path}`);
    return file;
  });
};

// Packaged modules sit beside their assets; source checkouts find the repo root by walking up.
const findDefaultsDirectory = (moduleDirectory: string) => {
  let current = NodePath.resolve(moduleDirectory);
  while (true) {
    const candidate = NodePath.join(current, PIPELINE_DEFAULTS_DIRECTORY);
    if (NodeFS.existsSync(NodePath.join(candidate, "pipelines.yaml"))) return candidate;
    const parent = NodePath.dirname(current);
    if (parent === current) {
      throw new Error(
        `Could not locate ${PIPELINE_DEFAULTS_DIRECTORY}/pipelines.yaml from ${moduleDirectory}.`,
      );
    }
    current = parent;
  }
};

export function pipelinesStarterFiles(options?: { readonly moduleDirectory?: string }) {
  return readStarterFiles(findDefaultsDirectory(options?.moduleDirectory ?? import.meta.dirname));
}
