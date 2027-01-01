import { PipelineError } from "@t3tools/contracts/pipeline";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** One config file as read for a copy, path relative to its tree root with "/" separators. */
export interface PipelineCopySourceFile {
  readonly path: string;
  readonly text: string;
}

export type PipelineCopyPlanStatus = "added" | "updated" | "unchanged" | "kept" | "deleted";

export type PipelineCopyPlanFile =
  | {
      readonly path: string;
      readonly status: "added" | "updated";
      readonly text: string;
    }
  | {
      readonly path: string;
      readonly status: "unchanged" | "kept" | "deleted";
      readonly text: null;
    };

/**
 * Plans a copy of the live tree over the canonical tree. Files that exist only in the
 * canonical tree are kept and reported unless deleteMissing asks for their deletion.
 */
export function planPipelineCopyToSource(
  live: ReadonlyArray<PipelineCopySourceFile>,
  canonical: ReadonlyArray<PipelineCopySourceFile>,
  deleteMissing: boolean,
): ReadonlyArray<PipelineCopyPlanFile> {
  const canonicalByPath = new Map(canonical.map((file) => [file.path, file.text]));
  const livePaths = new Set(live.map((file) => file.path));
  const planned: PipelineCopyPlanFile[] = live.map((file) => {
    const current = canonicalByPath.get(file.path);
    if (current === undefined) return { path: file.path, status: "added", text: file.text };
    if (current === file.text) return { path: file.path, status: "unchanged", text: null };
    return { path: file.path, status: "updated", text: file.text };
  });
  for (const file of canonical) {
    if (livePaths.has(file.path)) continue;
    planned.push({
      path: file.path,
      status: deleteMissing ? "deleted" : "kept",
      text: null,
    });
  }
  return planned;
}

/**
 * Walks up from startDir until a Git checkout holding pipeline-yaml/pipelines.yaml is
 * found. Packaged asset directories are not checkouts; installed runtimes outside a
 * checkout return null.
 */
export const detectPipelineSourceRoot = Effect.fn("PipelineCopyToSource.detectPipelineSourceRoot")(
  function* (startDir: string) {
    return yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      let dir = startDir;
      while (true) {
        if (
          (yield* fs.exists(path.join(dir, ".git"))) &&
          (yield* fs.exists(path.join(dir, "pipeline-yaml", "pipelines.yaml")))
        ) {
          return dir;
        }
        const parent = path.dirname(dir);
        if (parent === dir) return null;
        dir = parent;
      }
    }).pipe(
      Effect.mapError(
        (cause) => new PipelineError({ message: "Could not detect the source checkout.", cause }),
      ),
    );
  },
);

/**
 * `git status --porcelain` for one pathspec. ok is false when git cannot run or the
 * directory is not a repository, so callers can refuse to overwrite unverified trees.
 */
export const gitStatusPorcelain = Effect.fn("PipelineCopyToSource.gitStatusPorcelain")(
  function* (fs: FileSystem.FileSystem, path: Path.Path, cwd: string, pathspec: string) {
    return yield* Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        ChildProcess.make("git", ["-C", cwd, "status", "--porcelain", "--", pathspec], {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
        }),
      );
      const output = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
      const exitCode = yield* child.exitCode;
      return { ok: exitCode === 0, output };
    }).pipe(
      Effect.provide(NodeChildProcessSpawner.layer),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.scoped,
    );
  },
  (effect) => effect.pipe(Effect.orElseSucceed(() => ({ ok: false, output: "" }))),
);
