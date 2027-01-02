// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pure synchronous fingerprinting avoids running Effect once per generated case.
import * as NodeCrypto from "node:crypto";

import {
  renderPipelineContinuationPrompt,
  renderPipelineStagePrompt,
  renderPipelineVerifyPrompt,
  type PipelineAutomation,
  type PipelineDefinition,
  type PipelineStage,
  type PipelineStageExecution,
} from "@t3tools/contracts/pipeline";
import {
  decodePipelinesValue,
  type PipelineRunMode,
  type PipelinesFileState,
} from "@t3tools/shared/pipelines";
import { pipelinesStarterFiles } from "@t3tools/shared/pipelinesNode";
import * as Effect from "effect/Effect";

import {
  parseYamlWithIncludes,
  PipelinesIncludeError,
  type IncludeHost,
} from "./pipelinesIncludes.fork.ts";
import {
  buildWorkerAppendix,
  LOOP_STARTER_PIPELINE_IDS,
  renderLoopVerifyPrompt,
  type RunTemplateParams,
} from "./pipelineRunPrompts.fork.ts";

/**
 * Prompt-relevant schema flags. Color and model selection do not change instruction text.
 * maxContinuations needs only zero and one: any positive value enables the same prompt.
 */
export const PIPELINE_PROMPT_MATRIX_FLAGS = {
  runMode: ["owner", "direct"],
  automation: ["manual", "auto"],
  approval: [false, true],
  execution: ["thread", "sub-agent"],
  verifyPrompt: [false, true],
  loop: [false, true],
  maxContinuations: [0, 1],
} as const;

export const PIPELINE_PROMPT_MATRIX_CASE_MULTIPLIER = Object.values(
  PIPELINE_PROMPT_MATRIX_FLAGS,
).reduce((count, values) => count * values.length, 1);

export interface PipelinePromptFlags {
  readonly runMode: PipelineRunMode;
  readonly automation: PipelineAutomation;
  readonly approval: boolean;
  readonly execution: PipelineStageExecution;
  readonly verifyPrompt: boolean;
  readonly loop: boolean;
  readonly maxContinuations: number;
}

export interface PipelinePromptSet {
  readonly worker: string;
  readonly stageVerifier: string | null;
  readonly loopVerifier: string | null;
  readonly continuation: string | null;
}

export interface PipelinePromptSource {
  readonly stageName: string;
  readonly stagePrompt: string;
  readonly verifyPrompt: string | null;
  readonly approval: boolean;
  readonly execution: PipelineStageExecution;
}

export interface PipelinePromptCase {
  readonly key: string;
  readonly pipelineId: string;
  readonly stageId: string;
  readonly stageIndex: number;
  readonly approvedBefore: boolean;
  readonly loopTargetAllowed: boolean;
  readonly source: PipelinePromptSource;
  readonly flags: PipelinePromptFlags;
  readonly prompts: PipelinePromptSet;
}

export type PipelinePromptKind = keyof PipelinePromptSet;

export interface PipelinePromptEvidence {
  readonly prompt: PipelinePromptKind;
  readonly excerpt: string;
}

export type PipelineContradictionRule =
  | "loop-scope-vs-whole-request"
  | "noop-stage-vs-required-report"
  | "nested-loop-starter"
  | "done-before-checks"
  | "assumed-approval-without-gate";

export interface PipelinePromptContradiction {
  readonly rule: PipelineContradictionRule;
  readonly pipelineId: string;
  readonly stageId: string;
  readonly detail: string;
  readonly caseCount: number;
  readonly exampleCase: string;
  readonly evidence: ReadonlyArray<PipelinePromptEvidence>;
}

export interface PipelinePromptReviewUnit {
  readonly rank: number;
  readonly fingerprint: string;
  readonly familyFingerprint: string;
  readonly familyShippedStageCount: number;
  readonly generatedCount: number;
  readonly shippedStageCount: number;
  readonly representativeCaseId: string;
  readonly caseIds: ReadonlyArray<string>;
}

export interface PipelinePromptReviewSelection {
  readonly totalReviewUnits: number;
  readonly totalInstructionFamilies: number;
  readonly selected: ReadonlyArray<PipelinePromptReviewUnit>;
}

export interface PipelinePromptAudit {
  readonly state: PipelinesFileState;
  readonly cases: ReadonlyArray<PipelinePromptCase>;
  readonly contradictions: ReadonlyArray<PipelinePromptContradiction>;
  readonly reviewSelection: PipelinePromptReviewSelection;
}

const MATRIX_INPUT = "Audit input";
const MATRIX_CYCLE = 2;
const MATRIX_MAX_CYCLES = 3;

const runParams = (runMode: PipelineRunMode): RunTemplateParams => ({
  input: MATRIX_INPUT,
  cycle: MATRIX_CYCLE,
  maxCycles: MATRIX_MAX_CYCLES,
  cycleReset:
    runMode === "direct" ? "with fresh provider context in the same thread" : "in a fresh thread",
});

const makeCase = (
  state: PipelinesFileState,
  pipeline: PipelineDefinition,
  stage: PipelineStage,
  stageIndex: number,
  flags: PipelinePromptFlags,
): PipelinePromptCase => {
  const params = runParams(flags.runMode);
  const loopSuffix = state.loopSuffix;
  const loopVerifyPrompt = state.loopVerifyPrompt;
  const appendix =
    flags.loop && stageIndex === 0 && loopSuffix !== null
      ? buildWorkerAppendix({
          loopSuffixTemplate: loopSuffix,
          params,
          progress: null,
          progressNote: null,
          lastVerification: null,
          pendingFindings: null,
        })
      : "";
  const worker =
    renderPipelineStagePrompt(stage.prompt, MATRIX_INPUT, stage.id, flags.automation === "auto", {
      stageSuffix: state.stageSuffix,
      autoStageSuffix: state.autoStageSuffix,
    }) + appendix;
  const stageVerifier =
    flags.verifyPrompt && state.stageVerifyPrompt !== null
      ? renderPipelineVerifyPrompt(
          state.stageVerifyPrompt,
          stage.name,
          stage.id,
          stage.verifyPrompt ?? "Check the actual outcome for {input}.",
          MATRIX_INPUT,
        )
      : null;
  const loopVerifier =
    flags.loop && loopVerifyPrompt !== null
      ? renderLoopVerifyPrompt(loopVerifyPrompt, params)
      : null;
  const continuation =
    flags.automation === "auto" && flags.maxContinuations > 0 && flags.execution === "thread"
      ? renderPipelineContinuationPrompt(stage.name)
      : null;
  const key = [
    pipeline.id,
    stage.id,
    stageIndex,
    flags.runMode,
    flags.automation,
    flags.approval,
    flags.execution,
    flags.verifyPrompt,
    flags.loop,
    flags.maxContinuations,
  ].join(":");
  return {
    key,
    pipelineId: pipeline.id,
    stageId: stage.id,
    stageIndex,
    approvedBefore: pipeline.stages
      .slice(0, stageIndex)
      .some((earlier) => earlier.approval === true),
    loopTargetAllowed: !LOOP_STARTER_PIPELINE_IDS.has(pipeline.id),
    source: {
      stageName: stage.name,
      stagePrompt: stage.prompt,
      verifyPrompt: stage.verifyPrompt ?? null,
      approval: stage.approval ?? false,
      execution: stage.execution ?? "thread",
    },
    flags,
    prompts: { worker, stageVerifier, loopVerifier, continuation },
  };
};

/** Generates the full Cartesian product for every stage in every decoded pipeline. */
export function generatePipelinePromptCases(
  state: PipelinesFileState,
): ReadonlyArray<PipelinePromptCase> {
  const cases: PipelinePromptCase[] = [];
  for (const pipeline of state.pipelines) {
    for (const [stageIndex, stage] of pipeline.stages.entries()) {
      for (const runMode of PIPELINE_PROMPT_MATRIX_FLAGS.runMode) {
        for (const automation of PIPELINE_PROMPT_MATRIX_FLAGS.automation) {
          for (const approval of PIPELINE_PROMPT_MATRIX_FLAGS.approval) {
            for (const execution of PIPELINE_PROMPT_MATRIX_FLAGS.execution) {
              for (const verifyPrompt of PIPELINE_PROMPT_MATRIX_FLAGS.verifyPrompt) {
                for (const loop of PIPELINE_PROMPT_MATRIX_FLAGS.loop) {
                  for (const maxContinuations of PIPELINE_PROMPT_MATRIX_FLAGS.maxContinuations) {
                    cases.push(
                      makeCase(state, pipeline, stage, stageIndex, {
                        runMode,
                        automation,
                        approval,
                        execution,
                        verifyPrompt,
                        loop,
                        maxContinuations,
                      }),
                    );
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  return cases;
}

interface MutableContradiction {
  readonly rule: PipelineContradictionRule;
  readonly pipelineId: string;
  readonly stageId: string;
  readonly detail: string;
  caseCount: number;
  readonly exampleCase: string;
  readonly evidence: PipelinePromptEvidence[];
}

/**
 * Detects explicit instruction conflicts, not general natural-language inconsistency.
 * Findings are deduplicated by rule and stage; caseCount retains the matrix breadth.
 */
export function findPipelinePromptContradictions(
  cases: ReadonlyArray<PipelinePromptCase>,
): ReadonlyArray<PipelinePromptContradiction> {
  const findings = new Map<string, MutableContradiction>();
  const add = (
    testCase: PipelinePromptCase,
    rule: PipelineContradictionRule,
    detail: string,
    evidence: ReadonlyArray<PipelinePromptEvidence | null>,
  ) => {
    const key = `${rule}:${testCase.pipelineId}:${testCase.stageId}`;
    const existing = findings.get(key);
    if (existing !== undefined) {
      existing.caseCount += 1;
    } else {
      findings.set(key, {
        rule,
        pipelineId: testCase.pipelineId,
        stageId: testCase.stageId,
        detail,
        caseCount: 1,
        exampleCase: testCase.key,
        evidence: [],
      });
    }
    const finding = findings.get(key)!;
    for (const item of evidence) {
      if (item === null) continue;
      if (
        !finding.evidence.some(
          (present) => present.prompt === item.prompt && present.excerpt === item.excerpt,
        )
      ) {
        finding.evidence.push(item);
      }
    }
  };

  for (const testCase of cases) {
    const { worker, stageVerifier } = testCase.prompts;
    if (
      testCase.flags.loop &&
      testCase.stageIndex === 0 &&
      /work on exactly one task in this cycle/i.test(worker)
    ) {
      const workerWhole =
        /until it is fully achieved|complete the (?:entire|whole) request|finish the (?:entire|whole) request/i.exec(
          worker,
        );
      const verifierWhole = stageVerifier
        ? /Is the goal fully achieved|requires? the (?:entire|whole) request/i.exec(stageVerifier)
        : null;
      if (workerWhole !== null || verifierWhole !== null) {
        add(
          testCase,
          "loop-scope-vs-whole-request",
          "The loop limits this cycle to one task, but the worker or stage verifier requires the whole request in this cycle.",
          [
            workerWhole === null ? null : { prompt: "worker", excerpt: workerWhole[0] },
            verifierWhole === null ? null : { prompt: "stageVerifier", excerpt: verifierWhole[0] },
          ],
        );
      }
    }

    const noop = /Nothing to do here|Just end your reply with `PIPELINE: DONE`/i.exec(worker);
    const report = /write a short report of this stage/i.exec(worker);
    if (noop !== null && report !== null) {
      add(
        testCase,
        "noop-stage-vs-required-report",
        "The stage says there is nothing to do but also inherits a mandatory report-writing rule.",
        [
          { prompt: "worker", excerpt: noop[0] },
          { prompt: "worker", excerpt: report[0] },
        ],
      );
    }

    const nested = /Start one (?:direct )?loop run with pipeline_run_start/i.exec(worker);
    if (
      testCase.flags.loop &&
      testCase.loopTargetAllowed &&
      testCase.stageIndex === 0 &&
      nested !== null
    ) {
      add(
        testCase,
        "nested-loop-starter",
        "A loop starter used as a loop target tells the worker to start another run instead of doing the requested work.",
        [{ prompt: "worker", excerpt: nested[0] }],
      );
    }

    const earlyDone = /checks don't need to be green/i.exec(worker);
    const verified = /finished only when its work is complete and verified/i.exec(worker);
    if (earlyDone !== null && verified !== null) {
      add(
        testCase,
        "done-before-checks",
        "The stage allows DONE without green checks while the shared rule requires complete and verified work.",
        [
          { prompt: "worker", excerpt: earlyDone[0] },
          { prompt: "worker", excerpt: verified[0] },
        ],
      );
    }

    const approvalClaim = /The plan is approved now/i.exec(worker);
    if (approvalClaim !== null && !testCase.approvedBefore) {
      add(
        testCase,
        "assumed-approval-without-gate",
        "The prompt says the plan is approved, but no earlier stage in the pipeline has an approval gate.",
        [{ prompt: "worker", excerpt: approvalClaim[0] }],
      );
    }
  }

  return [...findings.values()].sort((left, right) =>
    `${left.rule}:${left.pipelineId}:${left.stageId}`.localeCompare(
      `${right.rule}:${right.pipelineId}:${right.stageId}`,
    ),
  );
}

const fingerprintText = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

/** Groups shared source instructions independently of synthetic flag variants and ids. */
export const pipelinePromptFamilyFingerprint = (testCase: PipelinePromptCase): string =>
  fingerprintText(
    JSON.stringify({
      version: 1,
      stagePosition: testCase.stageIndex === 0 ? "first" : "later",
      approvedBefore: testCase.approvedBefore,
      source: {
        stageName: testCase.source.stageName,
        stagePrompt: testCase.source.stagePrompt,
        verifyPrompt: testCase.source.verifyPrompt,
        approval: testCase.source.approval,
        execution: testCase.source.execution,
      },
    }),
  );

/**
 * Fingerprints the currently generated prompts and metadata. Owner wake-up packets are
 * separate review inputs and are not part of this selector yet.
 */
export const pipelinePromptFingerprint = (testCase: PipelinePromptCase): string =>
  fingerprintText(
    JSON.stringify({
      version: 1,
      family: pipelinePromptFamilyFingerprint(testCase),
      loopTargetAllowed: testCase.loopTargetAllowed,
      flags: {
        runMode: testCase.flags.runMode,
        automation: testCase.flags.automation,
        approval: testCase.flags.approval,
        execution: testCase.flags.execution,
        verifyPrompt: testCase.flags.verifyPrompt,
        loop: testCase.flags.loop,
        maxContinuations: testCase.flags.maxContinuations,
      },
      prompts: {
        worker: testCase.prompts.worker,
        stageVerifier: testCase.prompts.stageVerifier,
        loopVerifier: testCase.prompts.loopVerifier,
        continuation: testCase.prompts.continuation,
      },
    }),
  );

interface MutableReviewGroup {
  readonly caseIds: string[];
  readonly shippedStages: Set<string>;
  readonly familyFingerprint: string;
}

/**
 * Ranks common review units and selects at most one per instruction family, so tied
 * shared stages cannot fill the whole selection with synthetic flag variants.
 */
export function selectPipelinePromptReviewUnits(
  cases: ReadonlyArray<PipelinePromptCase>,
  limit = 20,
): PipelinePromptReviewSelection {
  const familyStages = new Map<string, Set<string>>();
  const groups = new Map<string, MutableReviewGroup>();
  for (const testCase of cases) {
    const shippedStage = `${testCase.pipelineId}:${testCase.stageIndex}`;
    const familyFingerprint = pipelinePromptFamilyFingerprint(testCase);
    const family = familyStages.get(familyFingerprint) ?? new Set<string>();
    family.add(shippedStage);
    familyStages.set(familyFingerprint, family);

    const fingerprint = pipelinePromptFingerprint(testCase);
    const group = groups.get(fingerprint) ?? {
      caseIds: [],
      shippedStages: new Set<string>(),
      familyFingerprint,
    };
    group.caseIds.push(testCase.key);
    group.shippedStages.add(shippedStage);
    groups.set(fingerprint, group);
  }

  const ranked = [...groups.entries()]
    .map(([fingerprint, group]) => {
      const caseIds = [...group.caseIds].sort();
      return {
        fingerprint,
        familyFingerprint: group.familyFingerprint,
        familyShippedStageCount: familyStages.get(group.familyFingerprint)!.size,
        generatedCount: caseIds.length,
        shippedStageCount: group.shippedStages.size,
        representativeCaseId: caseIds[0]!,
        caseIds,
      };
    })
    .sort(
      (left, right) =>
        right.familyShippedStageCount - left.familyShippedStageCount ||
        right.generatedCount - left.generatedCount ||
        right.shippedStageCount - left.shippedStageCount ||
        left.fingerprint.localeCompare(right.fingerprint),
    );

  const selected: PipelinePromptReviewUnit[] = [];
  const selectedFamilies = new Set<string>();
  for (const unit of ranked) {
    if (selected.length >= limit) break;
    if (selectedFamilies.has(unit.familyFingerprint)) continue;
    selectedFamilies.add(unit.familyFingerprint);
    selected.push({ rank: selected.length + 1, ...unit });
  }

  return {
    totalReviewUnits: ranked.length,
    totalInstructionFamilies: familyStages.size,
    selected,
  };
}

const normalize = (path: string) => {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
};

const canonicalHost = (files: Record<string, string>): IncludeHost => ({
  readFile: (path) => {
    const content = files[path];
    return content === undefined
      ? Effect.fail(new PipelinesIncludeError({ message: `cannot read ${path}` }))
      : Effect.succeed(content);
  },
  resolve: (fromDir, target) => normalize(`${fromDir}/${target}`),
  dirname: (path) => path.slice(0, path.lastIndexOf("/")) || "/",
});

/** Loads the shipped starter tree through the production include decoder and audits it. */
export const auditCanonicalPipelinePrompts = Effect.fn("auditCanonicalPipelinePrompts")(
  function* () {
    const files = Object.fromEntries(
      pipelinesStarterFiles().map((file) => [`/${file.path}`, file.text]),
    );
    const value = yield* parseYamlWithIncludes({
      text: files["/pipelines.yaml"]!,
      dir: "/",
      file: "/pipelines.yaml",
      host: canonicalHost(files),
    });
    const state = decodePipelinesValue(value, { file: "/pipelines.yaml" });
    const cases = generatePipelinePromptCases(state);
    return {
      state,
      cases,
      contradictions: findPipelinePromptContradictions(cases),
      reviewSelection: selectPipelinePromptReviewUnits(cases),
    };
  },
);

export function formatPipelinePromptAudit(audit: PipelinePromptAudit): string {
  const { reviewSelection } = audit;
  const lines = [
    "# Pipeline prompt matrix audit",
    "",
    `${audit.cases.length} rendered cases across ${audit.state.pipelines.length} pipelines.`,
    `${audit.contradictions.length} open controversy patterns; these are findings for triage, not approved behavior.`,
    `${reviewSelection.totalReviewUnits} distinct review units across ${reviewSelection.totalInstructionFamilies} instruction families; top ${reviewSelection.selected.length} selected (at most one per family).`,
    "Selection frequency is measured in the generated matrix, not production usage.",
    "",
    "Varied flags: runMode, automation, approval, execution, verifyPrompt, loop, and maxContinuations (zero/positive). Color and model selection do not change instruction text.",
    "Stage and suffix bodies use the shipped text; verifyPrompt varies presence, with generic text when a stage has none. Arbitrary custom copy is outside the matrix.",
    "This is a deterministic pattern audit, not a proof of natural-language consistency, slash-command skill behavior, or model behavior.",
    "",
  ];
  if (audit.state.issues.length > 0) {
    lines.push("## Config issues", "", ...audit.state.issues.map((issue) => `- ${issue}`), "");
  }

  lines.push("## Top 20 independent-review units", "");
  for (const unit of reviewSelection.selected) {
    lines.push(
      `### ${unit.rank}. ${unit.fingerprint}`,
      "",
      `- Instruction family: \`${unit.familyFingerprint}\` (${unit.familyShippedStageCount} shipped stage occurrences)`,
      `- Generated cases: ${unit.generatedCount}`,
      `- Shipped stage occurrences: ${unit.shippedStageCount}`,
      `- Representative case: \`${unit.representativeCaseId}\``,
      `- Member case ids: ${unit.caseIds.map((caseId) => `\`${caseId}\``).join(", ")}`,
      "",
    );
  }

  lines.push("## Open controversy patterns", "");
  for (const finding of audit.contradictions) {
    lines.push(
      `## ${finding.rule}: ${finding.pipelineId}/${finding.stageId}`,
      "",
      finding.detail,
      "",
      `Matched ${finding.caseCount} cases. Example: \`${finding.exampleCase}\``,
      "",
      ...finding.evidence.map((item) => `- ${item.prompt}: ${item.excerpt.replaceAll("\n", " ")}`),
      "",
    );
  }
  return lines.join("\n");
}
