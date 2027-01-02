# Design spec: Pipeline per-stage execution — issue #2 status and closure (fork issue #2)

> **Addendum 2027-01-02 — D1 superseded.** Stage sub-agents now spawn as native detached
> sub-agents of the pipeline thread (`delegated_task.request`, createdBy `system` /
> creationSource `server`): true child lineage (`parentThreadId` set,
> `relationshipToParent: "subagent"`), the parent's checkout inherited, no parent completion
> wake. The launcher attaches to the parent's shell-visible latest run, not merely the raw
> latest record. When no visible run exists, detached orchestration accepts a null run/node
> pair and anchors the task to a deterministic standalone system node, so a first stage can
> start on a message-less thread without fabricating a parent turn. The server still follows
> the child via `childToParent` and reads the `PIPELINE:` verdict from its last reply; stage
> advancement is unchanged. Implemented in `PipelineService.fork.ts` (`launchStageSubAgent`,
> reusing `launchDetachedVerifier`; the live `PipelineChildLaunch` layer no longer wraps
> `ThreadLaunchService`). The required upstream-owned enhancement is limited to nullable
> parent IDs on `delegated_task.request` and adjacent `Orchestrator.ts` dispatch support; its
> rebase cost is accepted for true native lineage, and an upstream offer remains a follow-up
> (none was opened here). Regression coverage lives in fork-owned test files. Native lineage
> also exposes stage children to `DelegatedTaskQuestionReactor`; its `runtime-request.updated`
> wake path now skips disposed-delivery (detached) tasks, matching its own `run.updated` path,
> so a stage child's question cannot fabricate a parent run. The same filter also silences
> question wakes for the pre-existing detached loop verifiers: a verifier blocked on a question
> no longer wakes the parent worker, and the loop's reconcile waits on `pendingRuntimeRequest`
> exactly as it already does for worker threads (no timeout — pre-existing loop design).
> Accepted consequence; bounding or surfacing that wait is a follow-up. Known changes:
> stage threads nest under the parent and auto-settle when finished (standard subagent
> lifecycle), and deleting the parent also deletes its nested stage children; results arrive
> through live `childToParent` event routing and `.pipeline-reports`, not as a parent turn;
> `runtimeMode` stays hardcoded `full-access`. The D1/D2 analysis below is kept as the
> historical record.

Status: verified as implemented · 2026-12-31 · analyzed in auto mode (decisions recorded, no open questions)

## TL;DR

- Fork issue #2 asked for a per-stage `execution` flag (`thread` / `sub-agent` / `sub-thread`) on
  `PipelineStage`. It is already implemented on main-fork by commit e611b2e9bb (2026-12-26,
  "feat(pipelines): per-stage sub-agent execution"), an ancestor of HEAD.
- Verified on HEAD @ 11c14c79bc (2026-12-31): schema, server child-thread dispatch, verdict
  parsing, stage-chip indicator, canonical pipeline usage — and 160 tests pass across the four
  pipeline suites (run in this session, results below).
- Deviation from the ask, recorded as a decision: two modes shipped, not three. `sub-agent` IS a
  child t3 thread (the issue's "sub-thread" concept, spawned via `ThreadLaunchService`); a true
  hidden sub-agent with lineage was deferred because it requires upstream-owned changes.
- Recommendation: close issue #2 with a comment citing e611b2e9bb, the naming deviation, and the
  known limitations; optionally file the limitations as follow-up issues. Closing the issue is an
  external action and was NOT executed in this analysis stage — it needs the owner's go-ahead.
- No new implementation is proposed in this document; the remaining limitations are listed as
  non-goals / candidate follow-ups.

## The ask (issue #2, filed 2026-12-24)

Add an optional `execution` flag on `PipelineStage` (`packages/contracts/src/pipeline.ts`):
`thread` (default, current behavior), `sub-agent` (spawned from the pipeline thread, result
reported back), `sub-thread` (separate t3 thread via `t3_thread_launch`/`create_threads`, lifecycle
tracked). Considerations named in the issue: mirror the field in a fork-owned schema (the contracts
file is upstream-owned), track child IDs in `ThreadPipelineState`, keep verdict parsing identical
across modes, and indicate out-of-thread stages in the web stage chip.

## Verified as-built state (HEAD @ 11c14c79bc, checked 2026-12-31)

| Ask                                          | State                    | Evidence                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Per-stage execution flag                     | Done, two modes          | `PipelineStageExecution = Schema.Literals(["thread", "sub-agent"])`, `packages/contracts/src/pipeline.ts:49`; optional `execution` field at line 81                                                                                                                                                                                                         |
| Fork-owned schema                            | Done — better than asked | `packages/contracts/src/pipeline.ts` does not exist in upstream/main (verified via `git cat-file -e upstream/main:...`); the whole pipelines feature is fork-owned, so no mirror was needed                                                                                                                                                                 |
| Child thread/agent IDs tracked               | Done                     | `childThreadId` on `ThreadPipelineState` (pipeline.ts:178); `childToParent` reverse index in `apps/server/src/pipelines/PipelineService.fork.ts:449-458`                                                                                                                                                                                                    |
| Dispatch per mode                            | Done                     | `sendStage` sub-agent branch at `PipelineService.fork.ts:603` spawns via `PipelineChildLaunch` (wraps `ThreadLaunchService`, line 247); duplicate-start guard at line 690                                                                                                                                                                                   |
| Verdict parsing identical across modes       | Done                     | Child events route to the parent's `evaluate` via the reverse index; the `PIPELINE:` verdict is read from the child's last reply; terminal verdicts clear the child (line 2060)                                                                                                                                                                             |
| Stage chip indicates out-of-thread execution | Done                     | `apps/web/src/components/pipelineStageChip.fork.tsx:115` renders the sub-agent icon when `labels.execution === "sub-agent"`                                                                                                                                                                                                                                 |
| Canonical pipelines use it                   | Done                     | 16 stages across `pipeline-yaml/pipelines/{standard,standard-local,standard-plan,epic,epic-story}.yaml` declare `execution: sub-agent`; identity-sensitive stages (ready-to-merge, local-done, ready) deliberately stay in thread mode                                                                                                                      |
| Tests                                        | Done, passing            | Run in this session on HEAD: `packages/contracts/src/pipeline.test.ts` 29 passed; `apps/server/src/pipelines/` 109 passed (7 files, incl. `PipelineService.fork.test.ts` 33 and `PipelineServiceRuns.fork.test.ts` 36); `packages/client-runtime` + web pipeline tests 19 passed; `apps/server/src/mcp/toolkits/pipelines/` 3 passed. 160 total, 0 failures |

## Decisions

### D1 — Naming deviation is accepted and recorded

The issue proposed three modes; the implementation shipped two, where `sub-agent` means "server
spawns a child t3 thread sharing the parent's checkout" — i.e. the issue's `sub-thread` concept
under the `sub-agent` label. The rejection of the literal `sub-thread` value is deliberate and
test-locked: `packages/contracts/src/pipeline.test.ts:229-241` ("rejects an invalid execution
value") asserts the schema refuses `execution: "sub-thread"`. A true hidden sub-agent (subagent
lineage, result reported back in-thread) was deferred by the implementing commit: "subagent
lineage requires upstream file changes". Per fork-sync rules that is the right call: lineage lives
in upstream-owned thread models, and forking it would tax every future rebase. Recorded here so
the issue comment can state it plainly. Non-goal for this issue: true subagent lineage.

Prior analysis agrees: the 2026-12-29 breakdown stage (`.pipeline-reports/breakdown.md`, history
from an earlier run) reached the same conclusion — "the current `sub-agent` implementation already
spawns a top-level thread via `ThreadLaunchService`, which is what the issue describes as
`sub-thread`" — and picked issue #3 over #2 for that reason. (That report cites the pre-rebase
hash `3dc01e0c40`; the commit on HEAD is `e611b2e9bb`, same change.)

### D2 — Known limitations are follow-ups, not blockers for closing

From commit e611b2e9bb's message, re-checked against HEAD where noted:

1. Child launches with hardcoded full-access `runtimeMode` and root workspace (not inherited from
   the parent). Candidate follow-up issue. **Superseded 2027-01-02:** checkout inheritance is now
   implemented; only the hardcoded `full-access` mode remains.
2. Server restart during a sub-agent stage is not recovered (the `childToParent` index is in-memory
   `Ref` state). Candidate follow-up issue.
3. Web manual-start flow not implemented: the banner's "Next: <stage>" button drafts the stage
   prompt into the parent thread's composer (`stagePipelineAsDraft`,
   `apps/web/src/components/threadPipelineActions.fork.ts:293`) regardless of the stage's
   `execution` mode; the server-side child spawn only happens on the auto path (`sendStage`).
   Manually sending a drafted sub-agent stage prompt runs it in-thread. Candidate follow-up issue.
4. The child is a normal top-level thread (visible in the thread list), not a hidden subagent.
   Consequence of D1; not a defect.

None of these contradict the issue's core ask (a per-stage flag controlling dispatch with tracked
lifecycle and identical verdict parsing), which is implemented and tested.

### D3 — Closure recommendation (not executed)

Close issue #2 as implemented by e611b2e9bb, with a comment that:

- cites the commit and the verification above (160 tests passing on HEAD, 2026-12-31);
- states the D1 naming deviation (`sub-agent` = child t3 thread; true subagent lineage deferred as
  it requires upstream changes);
- lists the D2 limitations and links the follow-up issues if filed.

Closing the issue and filing follow-ups are external actions on GitHub. This analysis stage
(analyze-ask) changes nothing, so they were NOT executed; they need the owner's go-ahead.

## Access matrix

No new endpoints or UI surfaces are proposed. The as-built feature's gates, verified in passing:
pipeline RPCs carry `AuthOrchestrationOperateScope`/`AuthSettingsWriteScope`
(`packages/contracts/src/pipeline.ts:7-12`); the web banner checks
`startPipelineStage.permissionAtom` (`useComposerPipelineBanner.fork.tsx`); the MCP toolkit refuses
credentials that cannot control threads (covered by `apps/server/src/mcp/toolkits/pipelines/`
tests, 3 passed).

## Test plan

No new tests proposed — the behavior is implemented and covered (160 tests, above). If any D2
follow-up is taken, its commit adds the tests for that behavior at the same layers the existing
suites use (`apps/server/src/pipelines/*.fork.test.ts` for server behavior, per fork rules).

## Documentation impact

- `docs/operations/06_fork-sync.md` — no change; the feature already follows the fork-owned-module
  rule.
- User docs: pipeline stage execution modes are maintainer-facing (pipelines.yaml); no
  `docs/user/` page documents stage execution today (grep). If follow-up 3 (web manual-start) lands,
  any user-facing pipeline doc should mention that manual starts run in-thread.
- The issue #2 comment itself (D3) is the record of the deviation.

## Commit stack

None — no code change is proposed. The only artifacts of this analysis are this document and the
stage reports in `.pipeline-reports/` (git-ignored). If the owner approves D3, the closure comment
and any follow-up issues are created directly on GitHub; no commits are involved.
