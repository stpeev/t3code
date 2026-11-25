import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { afterAll } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import type { GitCommandError, ReviewDiffFileContentsInput } from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { pickClosestBranch } from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-git-vcs-driver-test-",
});
const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(layerServerConfig),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const makeTmpDir = (
  prefix = "git-vcs-driver-test-",
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Scope.Scope> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped({ prefix }));
  });

const writeTextFile = (
  cwd: string,
  relativePath: string,
  contents: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const filePath = pathService.join(cwd, relativePath);
    yield* fileSystem.makeDirectory(pathService.dirname(filePath), { recursive: true });
    yield* fileSystem.writeFileString(filePath, contents);
  });


const git = (
  cwd: string,
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
): Effect.Effect<string, GitCommandError, GitVcsDriver.GitVcsDriver> =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* driver.execute({
      operation: "GitVcsDriver.test.git",
      cwd,
      args,
      ...(env ? { env } : {}),
      timeoutMs: 10_000,
    });
    return result.stdout.trim();
  });

const [, gitMajor, gitMinor] =
  /(\d+)\.(\d+)/u.exec(NodeChildProcess.execFileSync("git", ["--version"], { encoding: "utf8" })) ??
  [];

const initRepoWithCommit = (
  cwd: string,
): Effect.Effect<
  { readonly initialBranch: string },
  GitCommandError | PlatformError.PlatformError,
  GitVcsDriver.GitVcsDriver | FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    // Git commits whatever already sits in cwd, so only an empty one can take the shared copy.
    const empty =
      !(yield* fileSystem.exists(cwd)) || (yield* fileSystem.readDirectory(cwd)).length === 0;
    if (empty) {
      if (!repoTemplate) {
        const template = yield* fileSystem.makeTempDirectory({
          prefix: "git-vcs-driver-template-",
        });
        yield* commitInitialRepo(template);
        repoTemplate = template;
      }
      yield* fileSystem.copy(repoTemplate, cwd);
    } else {
      yield* commitInitialRepo(cwd);
    }
    const head = yield* fileSystem.readFileString(pathService.join(cwd, ".git", "HEAD"));
    return { initialBranch: head.trim().replace(/^ref: refs\/heads\//, "") };
  });

const commitInitialRepo = (cwd: string, initArgs: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    yield* git(cwd, ["init", ...initArgs]);
    // Newer Git detaches auto-maintenance after commit; its lock file would race the template copy.
    yield* fileSystem.writeFileString(
      pathService.join(cwd, ".git", "config"),
      "[user]\n\temail = test@test.com\n\tname = Test\n[maintenance]\n\tauto = false\n",
      { flag: "a" },
    );
    yield* writeTextFile(cwd, "README.md", "# test\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-m", "initial commit"]);
  });

// Most tests start from the same one-commit repository; they copy it instead of spawning git.
let repoTemplate: string | undefined;
afterAll(() => {
  if (repoTemplate) NodeFS.rmSync(repoTemplate, { recursive: true, force: true });
});
const makeReviewDiffFileContentsInput = (
  cwd: string,
  overrides: Partial<Omit<ReviewDiffFileContentsInput, "cwd">> = {},
): ReviewDiffFileContentsInput => ({
  cwd,
  sourceKind: "working-tree",
  changeType: "change",
  baseRef: "HEAD",
  headRef: null,
  oldPath: "README.md",
  newPath: "README.md",
  ...overrides,
});

it.layer(layerTest)("GitVcsDriver fork integration", (it) => {
    it.effect("recreates a worktree whose folder was deleted outside Git", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const worktreePath = pathService.join(
          yield* makeTmpDir("git-worktrees-"),
          "deleted-worktree",
        );
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/deleted",
        });
        yield* fileSystem.remove(worktreePath, { recursive: true });

        const recreated = yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: "feature/deleted",
        });

        assert.equal(recreated.worktree.path, worktreePath);
        assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "feature/deleted");
      }),
    );
  describe("commit list", () => {
    const commitFile = (cwd: string, relativePath: string, contents: string, message: string) =>
      Effect.gen(function* () {
        yield* writeTextFile(cwd, relativePath, contents);
        yield* git(cwd, ["add", relativePath]);
        yield* git(cwd, ["commit", "-m", message]);
        return yield* git(cwd, ["rev-parse", "HEAD"]);
      });
    const subjects = (commits: ReadonlyArray<{ readonly subject: string }>) =>
      commits.map((commit) => commit.subject);

    it.effect("splits branch commits from the parent and marks the unpushed ones", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        const initialSha = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["checkout", "-b", "feature/list"]);
        yield* commitFile(cwd, "a.txt", "a\n", "pushed change");
        yield* git(cwd, ["push", "-u", "origin", "feature/list"]);
        yield* commitFile(cwd, "b.txt", "b\n", "local change");

        const result = yield* driver.listCommits({ cwd, baseRef: `origin/${initialBranch}` });

        assert.strictEqual(result.baseRef, `origin/${initialBranch}`);
        assert.strictEqual(result.mergeBase, initialSha);
        assert.isTrue(result.hasRemote);
        assert.deepStrictEqual(subjects(result.branchCommits), ["local change", "pushed change"]);
        assert.deepStrictEqual(
          result.branchCommits.map((commit) => commit.unpushed),
          [true, false],
        );
        assert.deepStrictEqual(subjects(result.contextCommits), ["initial commit"]);
        assert.isFalse(result.contextCommits[0]!.unpushed);
        assert.deepStrictEqual(result.branchCommits[1]!.parentShas, [initialSha]);
        assert.isFalse(result.hasMoreContext);
      }),
    );

    it.effect("does not mark commits as unpushed when the repository has no remote", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "feature/offline"]);
        yield* commitFile(cwd, "a.txt", "a\n", "offline change");

        const result = yield* driver.listCommits({ cwd, baseRef: initialBranch });

        assert.isFalse(result.hasRemote);
        assert.deepStrictEqual(subjects(result.branchCommits), ["offline change"]);
        assert.isFalse(result.branchCommits[0]!.unpushed);
      }),
    );

    it.effect("keeps parent commits merged into the branch out of the branch commits", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "feature/merge"]);
        yield* commitFile(cwd, "feature.txt", "feature\n", "feature change");
        yield* git(cwd, ["checkout", initialBranch]);
        yield* commitFile(cwd, "parent.txt", "parent\n", "parent change");
        yield* git(cwd, ["checkout", "feature/merge"]);
        yield* git(cwd, ["merge", "--no-edit", "-m", "merge parent", initialBranch]);

        const result = yield* driver.listCommits({ cwd, baseRef: initialBranch });

        assert.deepStrictEqual(subjects(result.branchCommits), ["merge parent", "feature change"]);
        assert.strictEqual(result.contextCommits[0]!.subject, "parent change");
      }),
    );

    it.effect("lists HEAD's history as context when no parent branch resolves", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* commitFile(cwd, "a.txt", "a\n", "second commit");

        const result = yield* driver.listCommits({ cwd });

        assert.isNull(result.baseRef);
        assert.isNull(result.mergeBase);
        assert.deepStrictEqual(result.branchCommits, []);
        assert.deepStrictEqual(subjects(result.contextCommits), [
          "second commit",
          "initial commit",
        ]);
      }),
    );

    it.effect("pages the parent branch's history by context limit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* commitFile(cwd, "a.txt", "a\n", "parent two");
        yield* commitFile(cwd, "b.txt", "b\n", "parent three");
        yield* git(cwd, ["checkout", "-b", "feature/paged"]);

        const firstPage = yield* driver.listCommits({
          cwd,
          baseRef: initialBranch,
          contextLimit: 2,
        });
        const everything = yield* driver.listCommits({
          cwd,
          baseRef: initialBranch,
          contextLimit: 3,
        });

        assert.deepStrictEqual(subjects(firstPage.contextCommits), ["parent three", "parent two"]);
        assert.isTrue(firstPage.hasMoreContext);
        assert.strictEqual(everything.contextCommits.length, 3);
        assert.isFalse(everything.hasMoreContext);
      }),
    );

    it.effect("returns an empty list before the first commit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });

        const result = yield* driver.listCommits({ cwd });

        assert.deepStrictEqual(result.contextCommits, []);
        assert.deepStrictEqual(result.branchCommits, []);
      }),
    );

    it.effect("splits at the closest branch when the parent-branch setting is on", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "fork-main"]);
        yield* commitFile(cwd, "fork.txt", "fork\n", "fork change");
        yield* git(cwd, ["checkout", "-b", "feature/stacked"]);
        yield* commitFile(cwd, "feature.txt", "feature\n", "stacked change");

        const guessed = yield* driver
          .listCommits({ cwd })
          .pipe(Effect.provide(ServerSettings.layerTest({ inferParentBranch: true })));
        const fallback = yield* driver.listCommits({ cwd });

        assert.strictEqual(guessed.baseRef, "fork-main");
        assert.deepStrictEqual(subjects(guessed.branchCommits), ["stacked change"]);
        assert.notStrictEqual(fallback.baseRef, "fork-main");
      }),
    );

    it.effect("rejects a base ref that git would read as an option", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const result = yield* driver
          .listCommits({ cwd, baseRef: "--output=x" })
          .pipe(Effect.result);

        assert.isTrue(Result.isFailure(result));
      }),
    );

    it.effect("reports the HEAD commit in local status", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });
        assert.isNull((yield* driver.statusDetailsLocal(cwd)).headSha);

        yield* initRepoWithCommit(cwd);
        const headSha = yield* git(cwd, ["rev-parse", "HEAD"]);

        assert.strictEqual((yield* driver.statusDetailsLocal(cwd)).headSha, headSha);
        assert.strictEqual((yield* driver.status({ cwd })).headSha, headSha);
      }),
    );
  });

  describe("pickClosestBranch", () => {
    it("prefers the fewest branch commits, then the fewest extra commits, then local refs", () => {
      const rows = [
        "main\t12 30",
        "fork-main\t0 6",
        "origin/fork-main\t0 7",
        "sibling\t4 6",
        "origin/fork-main-copy\t0 6",
      ].join("\n");
      assert.strictEqual(pickClosestBranch(rows, "feature", ["origin"]), "fork-main");
    });

    it("skips the branch itself, its remote copies, remote HEADs and branches containing HEAD", () => {
      const rows = [
        "feature\t0 0",
        "origin/feature\t0 2",
        "origin\t3 9",
        "child\t4 0",
        "main\t3 9",
      ].join("\n");
      assert.strictEqual(pickClosestBranch(rows, "feature", ["origin"]), "main");
      assert.isNull(pickClosestBranch("feature\t0 0\n", "feature", []));
    });
  });

  describe("commit diffs", () => {
    const commitFile = (cwd: string, relativePath: string, contents: string, message: string) =>
      Effect.gen(function* () {
        yield* writeTextFile(cwd, relativePath, contents);
        yield* git(cwd, ["add", relativePath]);
        yield* git(cwd, ["commit", "-m", message]);
        return yield* git(cwd, ["rev-parse", "HEAD"]);
      });

    it.effect("diffs a commit against its parent and nothing else", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const parentSha = yield* git(cwd, ["rev-parse", "HEAD"]);
        const sha = yield* commitFile(cwd, "README.md", "# changed\n", "change readme");
        yield* commitFile(cwd, "later.txt", "later\n", "later commit");
        yield* writeTextFile(cwd, "dirty.txt", "dirty\n");

        const preview = yield* driver.getReviewDiffPreview({ cwd, commit: sha.slice(0, 12) });

        assert.strictEqual(preview.sources.length, 1);
        const source = preview.sources[0]!;
        assert.strictEqual(source.kind, "commit");
        assert.strictEqual(source.baseRef, parentSha);
        assert.strictEqual(source.headRef, sha);
        assert.include(source.title, "change readme");
        assert.deepStrictEqual(
          source.files?.map((file) => file.path),
          ["README.md"],
        );
        assert.include(source.diff, "+# changed");

        const scoped = yield* driver.getReviewDiffPreview({
          cwd,
          commitSha: sha,
          file: { path: "README.md", previousPath: null, sourceKind: "commit" },
        });
        assert.include(scoped.sources[0]!.diff, "b/README.md");

        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd, {
            sourceKind: "commit",
            baseRef: parentSha,
            headRef: sha,
          }),
        );
        assert.strictEqual(contents.oldContents, "# test\n");
        assert.strictEqual(contents.newContents, "# changed\n");
      }),
    );

    it.effect("diffs a root commit against the empty tree", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const rootSha = yield* git(cwd, ["rev-parse", "HEAD"]);

        const source = (yield* driver.getReviewDiffPreview({ cwd, commit: rootSha })).sources[0]!;

        assert.notStrictEqual(source.baseRef, rootSha);
        assert.deepStrictEqual(
          source.files?.map((file) => file.path),
          ["README.md"],
        );
        assert.include(source.diff, "+# test");
        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd, {
            sourceKind: "commit",
            changeType: "new",
            baseRef: source.baseRef,
            headRef: rootSha,
          }),
        );
        assert.strictEqual(contents.oldContents, "");
        assert.strictEqual(contents.newContents, "# test\n");
      }),
    );

    it.effect("diffs a merge commit against its first parent", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "feature/merged"]);
        yield* commitFile(cwd, "feature.txt", "feature\n", "feature change");
        yield* git(cwd, ["checkout", initialBranch]);
        const firstParent = yield* commitFile(cwd, "parent.txt", "parent\n", "parent change");
        yield* git(cwd, ["merge", "--no-ff", "--no-edit", "-m", "merge feature", "feature/merged"]);
        const mergeSha = yield* git(cwd, ["rev-parse", "HEAD"]);

        const source = (yield* driver.getReviewDiffPreview({ cwd, commit: mergeSha })).sources[0]!;

        assert.strictEqual(source.baseRef, firstParent);
        assert.deepStrictEqual(
          source.files?.map((file) => file.path),
          ["feature.txt"],
        );
      }),
    );

    it.effect("rejects a commit input that is not a hex object id", () =>
      Effect.sync(() => {
        const decode = Schema.decodeUnknownOption(ReviewDiffPreviewInput);
        assert.isTrue(Option.isNone(decode({ cwd: "/repo", commit: "--output=x" })));
        assert.isTrue(Option.isNone(decode({ cwd: "/repo", commit: "HEAD" })));
        assert.isTrue(Option.isSome(decode({ cwd: "/repo", commit: "abc1234" })));
      }),
    );
  });
    it.effect("returns the full message and author details of each commit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "a.txt", "a\n");
        yield* git(cwd, ["add", "a.txt"]);
        yield* git(cwd, [
          "-c",
          "user.name=Commit Author",
          "-c",
          "user.email=author@example.com",
          "commit",
          "-m",
          "add a",
          "-m",
          "First paragraph.\n\nSecond paragraph.",
        ]);

        const [commit] = (yield* driver.listCommits({ cwd })).contextCommits;

        assert.strictEqual(commit!.subject, "add a");
        assert.strictEqual(commit!.body, "First paragraph.\n\nSecond paragraph.");
        assert.strictEqual(commit!.authorName, "Commit Author");
        assert.strictEqual(commit!.authorEmail, "author@example.com");
        assert.strictEqual(commit!.committerName, "Commit Author");
        assert.isTrue(Number.isFinite(Date.parse(commit!.committedAt!)));
      }),
    );
    it.effect("reviews only the untracked file inside a sparse-index cone", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "included/tracked.ts", "inside\n");
        yield* writeTextFile(cwd, "excluded/tracked.ts", "outside\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "add sparse directories"]);
        yield* git(cwd, ["sparse-checkout", "set", "--cone", "--sparse-index", "included"]);
        yield* writeTextFile(cwd, "included/new.ts", "inside the cone\n");

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });

        const source = preview.sources.find((candidate) => candidate.kind === "working-tree")!;
        assert.deepStrictEqual(source.files, [
          {
            path: "included/new.ts",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          },
        ]);
      }),
    );

    it.effect("widens review patch context when asked", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
        yield* writeTextFile(cwd, "notes.txt", `${lines.join("\n")}\n`);
        yield* git(cwd, ["add", "notes.txt"]);
        yield* git(cwd, ["commit", "-m", "add notes"]);
        yield* writeTextFile(cwd, "notes.txt", `${lines.with(14, "line 15 changed").join("\n")}\n`);

        const workingTreeDiff = (contextLines?: number) =>
          driver
            .getReviewDiffPreview({
              cwd,
              ...(contextLines === undefined ? {} : { contextLines }),
              file: { path: "notes.txt", previousPath: null, sourceKind: "working-tree" },
            })
            .pipe(
              Effect.map(
                (preview) =>
                  preview.sources.find((source) => source.kind === "working-tree")?.diff ?? "",
              ),
            );

        assert.include(yield* workingTreeDiff(), "@@ -12,7 +12,7 @@");
        assert.include(yield* workingTreeDiff(10), "@@ -5,21 +5,21 @@");
      }),
    );
    it.effect(
      "switches a remote ref to its tracking branch when a tag shares the branch name",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const remote = yield* makeTmpDir("git-remote-");
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "origin", "HEAD:refs/heads/v1.2"]);
          yield* git(cwd, ["fetch", "origin"]);
          yield* git(cwd, ["branch", "--track", "v1.2", "origin/v1.2"]);
          yield* git(cwd, ["tag", "v1.2"]);
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);

          const result = yield* (yield* GitVcsDriver.GitVcsDriver).switchRef({
            cwd,
            refName: "origin/v1.2",
          });

          assert.equal(result.refName, "v1.2");
          assert.equal(yield* git(cwd, ["symbolic-ref", "HEAD"]), "refs/heads/v1.2");
        }),
    );

    it.effect.each([
      { label: "an uncommitted change", path: "README.md" },
      { label: "an untracked file", path: "notes.md" },
    ])("tells the user to commit or stash $label that blocks a switch", ({ path }) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-q", "-b", "other"]);
        yield* writeTextFile(cwd, path, "other\n");
        yield* git(cwd, ["add", path]);
        yield* git(cwd, ["commit", "-q", "-m", "other"]);
        yield* git(cwd, ["checkout", "-q", initialBranch]);
        yield* writeTextFile(cwd, path, "local work\n");

        const error = yield* driver.switchRef({ cwd, refName: "other" }).pipe(Effect.flip);

        assert.deepInclude(error, { reason: "checkout_blocked_by_local_changes" });
        assert.include(error.message, "Commit or stash them");
        assert.notInclude(error.message, path);
      }),
    );

    it.effect.each([
      // Git cannot tell a missing revision from a missing file in these.
      { label: "an argument that may be a path", args: ["log", "-1", "missing"] },
      {
        label: "a pathspec worded like a diagnostic",
        args: ["checkout", "HEAD", "--", "fatal: invalid reference: missing"],
      },
      // The tag exists; it names a tree, which git reports in the same words.
      {
        label: "a worktree from a non-commit",
        args: ["worktree", "add", "tree-worktree", "tree-tag"],
      },
    ])("leaves $label unclassified rather than calling it a missing ref", ({ args }) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* initRepoWithCommit(cwd);
        if (args.includes("tree-tag")) {
          yield* git(cwd, ["tag", "tree-tag", "HEAD^{tree}"]);
        }

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.ambiguousMissingName",
            cwd,
            args,
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.flip);

        assert.notProperty(error, "reason");
      }),
    );
        const relative = yield* driver.createWorktree(
          { cwd, path: null, refName: initialBranch, newRefName: "feature/relative-dir" },
          { worktreesDirectory: "relative/worktrees" },
        );
        assert.equal(
          relative.worktree.path,
          pathService.join(cwd, "relative", "worktrees", "feature+relative-dir"),
        );
        assert.equal(yield* fileSystem.exists(relative.worktree.path), true);
    it.effect("names repo-local worktree folders after the branch, like /create-branch", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const created = yield* driver.createWorktree(
          { cwd, path: null, refName: initialBranch, newRefName: "feat/speev/260929-ABC-1-thing" },
          { worktreesDirectory: ".claude/worktrees" },
        );
        assert.equal(
          created.worktree.path,
          pathService.join(cwd, ".claude", "worktrees", "feat+speev+260929-ABC-1-thing"),
        );
        assert.equal(yield* fileSystem.exists(created.worktree.path), true);
        assert.equal(
          yield* git(created.worktree.path, ["branch", "--show-current"]),
          "feat/speev/260929-ABC-1-thing",
        );

        // A leftover folder on the same branch gets a suffix instead of blocking creation.
        yield* git(cwd, ["worktree", "remove", "--force", created.worktree.path]);
        yield* git(cwd, ["branch", "-D", "feat/speev/260929-ABC-1-thing"]);
        yield* fileSystem.makeDirectory(created.worktree.path, { recursive: true });
        const recreated = yield* driver.createWorktree(
          { cwd, path: null, refName: initialBranch, newRefName: "feat/speev/260929-ABC-1-thing" },
          { worktreesDirectory: ".claude/worktrees" },
        );
        assert.equal(recreated.worktree.path, `${created.worktree.path}-2`);
      }),
    );
});
