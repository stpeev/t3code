# Pipeline loop runs

A loop run repeats a pipeline on the same request, up to a cycle limit you choose. In **direct mode** (the default), one worker thread is reused and each cycle starts with fresh provider context (`freshContext`, like `/clear`). In **owner mode** (`runMode: owner`), each cycle runs in a **fresh worker thread**. In both modes, a **fresh verifier sub-agent of that cycle's worker** checks the actual outcome — code, tests, builds and, when the pipeline calls for one, pull request state — instead of trusting the worker's report. It has fresh provider context and changes no files.

Use a loop run when one pass is not enough: iterative improvement of a feature, working through a list of issues, or research that deepens each round.

## Start a run

Ask your agent in a thread to start a loop run, naming the pipeline, the request, and the cycle limit. The agent calls `pipeline_run_start`; your thread becomes the run's **owner**.

You can also run the shipped `loop` pipeline on a thread (`/pipeline loop <request>`). Its first stage starts one owner-mode run and then waits; wake-up messages tell it what to do next. It defaults to the `goal-loop` target.

For a slash command, use `/pipeline loop-direct <request>`. This starts a short-lived direct starter that reports the run id and exits; it does not leave an owner agent watching the run. It defaults to the `goal-loop-direct` target, and you can name another direct pipeline and cycle count in the request. Monitor the run under **Settings → Pipelines → Loop runs**.

The `loop` and `loop-direct` pipelines are starters, not valid loop targets. `pipeline_run_start` rejects them so a run cannot recursively start another run.

Loop runs require both `loopSuffix` and `loopVerifyPrompt` in `pipelines.yaml`. If either is missing, starting or reconciling the run fails with a configuration error; TypeScript has no fallback prompt text. Ordinary non-loop pipelines do not require these fields.

A stage with its own `verifyPrompt` also requires the top-level `stageVerifyPrompt` template; without it, that stage fails with a configuration error instead of using a TypeScript fallback. The template supports `{stageName}`, `{stageId}`, `{verifyPrompt}`, and `{input}`. If you maintain a copied `pipelines.yaml`, add the top-level `stageVerifyPrompt` template and its referenced `pipelines/stage-verify.md` file from the canonical `pipeline-yaml/` tree before running such a stage.

Pipelines without a `runMode` declaration default to direct mode. Loop starters default to `goal-loop` for owner mode and `goal-loop-direct` for direct mode. These variants omit the per-stage `verifyPrompt` because the independent loop verifier checks each cycle. The original `goal` and `goal-direct` remain available for standalone runs with stage verification. To start a run yourself, use `pipeline_run_start` with `pipelineId: "goal-loop-direct"` for direct mode or `pipelineId: "goal-loop"` for owner mode. Direct mode resets the same worker with `freshContext` each cycle and sends no owner-agent wake-ups; the calling thread remains available for human stop and approvals.

## What carries between cycles

Provider conversation context is reset each cycle: owner mode uses a new T3 thread, while direct mode reuses the T3 thread with `freshContext`. Two things carry the run's memory:

- **`.pipeline-reports/loop-progress.md`**, written by each worker before it finishes: what is still open and how to check it first, then what is finished. The next worker reads it in its first prompt (up to 20,000 characters; longer files are cut and the worker is asked to shorten it).
- **The run directory** under `.pipeline-reports/runs/<run-id>/`, written by the server: `verification.md` (the last cycles' verdicts), `verification-log.md` (one line per cycle, never trimmed), and a copy of the latest progress file.

Stage reports in `.pipeline-reports/` from earlier cycles are history, not the current cycle's plan.

## Cycle tasks and verdicts

When analysis finds several tasks, a cycle takes exactly one and records the rest in the progress file. A stage-level `PIPELINE: DONE` means that cycle task and its explicit handoffs are complete and verified; it does not mean the whole request is fulfilled. Remaining tasks are not a `FAILED` or `WAITING` condition. The loop verifier uses `VERIFIED` when the cycle claim holds and more work remains, and reserves `DONE` for a fulfilled whole request.

Local failures use `FAILED`. `WAITING` is only for a person or something outside the session that must act. A stage prompt can assign later work to a watcher or later stage; that explicit handoff is named in the stage report instead of blocking the current stage.

## What ends or pauses a run

| Event                                              | Result                                                                               |
| -------------------------------------------------- | ------------------------------------------------------------------------------------ |
| The cycle limit is reached                         | The run ends `done`.                                                                 |
| Two cycles in a row verify with nothing left to do | The run ends `done`.                                                                 |
| Three cycles fail in a row                         | The run ends `failed`.                                                               |
| Five cycles are rejected in a row                  | The run **pauses**; resume it from Settings or ask the owner.                        |
| A provider usage limit cuts a turn off             | The run **holds** and re-sends the cut-off turn after the reset; nothing is counted. |
| You or the owner stop it                           | The run ends `stopped`; the turn in flight is interrupted.                           |

## The owner's role

The owner thread is woken only when something needs it: a worker waits for input, a worker reaches an approval gate (the wake-up includes the stage report), five rejections pause the run, or the run ends. Between wake-ups it does nothing.

The owner answers a waiting worker in its thread, or calls `pipeline_run_act` with the action the wake-up names: `approve_stage`, `end_cycle`, `escalate`, `resume`, `stop`. If the owner thread is gone, the run waits — you can still stop or resume it from Settings.

Direct mode sends no owner-agent wake-ups. Waits and approval gates still pause for a person, who can act through the existing worker and Settings controls.

## Control a run from Settings

**Settings → Pipelines → Loop runs** lists every run with its pipeline, status, cycle, totals, and links to the owner, worker, and current verifier sub-agent.

- **Stop** ends a live run. It asks for confirmation because it interrupts the worker or verifier turn in flight.
- **Resume** continues a run paused after five rejections.

Worker threads appear in the sidebar under a **Loop: \<pipeline\>** group. Verifier sub-agents nest under their worker instead of adding top-level sidebar entries. Finished threads are settled automatically.

## Caveats

- **A cycle of `standard` opens pull requests without asking.** Auto mode treats pushes and PRs as authorized, and the cycle ends when its PR is merged — so a loop over `standard` advances at the rate someone merges.
- **Approval gates pause the cycle.** A stage with an approval gate waits for the owner (or you, in the worker thread) before the next stage starts. In `epic-story`, Ready's gate runs before Report sends the readiness notification, and final Done keeps the existing PR watch active for later checks and review comments.
- **Long runs create many sub-agents.** A 100-cycle owner-mode run creates up to 200 threads (worker + verifier per cycle), and direct mode up to 101. Workers are grouped and settled; verifiers nest under their worker instead of filling the sidebar.
