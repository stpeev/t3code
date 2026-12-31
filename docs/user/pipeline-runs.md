# Pipeline loop runs

A loop run repeats a pipeline on the same request, up to a cycle limit you choose. In **direct mode** (the default), one worker thread is reused and each cycle starts with fresh provider context (`freshContext`, like `/clear`). In **owner mode** (`runMode: owner`), each cycle runs in a **fresh worker thread**. In both modes, a **fresh verifier thread** checks the actual outcome — code, tests, builds, pull request state — instead of trusting the worker's report. The verifier changes no files.

Use a loop run when one pass is not enough: iterative improvement of a feature, working through a list of issues, or research that deepens each round.

## Start a run

Ask your agent in a thread to start a loop run, naming the pipeline, the request, and the cycle limit. The agent calls `pipeline_run_start`; your thread becomes the run's **owner**.

You can also run the shipped `loop` pipeline on a thread (`/pipeline loop <request>`). Its first stage starts one owner-mode run and then waits; wake-up messages tell it what to do next.

For a slash command, use `/pipeline loop-direct <request>`. This starts a short-lived direct starter that reports the run id and exits; it does not leave an owner agent watching the run. It defaults to the `goal-direct` target, and you can name another direct pipeline and cycle count in the request. Monitor the run under **Settings → Pipelines → Loop runs**.

Pipelines without a `runMode` declaration default to direct mode. To try it without the owner pipeline, start a run from an ordinary thread with `pipeline_run_start` and `pipelineId: "goal-direct"`. `goal-direct` reuses `goal`'s exact stages: the same worker is reset with `freshContext` each cycle, verifiers stay fresh, and no owner-agent wake-ups are sent. The calling thread remains available for human stop and approvals. `goal` declares `runMode: owner`; use `pipelineId: "goal"` for the owner-mode control.

## What carries between cycles

Provider conversation context is reset each cycle: owner mode uses a new T3 thread, while direct mode reuses the T3 thread with `freshContext`. Two things carry the run's memory:

- **`.pipeline-reports/loop-progress.md`**, written by each worker before it finishes: what is still open and how to check it first, then what is finished. The next worker reads it in its first prompt (up to 20,000 characters; longer files are cut and the worker is asked to shorten it).
- **The run directory** under `.pipeline-reports/runs/<run-id>/`, written by the server: `verification.md` (the last cycles' verdicts), `verification-log.md` (one line per cycle, never trimmed), and a copy of the latest progress file.

Stage reports in `.pipeline-reports/` from earlier cycles are history, not the current cycle's plan.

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

**Settings → Pipelines → Loop runs** lists every run with its pipeline, status, cycle, totals, and links to the owner, worker, and verifier threads.

- **Stop** ends a live run. It asks for confirmation because it interrupts the worker or verifier turn in flight.
- **Resume** continues a run paused after five rejections.

Each cycle's threads appear in the sidebar under a **Loop: \<pipeline\>** group; finished threads are settled automatically.

## Caveats

- **A cycle of `standard` opens pull requests without asking.** Auto mode treats pushes and PRs as authorized, and the cycle ends when its PR is merged — so a loop over `standard` advances at the rate someone merges.
- **Approval gates pause the cycle.** A stage with an approval gate waits for the owner (or you, in the worker thread) before the next stage starts.
- **Long runs create many threads.** A 100-cycle owner-mode run creates up to 200 threads (worker + verifier per cycle). Direct mode reuses its worker, so it creates up to 101 (one worker + one verifier per cycle). Threads are grouped and settled, but the sidebar still lists them.
