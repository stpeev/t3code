import {
  deriveLatestContextWindowSnapshot,
  type ContextWindowSnapshot,
} from "@t3tools/client-runtime/context-window";
import { ProviderThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadTokenUsageSnapshot } from "@t3tools/contracts/providerRuntime";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { useChatViewFork } from "./ChatView.fork";

const contextUsage: ThreadTokenUsageSnapshot = {
  usedTokens: 68_000,
  maxTokens: 200_000,
  totalProcessedTokens: 420_000,
  inputTokens: 67_500,
  outputTokens: 500,
  compactsAutomatically: true,
  autoCompactThreshold: 167_000,
  toolUses: 12,
};

function snapshot(): ContextWindowSnapshot {
  const derived = deriveLatestContextWindowSnapshot([], undefined, {
    id: ProviderThreadId.make("provider-thread"),
    contextUsage,
    updatedAt: DateTime.makeUnsafe("2026-08-23T00:00:00.000Z"),
  });
  if (!derived) throw new Error("expected a snapshot");
  return derived;
}

/** Renders the real fork hook and exposes the banner it derives as text. */
function Probe({ activeContextWindow }: { activeContextWindow: ContextWindowSnapshot | null }) {
  const { contextUsageStatusBanner } = useChatViewFork({
    routeThreadKey: "thread-1",
    activeContextWindow,
    serverProjection: null,
    manualCompactionProviderAvailable: false,
    compactDisabled: false,
    compactDisabledReason: null,
    composerRef: { current: null },
  });
  return <div data-testid="banner">{contextUsageStatusBanner?.title ?? "none"}</div>;
}

const bannerText = (container: HTMLElement) =>
  container.querySelector('[data-testid="banner"]')?.textContent;

describe("context usage status banner visibility (fork issue #3)", () => {
  it("hides the banner on a phone viewport even with an active context window", async () => {
    await page.viewport(390, 844);
    await using screen = await render(<Probe activeContextWindow={snapshot()} />);
    expect(bannerText(screen.container)).toBe("none");
  });

  it("keeps the banner on a desktop viewport", async () => {
    await page.viewport(1280, 800);
    await using screen = await render(<Probe activeContextWindow={snapshot()} />);
    expect(bannerText(screen.container)).toBe("68k of 200k");
  });

  it("stays hidden without an active context window on desktop", async () => {
    await page.viewport(1280, 800);
    await using screen = await render(<Probe activeContextWindow={null} />);
    expect(bannerText(screen.container)).toBe("none");
  });
});
