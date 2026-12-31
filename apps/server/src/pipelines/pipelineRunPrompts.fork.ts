import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import type { PipelineRunId } from "@t3tools/contracts/pipeline";
import * as SecureRandom from "effect/crypto/SecureRandom";

/** Built-in loop prompts used for every loop run. */
export const LOOP_SUFFIX_DEFAULT =
  "This is cycle {cycle} of {maxCycles} of a loop run. The same request starts again {cycleReset} each cycle. Nothing carries over except the progress and the last verification below. Do what they show as open or rejected first. If nothing is open, analyze the request for the next task. If your analysis finds several tasks, work on exactly one task in this cycle, not all of them, and record the others as remaining in your progress for the next cycle. Stage reports in `.pipeline-reports/` that are older than this cycle belong to earlier cycles: treat them as history, not as this cycle's plan. Before your final verdict, write the updated progress of the whole run to `.pipeline-reports/loop-progress.md` in the workspace you are in then: first what is still open and how to check it, then what is finished. Keep it under 20,000 characters by folding old finished items together. If you find nothing left to do for the request, say so there.";

export const LOOP_VERIFY_PROMPT_DEFAULT =
  "A worker thread finished cycle {cycle} of a loop run and reported it done. You did not do that work; do not trust the report. Request: {input}. Read `.pipeline-reports/loop-progress.md` and the stage reports beside it, then check the actual outcome: code, tests, builds and pull request state. Do not change, create or delete any file; your reply is recorded for you. Say what you checked and what you found, then end your reply with exactly one of these lines: `PIPELINE: VERIFIED` (what the cycle claims is true; more work may remain), `PIPELINE: REJECTED: <what is wrong or missing>`, `PIPELINE: DONE` (the claim is true and the whole request is fulfilled).";

export const VERIFY_REMINDER =
  "Your previous reply ended without a verdict line, so the cycle cannot be recorded. Reply with what you checked and what you found, and end with exactly one of these lines: `PIPELINE: VERIFIED`, `PIPELINE: REJECTED: <what is wrong or missing>`, `PIPELINE: DONE`. Change no files.";

export const LIMIT_CUT_OFF_NOTE =
  "The previous turn was cut off by a provider usage limit. Continue the same work from where it stopped; the cut-off turn counted as nothing.";

export const PROGRESS_FILE_NAME = "loop-progress.md";
export const RUN_PROGRESS_COPY_FILE = "progress.md";
export const RUN_VERIFICATION_FILE = "verification.md";
export const RUN_VERIFICATION_LOG_FILE = "verification-log.md";

/** Matches the existing cap on a pipeline's input. */
const MAX_PROGRESS_PROMPT_CHARS = 20_000;
export const MAX_CYCLE_DETAIL_CHARS = 500;
const MAX_VERIFIER_REPLY_CHARS = 2_000;
export const MAX_HISTORY_CYCLES = 20;
const MAX_VERIFICATION_SECTIONS = 10;

export interface RunTemplateParams {
  readonly input: string;
  readonly cycle: number;
  readonly maxCycles: number;
  /** Defaults to the direct-mode phrase; owner mode passes its phrase explicitly. */
  readonly cycleReset?: string;
}

const fillRunTemplate = (template: string, params: RunTemplateParams): string =>
  template
    .replaceAll("{input}", params.input)
    .replaceAll("{cycle}", String(params.cycle))
    .replaceAll("{maxCycles}", String(params.maxCycles))
    .replaceAll(
      "{cycleReset}",
      params.cycleReset ?? "with fresh provider context in the same thread",
    );

export const cutChars = (text: string, max: number): { text: string; cut: boolean } =>
  text.length <= max ? { text, cut: false } : { text: text.slice(0, max), cut: true };

/** The appendix appended to a cycle's stage-1 prompt, after the stage suffixes. */
export function buildWorkerAppendix(input: {
  readonly loopSuffixTemplate: string;
  readonly params: RunTemplateParams;
  /** The server's kept copy of the progress file; null when no cycle left one. */
  readonly progress: string | null;
  /** Set when the last cycle left no new progress file. */
  readonly progressNote: string | null;
  /** The last cycle's verifier reply; null before the first verification. */
  readonly lastVerification: string | null;
  /** Findings the next cycle should address first; null when there are none. */
  readonly pendingFindings: string | null;
}): string {
  const parts: string[] = [fillRunTemplate(input.loopSuffixTemplate, input.params)];
  const progress =
    input.progress === null ? null : cutChars(input.progress, MAX_PROGRESS_PROMPT_CHARS);
  parts.push("", "## Progress so far");
  if (progress === null) {
    parts.push(input.progressNote ?? "No cycle has left a progress file yet.");
  } else {
    if (input.progressNote !== null) parts.push(input.progressNote, "");
    parts.push(progress.text);
    if (progress.cut) {
      parts.push(
        "",
        `The progress above was cut to its first ${MAX_PROGRESS_PROMPT_CHARS} characters. Shorten .pipeline-reports/${PROGRESS_FILE_NAME} first: fold old finished items together and keep what is still open at the top.`,
      );
    }
  }
  parts.push("", "## Last verification");
  parts.push(input.lastVerification ?? "No cycle has been verified yet.");
  if (input.pendingFindings !== null) {
    parts.push("", "## Findings to address first", input.pendingFindings);
  }
  return "\n" + parts.join("\n");
}

export const renderLoopVerifyPrompt = (template: string, params: RunTemplateParams): string =>
  fillRunTemplate(template, params);

export const runGroup = (runId: PipelineRunId, pipelineName: string): ThreadGroup => ({
  id: `run-${runId}`,
  name: `Loop: ${pipelineName}`,
});

export const workerThreadTitle = (title: string, cycle: number, ownerTitle?: string): string =>
  ownerTitle === undefined || ownerTitle === ""
    ? `${title} · cycle ${cycle}`
    : `${ownerTitle} · ${title} · cycle ${cycle}`;

export const verifierThreadTitle = (title: string, cycle: number, ownerTitle?: string): string =>
  ownerTitle === undefined || ownerTitle === ""
    ? `${title} · verify ${cycle}`
    : `${ownerTitle} · ${title} · verify ${cycle}`;

/** Deterministic command ids, so a repeated server action replays through the receipt check. */
export const runCommandId = (runId: PipelineRunId, cycle: number, action: string): string =>
  `pipeline-run:${runId}:${cycle}:${action}`;

/**
 * Retry sends use a fresh id per attempt: a repeated id is swallowed by the
 * receipt check while the record already moved on, which stalls the run. A
 * duplicate turn after a crash is the smaller evil, and matches how the
 * existing verify/continuation sends pick their ids.
 */
export const runRetryCommandId = (runId: PipelineRunId, cycle: number, action: string): string =>
  `${runCommandId(runId, cycle, action)}:${SecureRandom.uuidV4Unsafe()}`;

export const runDirRelative = (runId: PipelineRunId): string => `.pipeline-reports/runs/${runId}`;

export const verificationLogLine = (input: {
  readonly cycle: number;
  readonly outcome: string;
  readonly detail: string | null;
  readonly workerThreadId: string | null;
  readonly verifierThreadId: string | null;
  readonly at: string;
}): string =>
  [
    `cycle=${input.cycle}`,
    `outcome=${input.outcome}`,
    `worker=${input.workerThreadId ?? "-"}`,
    `verifier=${input.verifierThreadId ?? "-"}`,
    `at=${input.at}`,
    input.detail === null
      ? ""
      : `detail=${cutChars(input.detail.replaceAll("\n", " "), MAX_CYCLE_DETAIL_CHARS).text}`,
  ]
    .filter((part) => part !== "")
    .join(" ");

export const verificationSection = (input: {
  readonly cycle: number;
  readonly outcome: string;
  readonly reply: string;
}): string => {
  // Quote the reply lines so a reply cannot forge a "## Cycle N:" header and
  // corrupt the append/trim parsing.
  const quoted = cutChars(input.reply, MAX_VERIFIER_REPLY_CHARS)
    .text.split("\n")
    .map((line) => (line === "" ? ">" : `> ${line}`))
    .join("\n");
  return `## Cycle ${input.cycle}: ${input.outcome}\n${quoted}`;
};

/** Appends a section and keeps the last MAX_VERIFICATION_SECTIONS sections. */
export function appendVerificationSection(existing: string | null, section: string): string {
  if (existing === null || existing.trim() === "") return section;
  const parts = existing.split(/(?=^## Cycle \d+: )/m).filter((part) => part.trim() !== "");
  return [...parts.slice(-(MAX_VERIFICATION_SECTIONS - 1)), section].join("\n\n");
}

/** The body of the last verification section, for the next worker's prompt. */
export function lastVerificationBody(markdown: string | null): string | null {
  if (markdown === null || markdown.trim() === "") return null;
  const parts = markdown.split(/(?=^## Cycle \d+: )/m).filter((part) => part.trim() !== "");
  const last = parts[parts.length - 1];
  if (last === undefined) return null;
  const newline = last.indexOf("\n");
  const body = newline === -1 ? "" : last.slice(newline + 1);
  return body
    .split("\n")
    .map((line) => (line.startsWith("> ") ? line.slice(2) : line === ">" ? "" : line))
    .join("\n")
    .trim();
}

export const MAX_STAGE_REPORT_WAKE_CHARS = 8000;

/** Owner wake-up: a worker waits. Names the actions that apply. */
export const wakeWorkerWaiting = (input: {
  readonly runId: PipelineRunId;
  readonly cycle: number;
  readonly workerThreadId: ThreadId;
  readonly reason: string;
}): string =>
  `Loop run ${input.runId}, cycle ${input.cycle}: worker thread ${input.workerThreadId} is waiting: ${input.reason}\n` +
  `If it asked a question you can answer, reply in the worker thread with t3_thread_send. ` +
  `If it waits on something outside this session (a merge, a reviewer), do nothing: the reconciler sees the worker move on. ` +
  `If the worker is stalled, call pipeline_run_act with action "end_cycle" and a reason. ` +
  `If you cannot decide, call pipeline_run_act with action "escalate" and what the human should know.`;

/** Owner wake-up: the worker waits at an approval gate, with the stage report text. */
export const wakeApprovalGate = (input: {
  readonly runId: PipelineRunId;
  readonly cycle: number;
  readonly workerThreadId: ThreadId;
  readonly stageName: string;
  readonly reportText: string;
}): string =>
  `Loop run ${input.runId}, cycle ${input.cycle}: worker thread ${input.workerThreadId} waits at the "${input.stageName}" approval gate.\n` +
  `Stage report (first ${MAX_STAGE_REPORT_WAKE_CHARS} characters):\n${input.reportText}\n` +
  `Call pipeline_run_act with action "approve_stage" to start the next stage, "end_cycle" with a reason to reject this cycle, or "escalate" with what the human should decide.`;

/** Owner wake-up: five rejections in a row paused the run. */
export const wakeRejections = (input: {
  readonly runId: PipelineRunId;
  readonly cycle: number;
  readonly findings: string;
}): string =>
  `Loop run ${input.runId} paused after five rejected cycles in a row (at cycle ${input.cycle}). Findings from those cycles:\n${input.findings}\n` +
  `Call pipeline_run_act with action "resume" to continue, "stop" to end the run, or "escalate" with what the human should know.`;

/** Owner wake-up: a cycle was recorded and the run advances to the next one. */
export const wakeCycleRecorded = (input: {
  readonly runId: PipelineRunId;
  readonly cycle: number;
  readonly maxCycles: number;
  readonly outcome: string;
  readonly detail: string | null;
  readonly totals: {
    readonly verified: number;
    readonly rejected: number;
    readonly failed: number;
  };
}): string =>
  `Loop run ${input.runId}: cycle ${input.cycle} of ${input.maxCycles} recorded ${input.outcome}.` +
  (input.detail === null ? "" : ` ${input.detail}`) +
  `\nTotals: ${input.totals.verified} verified, ${input.totals.rejected} rejected, ${input.totals.failed} failed.` +
  `\nThe next cycle starts in a fresh worker thread.`;

/** Owner wake-up: the run ended. */
export const wakeRunEnded = (input: {
  readonly runId: PipelineRunId;
  readonly status: string;
  readonly detail: string | null;
  readonly cycle: number;
  readonly maxCycles: number;
  readonly totals: {
    readonly verified: number;
    readonly rejected: number;
    readonly failed: number;
  };
}): string =>
  `Loop run ${input.runId} ended ${input.status} at cycle ${input.cycle} of ${input.maxCycles}.` +
  (input.detail === null ? "" : ` ${input.detail}`) +
  `\nTotals: ${input.totals.verified} verified, ${input.totals.rejected} rejected, ${input.totals.failed} failed.`;
