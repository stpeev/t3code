import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../test/render";
import { RightPanelPopout } from "./components/RightPanelPopout.fork";
import { Popover, PopoverContent, PopoverTrigger } from "./components/ui/popover";
import { useRightPanelPopoutStore } from "./rightPanelPopoutStore.fork";
import {
  closeRightPanelPopout,
  getFocusedRightPanelPopout,
  openRightPanelPopout,
  useFocusedRightPanelPopout,
} from "./rightPanelPopoutWindow.fork";

function Probe() {
  const popout = useFocusedRightPanelPopout();
  return <output>{popout === null ? "none" : "focused"}</output>;
}

/** window.open is popup-blocked without a user gesture, so stand in an iframe's window. */
function openFakePopoutWindow() {
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  const fakeWindow = iframe.contentWindow as unknown as Window;
  const originalOpen = window.open;
  window.open = (() => fakeWindow) as typeof window.open;
  const opened = openRightPanelPopout(null, { onClosed: () => {}, onBoundsChange: () => {} });
  window.open = originalOpen;
  return { iframe, fakeWindow, opened };
}

function setPopoutHasFocus(fakeWindow: Window, focused: boolean) {
  Object.defineProperty(fakeWindow.document, "hasFocus", {
    configurable: true,
    value: () => focused,
  });
}

describe("useFocusedRightPanelPopout", () => {
  it("follows focus between the main window and the popout, including a blur that arrives before the popout's focus", async () => {
    await using screen = await render(<Probe />, { router: false });
    await expect.element(screen.getByRole("status")).toHaveTextContent("none");

    const { iframe, fakeWindow, opened } = openFakePopoutWindow();
    expect(opened).not.toBeNull();
    try {
      // The main window can report blur before the popout reports focus; the popout's own
      // focus event must still wake the hook.
      window.dispatchEvent(new Event("blur"));
      await expect.element(screen.getByRole("status")).toHaveTextContent("none");

      setPopoutHasFocus(fakeWindow, true);
      fakeWindow.dispatchEvent(new Event("focus"));
      await expect.element(screen.getByRole("status")).toHaveTextContent("focused");
      expect(getFocusedRightPanelPopout()?.window).toBe(fakeWindow);

      setPopoutHasFocus(fakeWindow, false);
      window.dispatchEvent(new Event("focus"));
      await expect.element(screen.getByRole("status")).toHaveTextContent("none");
    } finally {
      fakeWindow.dispatchEvent(new Event("pagehide"));
      closeRightPanelPopout();
      iframe.remove();
    }
    expect(getFocusedRightPanelPopout()).toBeNull();
  });
});

describe("RightPanelPopout", () => {
  it("portals the panel's popups into the popout window, not the main one", async () => {
    const { iframe, fakeWindow, opened } = openFakePopoutWindow();
    expect(opened).not.toBeNull();
    useRightPanelPopoutStore.getState().popOut();

    try {
      // The popout draws whatever panel it is given; no route renders inside it.
      await using _screen = await render(
        <RightPanelPopout title="Panel">
          <Popover defaultOpen>
            <PopoverTrigger>Comparison target</PopoverTrigger>
            <PopoverContent>Panel popup</PopoverContent>
          </Popover>
        </RightPanelPopout>,
        { router: false },
      );

      await vi.waitFor(() =>
        expect(fakeWindow.document.querySelector('[data-slot="popover-popup"]')).not.toBeNull(),
      );
      // A popup left in the main window opens on the other screen, behind the popout.
      expect(document.querySelector('[data-slot="popover-popup"]')).toBeNull();
    } finally {
      fakeWindow.dispatchEvent(new Event("pagehide"));
      closeRightPanelPopout();
      useRightPanelPopoutStore.getState().dock();
      iframe.remove();
    }
  });
});
