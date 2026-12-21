import { describe, expect, it } from "vite-plus/test";

import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  pipelineStageModelSlugs,
  resolvePipelineStageModel,
  type PipelineModelSettings,
} from "@t3tools/shared/pipelineModel";

// Fork test for the cwd half of review finding 1: the stage mirror must resolve against the same
// cwd-resolved provider list the composer derivation uses (ChatView calls resolveProvidersForCwd
// with the thread's git cwd), not the raw provider list. Workspace snapshots swap a provider's
// whole model list per cwd (providerSkills.ts:225).

const instanceId = ProviderInstanceId.make("claude");
const driverKind = ProviderDriverKind.make("claudeAgent");

const provider = {
  instanceId,
  driver: driverKind,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-23T00:00:00.000Z",
  models: [
    { slug: "claude-sonnet-4-6", name: "Sonnet", isCustom: false, capabilities: null },
    { slug: "claude-haiku-4-5", name: "Haiku", isCustom: false, capabilities: null },
  ],
  workspaceSnapshots: [
    {
      cwd: "/ws/app",
      checkedAt: "2026-12-23T00:00:00.000Z",
      slashCommands: [],
      skills: [],
      models: [{ slug: "claude-opus-4-6", name: "Opus", isCustom: false, capabilities: null }],
    },
  ],
} as unknown as ServerProvider;

const settings: PipelineModelSettings = { providerInstances: {}, providerModelPreferences: null };

const slugsFor = (cwd: string | null) => {
  const resolved = resolveProvidersForCwd([provider], cwd);
  return pipelineStageModelSlugs(settings, {
    instanceId,
    driverKind,
    models: resolved[0]?.models ?? [],
  });
};

describe("stage model resolution against workspace catalogs (finding-1 cwd half)", () => {
  it("resolves against the cwd-resolved list, like the composer derivation", () => {
    const slugs = slugsFor("/ws/app");
    // the workspace catalog swaps the model list: opus resolvable, base-list models not
    expect(resolvePipelineStageModel("claude-opus", slugs)).toBe("claude-opus-4-6");
    expect(resolvePipelineStageModel("claude-haiku", slugs)).toBeNull();
    expect(resolvePipelineStageModel("claude-sonnet", slugs)).toBeNull();
  });

  it("falls back to the raw list when the cwd has no workspace snapshot", () => {
    const resolved = resolveProvidersForCwd([provider], "/other/dir");
    expect(resolved[0]).toBe(provider); // identity preserved when nothing changes
    const slugs = slugsFor("/other/dir");
    expect(resolvePipelineStageModel("claude-haiku", slugs)).toBe("claude-haiku-4-5");
    expect(resolvePipelineStageModel("claude-opus", slugs)).toBeNull();
  });

  it("keeps the raw list when no project is loaded (null cwd)", () => {
    expect(resolveProvidersForCwd([provider], null)[0]).toBe(provider);
    expect(resolvePipelineStageModel("claude-haiku", slugsFor(null))).toBe("claude-haiku-4-5");
  });
});
