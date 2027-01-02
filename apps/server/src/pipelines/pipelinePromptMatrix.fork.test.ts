import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  auditCanonicalPipelinePrompts,
  findPipelinePromptContradictions,
  formatPipelinePromptAudit,
  generatePipelinePromptCases,
  PIPELINE_PROMPT_MATRIX_CASE_MULTIPLIER,
  pipelinePromptFamilyFingerprint,
  pipelinePromptFingerprint,
  selectPipelinePromptReviewUnits,
  type PipelinePromptCase,
} from "./pipelinePromptMatrix.fork.ts";

const PLACEHOLDERS = ["{input}", "{stageId}", "{cycle}", "{maxCycles}", "{cycleReset}"];

const contractIssues = (testCase: PipelinePromptCase): ReadonlyArray<string> => {
  const issues: string[] = [];
  const check = (condition: boolean, message: string) => {
    if (!condition) issues.push(`${testCase.key}: ${message}`);
  };
  const { worker, stageVerifier, loopVerifier, continuation } = testCase.prompts;
  const prompts = [
    ["worker", worker],
    ["stageVerifier", stageVerifier],
    ["loopVerifier", loopVerifier],
    ["continuation", continuation],
  ] as const;

  for (const [kind, prompt] of prompts) {
    if (prompt === null) continue;
    for (const placeholder of PLACEHOLDERS) {
      check(!prompt.includes(placeholder), `${kind} leaves ${placeholder} unresolved`);
    }
  }

  for (const verdict of ["DONE", "FAILED", "WAITING"]) {
    check(worker.includes(`PIPELINE: ${verdict}`), `worker lacks PIPELINE: ${verdict}`);
  }
  check(!worker.includes("PIPELINE: VERIFIED"), "worker leaks the stage-verifier verdict");
  check(!worker.includes("PIPELINE: REJECTED"), "worker leaks the stage-verifier verdict");

  const autoRule = "This pipeline runs in auto mode";
  check(
    worker.includes(autoRule) === (testCase.flags.automation === "auto"),
    "autoStageSuffix does not match effective automation",
  );

  const hasLoopAppendix = worker.includes("This is cycle 2 of 3 of a loop run.");
  const expectsLoopAppendix = testCase.flags.loop && testCase.stageIndex === 0;
  check(hasLoopAppendix === expectsLoopAppendix, "loop appendix is on the wrong stage or run");
  if (expectsLoopAppendix) {
    const reset =
      testCase.flags.runMode === "owner"
        ? "The same request starts again in a fresh thread each cycle."
        : "The same request starts again with fresh provider context in the same thread each cycle.";
    check(worker.includes(reset), "loop appendix does not match runMode");
  }

  check((stageVerifier !== null) === testCase.flags.verifyPrompt, "stage verifier flag mismatch");
  if (stageVerifier !== null) {
    check(stageVerifier.includes("PIPELINE: VERIFIED"), "stage verifier lacks VERIFIED");
    check(stageVerifier.includes("PIPELINE: REJECTED"), "stage verifier lacks REJECTED");
    check(!stageVerifier.includes("PIPELINE: DONE"), "stage verifier leaks the worker verdict");
    check(!stageVerifier.includes("PIPELINE: FAILED"), "stage verifier leaks the worker verdict");
    check(!stageVerifier.includes("PIPELINE: WAITING"), "stage verifier leaks the worker verdict");
    check(
      !stageVerifier.includes("write a short report of this stage"),
      "stage verifier inherits the worker report rule",
    );
  }

  check((loopVerifier !== null) === testCase.flags.loop, "loop verifier flag mismatch");
  if (loopVerifier !== null) {
    for (const verdict of ["VERIFIED", "REJECTED", "DONE"]) {
      check(loopVerifier.includes(`PIPELINE: ${verdict}`), `loop verifier lacks ${verdict}`);
    }
    check(!loopVerifier.includes("PIPELINE: FAILED"), "loop verifier leaks FAILED");
    check(!loopVerifier.includes("PIPELINE: WAITING"), "loop verifier leaks WAITING");
    check(
      loopVerifier.includes("Do not change, create or delete any file"),
      "loop verifier can write",
    );
    check(
      !loopVerifier.includes("write a short report of this stage"),
      "loop verifier inherits the worker report rule",
    );
  }

  const expectsContinuation =
    testCase.flags.automation === "auto" &&
    testCase.flags.maxContinuations > 0 &&
    testCase.flags.execution === "thread";
  check((continuation !== null) === expectsContinuation, "continuation support mismatch");
  if (continuation !== null) {
    for (const verdict of ["DONE", "FAILED", "WAITING"]) {
      check(continuation.includes(`PIPELINE: ${verdict}`), `continuation lacks ${verdict}`);
    }
    check(!continuation.includes("PIPELINE: VERIFIED"), "continuation leaks VERIFIED");
    check(!continuation.includes("PIPELINE: REJECTED"), "continuation leaks REJECTED");
  }

  return issues;
};

it.effect("renders every canonical flag/stage combination with consistent prompt contracts", () =>
  Effect.gen(function* () {
    const audit = yield* auditCanonicalPipelinePrompts();
    assert.deepEqual(audit.state.issues, []);
    const stageCount = audit.state.pipelines.reduce(
      (count, pipeline) => count + pipeline.stages.length,
      0,
    );
    assert.strictEqual(audit.cases.length, stageCount * PIPELINE_PROMPT_MATRIX_CASE_MULTIPLIER);
    assert.strictEqual(
      new Set(audit.cases.map((testCase) => testCase.key)).size,
      audit.cases.length,
    );

    const issues = audit.cases.flatMap(contractIssues);
    assert.strictEqual(issues.length, 0, issues.slice(0, 30).join("\n"));
  }),
);

it.effect("keeps the canonical matrix free of known controversy patterns", () =>
  Effect.gen(function* () {
    const audit = yield* auditCanonicalPipelinePrompts();
    // The resolved baseline is intentionally empty; any new finding requires explicit triage.
    const expected: string[] = [];
    const actual = audit.contradictions.map(
      (finding) => `${finding.rule}:${finding.pipelineId}:${finding.stageId}`,
    );
    assert.deepEqual(actual.sort(), expected.sort());

    const caseKeys = new Set(audit.cases.map((testCase) => testCase.key));
    for (const finding of audit.contradictions) {
      assert.isTrue(finding.caseCount > 0);
      assert.isTrue(finding.evidence.length > 0);
      assert.isTrue(caseKeys.has(finding.exampleCase));
    }
    const report = formatPipelinePromptAudit(audit);
    assert.isTrue(report.includes(`${audit.cases.length} rendered cases`));
    for (const finding of audit.contradictions) {
      assert.isTrue(report.includes(`${finding.rule}: ${finding.pipelineId}/${finding.stageId}`));
    }
  }),
);

it.effect("does not flag intentional approval, human-choice, or local-only combinations", () =>
  Effect.gen(function* () {
    const audit = yield* auditCanonicalPipelinePrompts();
    const controls = new Set([
      "standard-plan:challenge-design",
      "standard-local:in-progress",
      "epic:dispatch",
    ]);
    const flagged = audit.contradictions.filter((finding) =>
      controls.has(`${finding.pipelineId}:${finding.stageId}`),
    );
    assert.deepEqual(flagged, []);
  }),
);

const reviewCase = (
  key: string,
  pipelineId: string,
  stageIndex = 0,
  worker = "Shared worker",
): PipelinePromptCase => ({
  key,
  pipelineId,
  stageId: "shared",
  stageIndex,
  approvedBefore: false,
  loopTargetAllowed: true,
  source: {
    stageName: "Shared",
    stagePrompt: worker,
    verifyPrompt: null,
    approval: false,
    execution: "thread",
  },
  flags: {
    runMode: "direct",
    automation: "manual",
    approval: false,
    execution: "thread",
    verifyPrompt: false,
    loop: false,
    maxContinuations: 0,
  },
  prompts: { worker, stageVerifier: null, loopVerifier: null, continuation: null },
});

it.effect("groups identical instructions and separates controversy-relevant metadata", () =>
  Effect.sync(() => {
    const first = reviewCase("b-case", "pipeline-b");
    const second = reviewCase("a-case", "pipeline-a");
    const later = reviewCase("later-case", "pipeline-a", 1);
    const approvalBase = reviewCase("approval-case", "pipeline-c");
    const approval = {
      ...approvalBase,
      flags: { ...approvalBase.flags, approval: true },
    };
    const selection = selectPipelinePromptReviewUnits([first, second, later, approval]);

    assert.strictEqual(selection.totalReviewUnits, 3);
    assert.strictEqual(selection.totalInstructionFamilies, 2);
    const shared = selection.selected.find((unit) => unit.caseIds.includes("a-case"))!;
    assert.strictEqual(shared.generatedCount, 2);
    assert.strictEqual(shared.shippedStageCount, 2);
    assert.deepEqual(shared.caseIds, ["a-case", "b-case"]);
    assert.strictEqual(shared.representativeCaseId, "a-case");
    assert.match(shared.fingerprint, /^[0-9a-f]{64}$/);
    assert.strictEqual(pipelinePromptFingerprint(first), pipelinePromptFingerprint(second));
    assert.isFalse(pipelinePromptFingerprint(first) === pipelinePromptFingerprint(later));
    assert.isFalse(pipelinePromptFingerprint(first) === pipelinePromptFingerprint(approval));
  }),
);

it.effect("selects at most one representative per instruction family", () =>
  Effect.sync(() => {
    const first = reviewCase("variant-a", "pipeline-a");
    const secondBase = reviewCase("variant-b", "pipeline-b");
    const second = {
      ...secondBase,
      flags: { ...secondBase.flags, automation: "auto" as const },
    };
    const other = reviewCase("other-case", "pipeline-c", 0, "Other");
    const selection = selectPipelinePromptReviewUnits([first, second, other], 2);

    assert.strictEqual(selection.totalReviewUnits, 3);
    assert.strictEqual(selection.totalInstructionFamilies, 2);
    assert.strictEqual(selection.selected.length, 2);
    assert.strictEqual(new Set(selection.selected.map((unit) => unit.familyFingerprint)).size, 2);
    assert.strictEqual(
      selection.selected.filter(
        (unit) => unit.familyFingerprint === pipelinePromptFamilyFingerprint(first),
      ).length,
      1,
    );
    assert.isTrue(selection.selected.some((unit) => unit.caseIds.includes("other-case")));
  }),
);

it.effect("ranks by family commonality, generated count, shipped stages, then fingerprint", () =>
  Effect.sync(() => {
    const high = ["h3", "h1", "h2"].map((key, index) =>
      reviewCase(key, `pipeline-high-${index}`, 0, "High"),
    );
    const second = ["s2", "s1"].map((key, index) =>
      reviewCase(key, `pipeline-second-${index}`, 0, "Second"),
    );
    const duplicate = [
      reviewCase("d2", "pipeline-duplicate", 0, "Duplicate"),
      reviewCase("d1", "pipeline-duplicate", 0, "Duplicate"),
    ];
    const tieA = reviewCase("tie-a", "pipeline-tie-a", 0, "Tie A");
    const tieB = reviewCase("tie-b", "pipeline-tie-b", 0, "Tie B");
    const cases = [...high, ...second, ...duplicate, tieA, tieB];

    const selection = selectPipelinePromptReviewUnits(cases, 4);
    assert.deepEqual(
      selection.selected.slice(0, 3).map((unit) => unit.fingerprint),
      [high, second, duplicate].map((group) => pipelinePromptFingerprint(group[0]!)),
    );
    const expectedTie = [
      pipelinePromptFingerprint(tieA),
      pipelinePromptFingerprint(tieB),
    ].sort()[0];
    assert.strictEqual(selection.selected[3]!.fingerprint, expectedTie);
    assert.deepEqual(
      selection.selected.map((unit) => unit.rank),
      [1, 2, 3, 4],
    );
    assert.deepEqual(
      selectPipelinePromptReviewUnits(cases, 4),
      selectPipelinePromptReviewUnits([...cases].reverse(), 4),
    );
  }),
);

it.effect("publishes a stable canonical top 20 with traceable member cases", () =>
  Effect.gen(function* () {
    const audit = yield* auditCanonicalPipelinePrompts();
    const selection = audit.reviewSelection;
    assert.strictEqual(selection.selected.length, 20);
    assert.isTrue(selection.totalReviewUnits > 20);
    assert.strictEqual(
      selection.totalReviewUnits,
      new Set(audit.cases.map((testCase) => pipelinePromptFingerprint(testCase))).size,
    );
    assert.strictEqual(
      selection.totalInstructionFamilies,
      new Set(audit.cases.map((testCase) => pipelinePromptFamilyFingerprint(testCase))).size,
    );
    assert.strictEqual(new Set(selection.selected.map((unit) => unit.familyFingerprint)).size, 20);

    const allCaseIds = new Set(audit.cases.map((testCase) => testCase.key));
    for (const [index, unit] of selection.selected.entries()) {
      assert.strictEqual(unit.rank, index + 1);
      assert.strictEqual(unit.generatedCount, unit.caseIds.length);
      assert.strictEqual(new Set(unit.caseIds).size, unit.caseIds.length);
      assert.deepEqual(unit.caseIds, [...unit.caseIds].sort());
      assert.strictEqual(unit.representativeCaseId, unit.caseIds[0]);
      assert.isTrue(unit.shippedStageCount > 0);
      assert.isTrue(unit.shippedStageCount <= unit.generatedCount);
      for (const caseId of unit.caseIds) assert.isTrue(allCaseIds.has(caseId));

      if (index > 0) {
        const previous = selection.selected[index - 1]!;
        const ordered =
          previous.familyShippedStageCount > unit.familyShippedStageCount ||
          (previous.familyShippedStageCount === unit.familyShippedStageCount &&
            previous.generatedCount > unit.generatedCount) ||
          (previous.familyShippedStageCount === unit.familyShippedStageCount &&
            previous.generatedCount === unit.generatedCount &&
            previous.shippedStageCount > unit.shippedStageCount) ||
          (previous.familyShippedStageCount === unit.familyShippedStageCount &&
            previous.generatedCount === unit.generatedCount &&
            previous.shippedStageCount === unit.shippedStageCount &&
            previous.fingerprint.localeCompare(unit.fingerprint) < 0);
        assert.isTrue(ordered, `rank ${index + 1} is out of order`);
      }
    }

    assert.deepEqual(selectPipelinePromptReviewUnits([...audit.cases].reverse()), selection);
    const report = formatPipelinePromptAudit(audit);
    assert.isTrue(report.includes("## Top 20 independent-review units"));
    for (const unit of selection.selected) {
      assert.isTrue(report.includes(unit.fingerprint));
      assert.isTrue(report.includes(unit.familyFingerprint));
      for (const caseId of unit.caseIds) assert.isTrue(report.includes(caseId));
    }
  }),
);

it.effect("suppresses nested-starter findings only when the service rejects the target", () =>
  Effect.sync(() => {
    const allowed = reviewCase("allowed", "loop", 0, "Start one loop run with pipeline_run_start");
    const rejected = {
      ...reviewCase(
        "rejected",
        "loop-direct",
        0,
        "Start one direct loop run with pipeline_run_start",
      ),
      loopTargetAllowed: false,
    };
    const cases = [allowed, rejected].map((testCase) => ({
      ...testCase,
      flags: { ...testCase.flags, loop: true },
    }));
    const findings = findPipelinePromptContradictions(cases);
    assert.lengthOf(findings, 1);
    assert.equal(findings[0]!.pipelineId, "loop");
    assert.equal(findings[0]!.rule, "nested-loop-starter");
  }),
);

it.effect("uses no fallback prompt when YAML prompt templates are missing", () =>
  Effect.gen(function* () {
    const audit = yield* auditCanonicalPipelinePrompts();
    const cases = generatePipelinePromptCases({
      ...audit.state,
      loopSuffix: null,
      loopVerifyPrompt: null,
      stageVerifyPrompt: null,
    });
    const firstLoop = cases.find((testCase) => testCase.flags.loop && testCase.stageIndex === 0)!;
    assert.isFalse(firstLoop.prompts.worker.includes("This is cycle"));
    assert.isFalse(firstLoop.prompts.worker.includes("## Progress so far"));
    assert.strictEqual(firstLoop.prompts.loopVerifier, null);
    const firstStageVerification = cases.find((testCase) => testCase.flags.verifyPrompt)!;
    assert.strictEqual(firstStageVerification.prompts.stageVerifier, null);
  }),
);
