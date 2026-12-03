import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { ComposerLastPromptChip } from "./ComposerLastPromptChip.fork";

const message = { id: "message:last", text: "first line\nsecond line" };

it("names the newest prompt in the thread and reveals it on click", async () => {
  const onReveal = vi.fn();
  await using screen = await render(
    <ComposerLastPromptChip message={message} size="sm" onReveal={onReveal} />,
  );
  const chip = screen.getByRole("button", { name: "Scroll to your last prompt" });
  await expect.element(chip).toBeInTheDocument();
  await expect.element(chip).toHaveTextContent("first line second line");
  await chip.click();
  expect(onReveal).toHaveBeenCalledOnce();
});

it("keeps a long prompt on one short line for the footer width measurement", async () => {
  const text =
    "Add an orchestrator service method that returns the prompt that started a thread, then surface it";
  await using screen = await render(
    <ComposerLastPromptChip message={{ ...message, text }} size="sm" onReveal={vi.fn()} />,
  );
  const label = screen.container.querySelector<HTMLElement>("[data-composer-control-label]");
  await expect.element(label!).toHaveTextContent("Add an orchestrator service method…");
  expect(label!.textContent!.length).toBeLessThan(60);
});
