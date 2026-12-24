import { describe, expect, it } from "vite-plus/test";

import { extractVibeElicitationForm } from "./vibeAcp.fork.ts";

type ElicitationRequest = Parameters<typeof extractVibeElicitationForm>[0];

const request = (
  properties: Record<string, unknown>,
  required: ReadonlyArray<string> = Object.keys(properties),
): ElicitationRequest =>
  ({
    mode: "form",
    sessionId: "session-id",
    message: "User input required",
    requestedSchema: { type: "object", properties, required },
  }) as ElicitationRequest;

const choice = {
  type: "string",
  title: "Direction",
  description: "Which direction?",
  oneOf: [
    { const: "left", title: "Go left" },
    { const: "right", title: "Go right" },
  ],
};

const multiChoice = {
  type: "array",
  title: "Extras",
  description: "Which extras?",
  items: {
    anyOf: [
      { const: "docs", title: "Docs" },
      { const: "tests", title: "Tests" },
    ],
  },
};

describe("Vibe ACP question form", () => {
  it("offers and submits a custom answer for a fixed-choice question", () => {
    const form = extractVibeElicitationForm(request({ q0: choice }));

    expect(form?.questions[0]?.allowCustomAnswer).toBeUndefined();
    expect(form?.respond({ q0: "I need more context first" })).toEqual({
      action: "accept",
      content: { q0: "I need more context first" },
    });
  });

  it("adapts a custom multi-select answer to Vibe's array response", () => {
    const form = extractVibeElicitationForm(request({ q0: multiChoice }));

    expect(form?.questions[0]).toMatchObject({
      multiSelect: true,
      allowCustomAnswer: true,
    });
    expect(form?.respond({ q0: "I need more context first" })).toEqual({
      action: "accept",
      content: { q0: ["I need more context first"] },
    });
    expect(form?.respond({ q0: ["docs"] })).toEqual({
      action: "accept",
      content: { q0: ["docs"] },
    });
  });

  it("keeps a required minimum of selections fixed", () => {
    const form = extractVibeElicitationForm(request({ q0: { ...multiChoice, minItems: 2 } }));

    expect(form?.questions[0]?.allowCustomAnswer).toBe(false);
    expect(form?.respond({ q0: "I need more context first" })).toEqual({ action: "cancel" });
  });

  it("leaves unrelated forms to the generic mapper", () => {
    expect(
      extractVibeElicitationForm(
        request({ q0: { type: "string", title: "Name", description: "Who?" } }),
      ),
    ).toBeUndefined();
  });
});
