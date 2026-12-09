/**
 * Fork-owned part of ChatView: a server thread whose worktree folder is gone
 * reads as non-Git; that missing folder is what the recovery control replaces.
 */
export function getWorktreeMissingFork({
  routeKind,
  activeThreadWorktreePath,
  isGitRepo,
}: {
  routeKind: string;
  activeThreadWorktreePath: string | null;
  isGitRepo: boolean;
}) {
  // A worktree is always a Git checkout, so one that reads as non-Git has lost its folder.
  const worktreeMissing = routeKind === "server" && activeThreadWorktreePath !== null && !isGitRepo;
  return worktreeMissing;
}
