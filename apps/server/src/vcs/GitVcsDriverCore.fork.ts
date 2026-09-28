import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

/**
 * Fork-owned parts of GitVcsDriverCore: before `worktree add`, prune the stale
 * registration of a worktree whose folder was deleted outside Git, and read
 * the checkout workers config. GitVcsDriverCore yields this where the fork
 * adds the folder check.
 */
export function pruneMissingWorktreeFolderFork({
  fileSystem,
  worktreePath,
  pruneWorktrees,
  readConfigValue,
  input,
}: {
  fileSystem: FileSystem.FileSystem;
  worktreePath: string;
  pruneWorktrees: (args: { cwd: string }) => Effect.Effect<unknown>;
  readConfigValue: (cwd: string, key: string) => Effect.Effect<string | null | undefined>;
  input: { cwd: string };
}) {
  return Effect.gen(function* () {
    // A worktree folder deleted outside Git stays registered, and `worktree add`
    // refuses both its path and its branch until the stale entry is pruned.
    const worktreeFolderExists = yield* fileSystem
      .exists(worktreePath)
      .pipe(Effect.orElseSucceed(() => true));
    if (!worktreeFolderExists) {
      yield* pruneWorktrees({ cwd: input.cwd });
    }

    const checkoutWorkers = (yield* readConfigValue(input.cwd, "checkout.workers")) ?? "0";
    return checkoutWorkers;
  });
}
