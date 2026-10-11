import { describe, expect, it } from "vite-plus/test";
import {
  HTML_RENDER_SELECTION_SCRIPT,
  injectHtmlRenderBootstrap,
  injectHtmlRenderSelectionReporter,
  readHtmlRenderSelection,
} from "./htmlRender.ts";

describe("injectHtmlRenderSelectionReporter", () => {
  it("adds the upstream reporter to a page that already has the bootstrap", () => {
    const stored = injectHtmlRenderBootstrap("<!doctype html><html><head></head><body>x</body>");
    const served = injectHtmlRenderSelectionReporter(stored);
    expect(served.match(/<script>/g)).toHaveLength(2);
    expect(served.match(/<style id="t3-theme">/g)).toHaveLength(1);
    expect(served).toContain(HTML_RENDER_SELECTION_SCRIPT);
  });
});

describe("readHtmlRenderSelection", () => {
  const notification = (params: unknown) => ({
    jsonrpc: "2.0",
    method: "t3/notifications/selection",
    params,
  });

  it("reads a selection and a cleared one", () => {
    expect(
      readHtmlRenderSelection(notification({ text: "a\nbc", left: 4, top: 10, bottom: 28 })),
    ).toEqual({ text: "a\nbc", left: 4, top: 10, bottom: 28 });
    expect(
      readHtmlRenderSelection(notification({ text: " ", left: 4, top: 10, bottom: 28 })),
    ).toBeNull();
  });

  it("ignores other messages and malformed selections", () => {
    expect(readHtmlRenderSelection({ jsonrpc: "2.0", method: "ui/open-link" })).toBeUndefined();
    expect(readHtmlRenderSelection(notification(undefined))).toBeUndefined();
    expect(
      readHtmlRenderSelection(notification({ text: "abc", left: Number.NaN, top: 10, bottom: 28 })),
    ).toBeUndefined();
    expect(
      readHtmlRenderSelection(
        notification({ text: "x".repeat(8002), left: 4, top: 10, bottom: 28 }),
      ),
    ).toBeUndefined();
  });
});
