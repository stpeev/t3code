import { describe, expect, it } from "@effect/vitest";
import { isOrchestrationV2HeldRun } from "./orchestrationV2Timeline.ts";

describe("isOrchestrationV2HeldRun", () => {
  it("marks a queued run as held", () => {
    expect(isOrchestrationV2HeldRun({ status: "queued" } as never)).toBe(true);
    expect(isOrchestrationV2HeldRun({ status: "running" } as never)).toBe(false);
  });
});
