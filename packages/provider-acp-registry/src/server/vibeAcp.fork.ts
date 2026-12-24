import type { AcpAdapterFlavor } from "@t3tools/provider-acp/server/adapter";
import { parseElicitationForm } from "@t3tools/provider-acp/server/elicitationForm";

const optionValue = (option: { readonly label: string; readonly value?: string | undefined }) =>
  option.value ?? option.label;

// Vibe accepts out-of-label answers even when hideOther is set. Its multi-select wire value is an
// array, while the shared question draft represents a custom answer as one string.
export const extractVibeElicitationForm: NonNullable<AcpAdapterFlavor["extractElicitationForm"]> = (
  request,
) => {
  if (request.mode !== "form") return undefined;
  const parsed = parseElicitationForm(request.requestedSchema, request.message, {
    allowOther: true,
  });
  if (
    parsed === undefined ||
    parsed.questions.length === 0 ||
    !parsed.questions.every((question) => question.options.length > 0)
  ) {
    return undefined;
  }

  const customMultiSelectIds = new Set(
    parsed.questions
      .filter((question) => question.multiSelect === true && question.minSelections === undefined)
      .map((question) => question.id),
  );

  return {
    questions: parsed.questions.map((question) =>
      customMultiSelectIds.has(question.id) ? { ...question, allowCustomAnswer: true } : question,
    ),
    respond: (answers) => {
      const customMultiSelectAnswers = new Map<string, string>();
      const parserAnswers = new Map<string, unknown>(Object.entries(answers));
      for (const question of parsed.questions) {
        if (!customMultiSelectIds.has(question.id)) continue;
        const answer = answers[question.id];
        if (typeof answer !== "string" || answer.trim().length === 0) continue;
        const firstOption = question.options[0];
        if (firstOption === undefined) continue;
        customMultiSelectAnswers.set(question.id, answer);
        // Let the shared validator check the rest of the form with a valid selection; replace it below.
        parserAnswers.set(question.id, [optionValue(firstOption)]);
      }
      const content = parsed.content(Object.fromEntries(parserAnswers));
      if (content === undefined) return { action: "cancel" } as const;
      for (const [questionId, answer] of customMultiSelectAnswers) {
        Object.defineProperty(content, questionId, {
          value: [answer],
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return { action: "accept", content } as const;
    },
  };
};
