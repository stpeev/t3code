# Fork sync (main-fork onto upstream main)

Runbook for syncing the fork branch with `upstream` (`pingdotgg/t3code`; `origin` is the fork). The rule: **resolve every conflict inside the commit being replayed — never as a follow-up repair commit.**

## Environment

- Use the pinned newer node: `export PATH="$HOME/.local/share/vite-plus/fallback-bin:$PATH"` (default node 24 lacks `node:sqlite` `statement.stat` and OOMs on the server typecheck).
- `NODE_OPTIONS=--max-old-space-size=8192` for `vp run typecheck` / builds; call `vp` as `command vp ...`.
- While iterating, prefer focused `vp run check <paths>` and `vp test run <files>`; run all step 3 checks before reporting done.
- Always ignore `.claude/worktrees/*` ghost test/react-compiler failures; verify other failures against `backup/main-fork-pre-clean-rebase` before believing they are yours.

## Steps

1. Fetch and rebase:
   ```sh
   git fetch upstream main && git branch -f main upstream/main
   git rebase main          # on main-fork; GIT_EDITOR=true for non-interactive
   ```
2. Conflict rules (resolve in the replayed commit, then `git add` + `git rebase --continue`):
   - Both sides added different things (imports, exports, RPC scope maps, tests, CSS keyframes) → keep both.
   - Upstream renamed/moved an API the fork uses → adopt upstream's API, adapt fork call sites in the same commit.
   - Keep the fork's deliberate pins/patches (e.g. `@pierre/diffs@1.7.0-beta.3` in `pnpm-workspace.yaml` + `patches/`); do not adopt upstream's newer pierre API.
   - Upstream deleted a file the fork touched (e.g. docs pruning) → accept with `git rm`.
   - `pnpm-lock.yaml` → `git checkout --ours pnpm-lock.yaml`, `pnpm install --lockfile-only`, `git add`, continue. Full `pnpm install` after the rebase.
3. Verify: `command vp run typecheck` (all packages), `command vp run check`
   (the repo-wide linter/static check), `command vp run check:changed`,
   `command vp run build`.
4. Prove the app boots. Green checks do not mean the UI mounts: a React Compiler
   bailout once typechecked and built clean, then crashed the chat view with
   `#301` on load.
   ```sh
   command vp run dev            # logs `[dev-runner] … webPort=…`; --browser opens one
   ```
   Open `http://127.0.0.1:<webPort>`. When the browser is not authenticated, mint
   a link with `node apps/server/src/bin.ts pair --base-dir ~/.t3/dev`. Then pick
   **Replay (dev)**, send `Hi`, and confirm a reply renders; open the right panel
   (the secondary sidebar, `mod+alt+b`) and confirm its tabs render. Stop the dev
   server before reporting. The `test-t3-app` skill drives the same pass through
   the Browser panel.
5. Fold any fallout into the introducing commits — not as new commits:
   ```sh
   # Review the rebase before choosing targets:
   git range-diff --stat <old-base>..<backup> <new-base>..HEAD
   # Find the behavior/API introducing commit, not merely the latest file touch:
   git log -S'<symbol>' --format=%H main..HEAD -- <file>
   git add <file> && git commit --fixup=<sha>        # grouped per target commit
   GIT_EDITOR=true git rebase -i --autosquash main
   git log --format=%s main..HEAD | grep -ci 'repair\|re-port\|fixup!'   # must be 0
   ```
   Confirm targets with `git blame` and `git show`. A broad snapshot commit may be
   the only owner of a fork file; do not rewrite history solely for subject purity.
6. Do NOT push automatically. Report the result (new HEAD sha, commit count,
   `repair|re-port|fixup!` count = 0, verification status) and wait for the
   user's confirmation. Only on explicit confirmation, push:
   `git push --force-with-lease=main-fork:<old-origin-sha> origin main-fork`
   where `<old-origin-sha>` = `git rev-parse origin/main-fork` captured before the rebase.

## Structuring fork changes to survive syncs

Measured on the first big sync (632 upstream commits, 132 fork commits): 55 files
needed conflict resolution, and churn volume was a poor predictor of conflicts — of 33
files with high churn on both sides, only 12 conflicted. What actually conflicted was
same-region semantic overlap. Structure fork changes to avoid it:

- **Fork behavior lives in fork-owned modules** (colocated `*.fork.ts(x)` or
  `features/<area>/`); an upstream-touched file keeps only an import plus a minimal
  hook call. Verified: high-churn files with a `.fork` sibling on disk (e.g.
  `ChatComposer.tsx` → `ChatComposer.fork.tsx`) did not conflict.
- **Fork-added tests go in fork-owned test files** (`<name>.fork.test.ts`), never
  appended to an upstream-owned `*.test.ts`. Test files are ~1/3 of all conflict
  files in a big sync precisely because both sides append to the same describe
  blocks; separate test files auto-merge.
- **Fork-only fields stay out of upstream schemas.** Do not add fork fields to
  upstream structs in `packages/contracts` — the `satisfies Record<...>` patch
  records and wire policies are exhaustiveness-checked, so every new field forces
  edits to 2–3 upstream-owned files. Mirror the field in a fork-owned schema
  (e.g. `contextWindow.fork.ts`) instead.
- **Additive changes go through a fork-owned append point.** When both sides append
  to the same upstream literal (command unions, settings path maps, keybinding
  lists, RPC scope maps, CSS highlight blocks), the fork appends via a fork-owned
  const that the upstream site spreads (`| ...FORK_COMMANDS`, `[...PATHS,
  ...FORK_PATHS]`) so both sides' additions auto-merge instead of conflicting.
- **Fork CSS that selects upstream-owned DOM hooks fails silently.** A fork
  stylesheet targeting upstream `data-*` attributes or DOM structure (e.g. the
  composer banner cap in `apps/web/src/index.fork.css`) produces no rebase
  conflict when upstream renames them — the selector just stops matching.
  Re-verify such selectors against the rendered DOM after every sync; a
  fixture-based test does not catch the drift.

Deeply diverged components (upstream reworks the same component the fork feature
lives in — right panel, sidebar, selection toolbar, diff panel, VCS driver) cannot
be saved by extraction; only smaller sync batches shrink that overlap window.

## Cross-porting onto main-fork after a sync

A rebase changes the APIs the tree is written against, so never cherry-pick or
copy files from a branch based on the previous generation — that mixes API
generations inside one file (half-updated files fail to compile, e.g. an old
`fileLineReveal(...)` call next to its renamed `onFilePostRender`, or a test
missing newly required props) and silently drops fork features (props, guards,
hooks). That is what broke 15 files in one cross-port, leaving the repairs
only in an uncommitted working tree.

- Rebase the source branch onto the current `main-fork` first, then
  cherry-pick/merge; resolve per-hunk with the conflict rules above (keep both
  sides on additive changes, adopt upstream's renames), never take a whole
  stale file.
- Run `command vp run typecheck` (and `build`) BEFORE committing the port, and
  commit it atomically — do not leave the working tree dirty mid-port.
- Afterwards `git status` must be clean and
  `git log --format=%s origin/main-fork..HEAD | grep -ci 'repair\|re-port\|fixup!'` must be 0.
