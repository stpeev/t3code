import { WorkflowIcon } from "lucide-react";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ComposerBanner } from "./ComposerBanner";
import { ComposerBannerStack, type ComposerBannerStackItem } from "./ComposerBannerStack";

const item = (id: string): ComposerBannerStackItem => ({
  id,
  variant: "default",
  icon: <WorkflowIcon />,
  title: `Notice ${id}`,
});

function StackFixture(props: {
  withTopDrawer?: boolean;
  withReadAloudSibling?: boolean;
  withComposerInput?: boolean;
}) {
  return (
    <form data-chat-composer-form="true">
      <style>{`[data-composer-banner-stack="true"] { height: 200px; }`}</style>
      <ComposerBanner.Dock>
        <ComposerBanner.Column>
          <ComposerBannerStack items={[item("a"), item("b"), item("c")]} />
          {props.withReadAloudSibling ? (
            <ComposerBanner.Attachment data-testid="read-aloud-sibling" style={{ height: 200 }} />
          ) : null}
          {props.withTopDrawer ? <div data-chat-composer-top-drawer="true" /> : null}
        </ComposerBanner.Column>
      </ComposerBanner.Dock>
      {props.withComposerInput ? (
        <div data-testid="composer-input" style={{ height: 120 }} />
      ) : null}
    </form>
  );
}

/** The banner column: the one div whose direct children are the stack items. */
const columnOf = (container: HTMLElement) =>
  container.querySelector<HTMLElement>('div:has(> [data-composer-banner-stack="true"])')!;

const readAloudSiblingOf = (container: HTMLElement) =>
  container.querySelector<HTMLElement>('[data-testid="read-aloud-sibling"]')!;

describe("composer banner stack height cap (fork index.fork.css)", () => {
  it("caps and scrolls the stack on a phone viewport", async () => {
    await page.viewport(390, 844);
    await using screen = await render(<StackFixture />);
    const column = columnOf(screen.container);
    const style = getComputedStyle(column);
    // 30dvh of an 844px-high viewport, with rounding tolerance.
    expect(parseFloat(style.maxHeight)).toBeGreaterThan(200);
    expect(parseFloat(style.maxHeight)).toBeLessThan(300);
    expect(style.overflowY).toBe("auto");
    // Three 200px notices overflow the cap, so the column actually scrolls.
    expect(column.scrollHeight).toBeGreaterThan(column.clientHeight);
  });

  it("keeps read-aloud siblings from shrinking inside the phone cap", async () => {
    await page.viewport(390, 844);
    await using screen = await render(<StackFixture withReadAloudSibling />);
    const column = columnOf(screen.container);
    const sibling = readAloudSiblingOf(screen.container);
    expect(getComputedStyle(sibling).flexShrink).toBe("0");
    expect(sibling.getBoundingClientRect().height).toBe(200);
    expect(column.scrollHeight).toBeGreaterThan(column.clientHeight);
  });

  it("leaves the stack uncapped on a desktop viewport", async () => {
    await page.viewport(1280, 800);
    await using screen = await render(<StackFixture />);
    const style = getComputedStyle(columnOf(screen.container));
    expect(style.maxHeight).toBe("none");
    expect(style.overflowY).toBe("visible");
  });

  it("does not cap the column while the pending-question top drawer is open", async () => {
    await page.viewport(390, 844);
    await using screen = await render(<StackFixture withTopDrawer withReadAloudSibling />);
    const style = getComputedStyle(columnOf(screen.container));
    expect(style.maxHeight).toBe("none");
    expect(getComputedStyle(readAloudSiblingOf(screen.container)).flexShrink).toBe("1");
  });

  it("keeps the composer input on screen under accumulated banners on a phone viewport", async () => {
    await page.viewport(390, 844);
    await using screen = await render(<StackFixture withReadAloudSibling withComposerInput />);
    const column = columnOf(screen.container);
    const input = screen.container.querySelector<HTMLElement>('[data-testid="composer-input"]')!;
    // 800px of banners (three 200px notices plus a 200px read-aloud bar) would push the input
    // below the 844px phone viewport uncapped; the cap makes the column scroll instead.
    expect(column.getBoundingClientRect().height).toBeLessThanOrEqual(253.2 + 1);
    expect(input.getBoundingClientRect().bottom).toBeLessThanOrEqual(844);
  });
});
