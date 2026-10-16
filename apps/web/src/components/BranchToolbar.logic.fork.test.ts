import { GitCommandError } from "@t3tools/contracts/git";
import { describe, expect, it } from "vite-plus/test";
import { mSource } from "gt-react";
import { toBranchActionErrorMessage } from "./BranchToolbar.logic";

describe("toBranchActionErrorMessage", () => {
  it("shows a Git failure's detail without the operation and cwd", () => {
    const error = new GitCommandError({
      operation: "GitVcsDriver.switchRef.checkout",
      command: "git",
      cwd: "/tmp/repo",
      detail: "Commit, stash, or discard them, then switch again.",
    });

    expect(toBranchActionErrorMessage(error, mSource)).toBe(
      "Commit, stash, or discard them, then switch again.",
    );
    expect(toBranchActionErrorMessage(new Error("boom"), mSource)).toBe("boom");
  });
});
