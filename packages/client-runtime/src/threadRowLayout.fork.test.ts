import { describe, expect, it } from "vite-plus/test";
import {
  MOBILE_DEFAULT_STORED_LAYOUT,
  resolveSidebarRowLayout,
  resolveSidebarRowLines,
  setSidebarRowTokenForm,
  storedSidebarRowLayout,
} from "./threadRowLayout.ts";

const ids = (tokens: ReadonlyArray<{ id: string }> | null) => tokens?.map((token) => token.id);

describe("thread row lines", () => {
  const layout = resolveSidebarRowLayout({
    top: ["projectIcon", "projectName", "spacer"],
    middle: ["title"],
    bottom: ["branch", "spacer", "agents", "pipelineStage"],
  });
  const resolve = (hasBranch: boolean, keepLines: ReadonlyArray<"middle" | "bottom"> = []) =>
    resolveSidebarRowLines({
      lines: layout,
      titleLine: "middle",
      keepLines,
      hasContent: (token) => token.id === "title" || (token.id === "branch" && hasBranch),
    });

  it("folds a line with only agents and spacers, and moves its agents to the title's line", () => {
    const lines = resolve(false);
    expect(lines.bottom).toBeNull();
    expect(ids(lines.middle)).toEqual(["title", "agents"]);
    expect(ids(resolve(true).bottom)?.slice(0, 3)).toEqual(["branch", "spacer", "agents"]);
  });

  it("keeps a kept line with items, a spacer included, but never one with nothing on it", () => {
    expect(resolve(false, ["bottom"]).bottom).not.toBeNull();
    const empty = resolveSidebarRowLines({
      lines: { ...layout, bottom: [] },
      titleLine: "middle",
      keepLines: ["bottom"],
      hasContent: () => true,
    });
    expect(empty.bottom).toBeNull();
    const spacerOnly = {
      ...layout,
      bottom: [{ id: "spacer" as const, form: null, key: "spacer-9" }],
    };
    const hasContent = () => false;
    expect(
      resolveSidebarRowLines({
        lines: spacerOnly,
        titleLine: "middle",
        keepLines: ["bottom"],
        hasContent,
      }).bottom,
    ).not.toBeNull();
    expect(
      resolveSidebarRowLines({ lines: spacerOnly, titleLine: "middle", keepLines: [], hasContent })
        .bottom,
    ).toBeNull();
  });
});

describe("mobile thread row defaults", () => {
  it("saves an unchanged mobile layout as empty, so later default changes reach it", () => {
    const layout = resolveSidebarRowLayout({}, MOBILE_DEFAULT_STORED_LAYOUT);
    expect(ids(layout.top)).toEqual(["projectIcon", "title", "time"]);
    expect(storedSidebarRowLayout(layout, MOBILE_DEFAULT_STORED_LAYOUT)).toEqual({});
  });

  // The list carries no pipeline state, so the item would only add an empty shape to every card.
  it("keeps the pipeline stage hidden", () => {
    expect(ids(resolveSidebarRowLayout({}, MOBILE_DEFAULT_STORED_LAYOUT).hidden)).toContain(
      "pipelineStage",
    );
  });
});

describe("pipeline stage item", () => {
  // On the title's line the chip takes the width the title would have used.
  it("sits in the meta band by default, so the title keeps its width", () => {
    const layout = resolveSidebarRowLayout({});
    expect(ids(layout.middle)).toEqual(["title"]);
    expect(ids(layout.bottom)).toEqual([
      "environment",
      "pipelineStage",
      "spacer",
      "terminals",
      "subagents",
      "pullRequest",
      "issues",
      "agents",
    ]);
  });

  it("reaches a layout saved before the item existed, on its default line", () => {
    const layout = resolveSidebarRowLayout({ top: ["title"], bottom: ["environment"] });
    expect(ids(layout.bottom)?.slice(0, 2)).toEqual(["environment", "pipelineStage"]);
  });

  // A thread no pipeline runs has no stage, so a line holding only the stage folds away.
  it("folds a line it alone fills when the thread runs no pipeline", () => {
    const lines = resolveSidebarRowLines({
      lines: {
        top: [],
        middle: [{ id: "title", form: null, key: "title" }],
        bottom: [{ id: "pipelineStage", form: null, key: "pipelineStage" }],
      },
      titleLine: "middle",
      keepLines: [],
      hasContent: (token) => token.id === "title",
    });
    expect(lines.bottom).toBeNull();
  });
});

describe("item forms", () => {
  it("saves Environment as icon only, and keeps an unchanged layout saved as empty", () => {
    const layout = resolveSidebarRowLayout({});
    expect(storedSidebarRowLayout(layout)).toEqual({});
    const stored = storedSidebarRowLayout(setSidebarRowTokenForm(layout, "environment", "compact"));
    expect(stored.bottom?.[0]).toBe("environment:compact");
    expect(resolveSidebarRowLayout(stored).bottom[0]?.form).toBe("compact");
  });
});
