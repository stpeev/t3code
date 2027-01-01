import type { PipelineDefinition, PipelineStage } from "@t3tools/contracts/pipeline";
import { PipelineId, PipelineStageId } from "@t3tools/contracts/pipeline";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { PipelineBannerActions } from "./useComposerPipelineBanner.fork";

const makeStage = (id: string, name: string): PipelineStage => ({
  id: PipelineStageId.make(id),
  name,
  prompt: `Run ${id}`,
});

const plan = makeStage("plan", "Plan");
const review = makeStage("review", "Review");
const followups = makeStage("followups", "Follow-ups");

const pipeline: PipelineDefinition = {
  id: PipelineId.make("standard"),
  name: "Standard",
  stages: [plan, review, followups],
  automation: "manual",
};

const baseProps = {
  pipeline,
  stage: review,
  next: followups,
  canOperate: true,
  busy: false,
  pending: false,
  startBlockedReason: null,
  automation: "manual" as const,
  onRunStage: () => {},
  onLeavePipeline: () => {},
  onToggleAutomation: () => {},
};

const buttonByText = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll("button")].find((button) => button.textContent?.includes(text));

const menuItemByText = (text: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((element) =>
    element.textContent?.includes(text),
  );

const openMenu = async (container: HTMLElement) =>
  act(() => container.querySelector<HTMLElement>('[aria-label="Pipeline actions"]')!.click());

describe("PipelineBannerActions", () => {
  it("desktop keeps the inline Next button and starts the stage from it", async () => {
    const onRunStage = vi.fn();
    await using screen = await render(
      <PipelineBannerActions {...baseProps} isMobileViewport={false} onRunStage={onRunStage} />,
    );
    const button = buttonByText(screen.container, "Next: Follow-ups");
    expect(button).toBeDefined();
    await act(() => button!.click());
    expect(onRunStage).toHaveBeenCalledWith(followups);
  });

  it("mobile folds Next into the menu and starts the stage from there", async () => {
    const onRunStage = vi.fn();
    await using screen = await render(
      <PipelineBannerActions {...baseProps} isMobileViewport={true} onRunStage={onRunStage} />,
    );
    expect(buttonByText(screen.container, "Next: Follow-ups")).toBeUndefined();
    await openMenu(screen.container);
    const item = menuItemByText("Next: Follow-ups");
    expect(item).toBeDefined();
    await act(() => item!.click());
    expect(onRunStage).toHaveBeenCalledWith(followups);
  });

  it("mobile shows the blocked reason on the menu's Next item", async () => {
    await using screen = await render(
      <PipelineBannerActions
        {...baseProps}
        isMobileViewport={true}
        startBlockedReason="Wait for the current turn to end."
      />,
    );
    await openMenu(screen.container);
    const item = menuItemByText("Next: Follow-ups");
    expect(item).toBeDefined();
    expect(item!.getAttribute("aria-disabled")).toBe("true");
    expect(item!.textContent).toContain("Wait for the current turn to end.");
  });

  it("mobile keeps Leave pipeline when the pipeline is on its last stage", async () => {
    const onLeavePipeline = vi.fn();
    await using screen = await render(
      <PipelineBannerActions
        {...baseProps}
        next={null}
        isMobileViewport={true}
        onLeavePipeline={onLeavePipeline}
      />,
    );
    await openMenu(screen.container);
    expect(menuItemByText("Next:")).toBeUndefined();
    const leave = menuItemByText("Leave pipeline");
    expect(leave).toBeDefined();
    await act(() => leave!.click());
    expect(onLeavePipeline).toHaveBeenCalled();
  });

  it("desktop menu carries no Next item — the inline button has it", async () => {
    await using screen = await render(
      <PipelineBannerActions {...baseProps} isMobileViewport={false} />,
    );
    await openMenu(screen.container);
    expect(menuItemByText("Next: Follow-ups")).toBeUndefined();
    expect(menuItemByText("Run another stage")).toBeDefined();
    expect(menuItemByText("Leave pipeline")).toBeDefined();
  });

  it("mobile wraps a long blocked reason without horizontal menu overflow", async () => {
    await page.viewport(390, 844);
    await using screen = await render(
      <PipelineBannerActions
        {...baseProps}
        isMobileViewport={true}
        startBlockedReason="Answer the agent's pending request first."
      />,
    );
    await openMenu(screen.container);
    expect(menuItemByText("Next: Follow-ups")).toBeDefined();
    const scroller = document.querySelector<HTMLElement>('[data-slot="menu-popup"] > div');
    expect(scroller).not.toBeNull();
    expect(scroller!.scrollWidth).toBeLessThanOrEqual(scroller!.clientWidth + 1);
  });
});
