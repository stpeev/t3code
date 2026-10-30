import * as Effect from "effect/Effect";
import type { GitCommandError } from "@t3tools/contracts/git";
import type * as GitVcsDriver from "./GitVcsDriver.ts";

/**
 * Fork-owned parts of GitVcsDriverCore: a worktree whose folder was deleted outside
 * Git stays registered, and `worktree add` refuses its path (no reason tag) and its
 * branch until the stale entry is pruned, so a refused add prunes and retries.
 * GitVcsDriverCore builds this where the fork wraps the worktree add.
 */
export function addWorktreeWithPruneFork({
  addWorktree,
  worktreePath,
  worktreeFolderExists,
  pruneWorktrees,
  input,
}: {
  addWorktree: Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError>;
  worktreePath: string;
  worktreeFolderExists: boolean;
  pruneWorktrees: GitVcsDriver.GitVcsDriver["Service"]["pruneWorktrees"];
  input: { cwd: string; refName: string; newRefName?: string | undefined };
}) {
  // A folder deleted outside Git stays registered, and `worktree add` refuses its
  // path (no reason tag) and its branch until the stale entry is pruned.
  return worktreeFolderExists
    ? addWorktree
    : addWorktree.pipe(
        Effect.catchIf(
          (error) =>
            error.reason === undefined ||
            error.reason === "path_already_exists" ||
            error.reason === "branch_checked_out_in_worktree",
          (error) =>
            pruneWorktrees({
              cwd: input.cwd,
              path: worktreePath,
              branch: input.newRefName ?? input.refName,
            }).pipe(
              Effect.andThen(addWorktree),
              Effect.catchIf(
                () => true,
                () => Effect.fail(error),
              ),
            ),
        ),
      );
}
