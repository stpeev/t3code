import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { GitCommandError } from "./git.ts";

const TrimmedNonEmptyStringSchema = TrimmedNonEmptyString;

/**
 * Fork-owned VCS schemas and WS RPCs for the changes-list commit picker. `git.ts` and
 * `rpc.ts` spread these so upstream and fork entries auto-merge on syncs.
 */
export const VCS_LIST_COMMITS_MAX_CONTEXT = 200;
export const VCS_COMMIT_BODY_MAX_LENGTH = 2_000;

export const VcsListCommitsInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  /** The parent branch to compare against. Omitted means the server resolves it. */
  baseRef: Schema.optional(TrimmedNonEmptyStringSchema),
  /** How many commits to list from the parent branch, starting at the merge-base. */
  contextLimit: Schema.optional(
    PositiveInt.check(Schema.isLessThanOrEqualTo(VCS_LIST_COMMITS_MAX_CONTEXT)),
  ),
});
export type VcsListCommitsInput = typeof VcsListCommitsInput.Type;

export const VcsCommit = Schema.Struct({
  sha: TrimmedNonEmptyStringSchema,
  shortSha: TrimmedNonEmptyStringSchema,
  subject: Schema.String,
  authorName: Schema.String,
  authorEmail: Schema.optionalKey(Schema.String),
  /** ISO 8601 author date. */
  authoredAt: Schema.String,
  committerName: Schema.optionalKey(Schema.String),
  committerEmail: Schema.optionalKey(Schema.String),
  /** ISO 8601 committer date. */
  committedAt: Schema.optionalKey(Schema.String),
  /** The message after the subject line, capped at {@link VCS_COMMIT_BODY_MAX_LENGTH} characters. */
  body: Schema.optionalKey(Schema.String),
  parentShas: Schema.Array(TrimmedNonEmptyStringSchema),
  /** Not reachable from any remote-tracking ref. Always false when the repo has no remote. */
  unpushed: Schema.Boolean,
});
export type VcsCommit = typeof VcsCommit.Type;

export const VcsListCommitsResult = Schema.Struct({
  /** The parent branch the list was split against, or null when none resolved. */
  baseRef: TrimmedNonEmptyStringSchema.pipe(Schema.NullOr),
  mergeBase: TrimmedNonEmptyStringSchema.pipe(Schema.NullOr),
  hasRemote: Schema.Boolean,
  /** Commits on HEAD but not on `baseRef`, newest first. Empty when there is no base. */
  branchCommits: Schema.Array(VcsCommit),
  branchCommitsTruncated: Schema.Boolean,
  /** The merge-base and older, or HEAD's history when there is no base. */
  contextCommits: Schema.Array(VcsCommit),
  hasMoreContext: Schema.Boolean,
});
export type VcsListCommitsResult = typeof VcsListCommitsResult.Type;

/** Fork-added WS method names; `WS_METHODS` in rpc.ts spreads these. */
export const FORK_GIT_WS_METHODS = {
  vcsListCommits: "vcs.listCommits",
} as const;

const WsVcsListCommitsRpc = Rpc.make(FORK_GIT_WS_METHODS.vcsListCommits, {
  payload: VcsListCommitsInput,
  success: VcsListCommitsResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

/** Fork-added WS RPCs; `WsRpcGroup` in rpc.ts spreads these. */
export const forkGitWsRpcs = [WsVcsListCommitsRpc];
