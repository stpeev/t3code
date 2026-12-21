import { describe, expect, it } from "vite-plus/test";

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import {
  pipelineStageModelSlugs,
  resolvePipelineStageModel,
  type PipelineModelInstance,
  type PipelineModelSettings,
} from "./pipelineModel.fork.ts";

const instanceId = ProviderInstanceId.make("claude");

const instance = (
  models: ReadonlyArray<{ slug: string; isCustom?: boolean }>,
): PipelineModelInstance => ({
  instanceId,
  driverKind: ProviderDriverKind.make("claudeAgent"),
  models,
});

const settingsWithCustomModels = (customModels: unknown): PipelineModelSettings => ({
  providerInstances: {
    [instanceId]: { config: { customModels } },
  },
});

describe("resolvePipelineStageModel", () => {
  it("prefers an exact slug over prefix candidates", () => {
    expect(
      resolvePipelineStageModel("claude-haiku-4-5", ["claude-haiku-4-5", "claude-haiku"]),
    ).toBe("claude-haiku-4-5");
    expect(resolvePipelineStageModel("claude-haiku", ["claude-haiku", "claude-haiku-4-5"])).toBe(
      "claude-haiku",
    );
  });

  it("resolves an unambiguous prefix on the full slug", () => {
    expect(
      resolvePipelineStageModel("claude-haiku", ["claude-sonnet-4-6", "claude-haiku-4-5"]),
    ).toBe("claude-haiku-4-5");
    expect(resolvePipelineStageModel("openai.gpt-6", ["openai.gpt-6-astra"])).toBe(
      "openai.gpt-6-astra",
    );
  });

  it("matches a prefix on the final /-segment", () => {
    expect(resolvePipelineStageModel("claude-haiku", ["anthropic/claude-haiku-4-5"])).toBe(
      "anthropic/claude-haiku-4-5",
    );
  });

  it("matches literally, without provider-prefix stripping", () => {
    expect(resolvePipelineStageModel("gpt-6", ["openai.gpt-6-astra", "gpt-6-astra"])).toBe(
      "gpt-6-astra",
    );
  });

  it("returns null for an ambiguous prefix", () => {
    expect(
      resolvePipelineStageModel("claude-haiku", ["claude-haiku-4-5", "claude-haiku-3-5"]),
    ).toBeNull();
  });

  it("returns null for zero matches and for an empty list", () => {
    expect(resolvePipelineStageModel("claude-opus", ["claude-haiku-4-5"])).toBeNull();
    expect(resolvePipelineStageModel("claude-haiku", [])).toBeNull();
  });

  it("does not match mid-slug or without a separator boundary", () => {
    expect(resolvePipelineStageModel("haiku", ["claude-haiku-4-5"])).toBeNull();
    expect(resolvePipelineStageModel("claude-haiku4", ["claude-haiku-4-5"])).toBeNull();
    expect(resolvePipelineStageModel("claude-haiku-4-5", ["claude-haiku-4-5"])).toBe(
      "claude-haiku-4-5",
    );
  });

  it("is order-independent", () => {
    const slugs = ["claude-sonnet-4-6", "claude-haiku-4-5", "claude-opus-4-6"];
    const reversed = [...slugs].reverse();
    expect(resolvePipelineStageModel("claude-haiku", slugs)).toBe(
      resolvePipelineStageModel("claude-haiku", reversed),
    );
    expect(resolvePipelineStageModel("claude", slugs)).toBeNull();
    expect(resolvePipelineStageModel("claude", reversed)).toBeNull();
  });
});

describe("pipelineStageModelSlugs", () => {
  it("lists built-in models plus settings custom models", () => {
    const slugs = pipelineStageModelSlugs(
      settingsWithCustomModels([{ slug: "my-model", name: "My Model" }]),
      instance([
        { slug: "claude-sonnet-4-6", isCustom: false },
        { slug: "claude-haiku-4-5", isCustom: false },
      ]),
    );
    expect(slugs).toEqual(["claude-sonnet-4-6", "claude-haiku-4-5", "my-model"]);
  });

  it("rebuilds custom models from settings, excluding snapshot custom rows", () => {
    const slugs = pipelineStageModelSlugs(
      settingsWithCustomModels(["my-model"]),
      instance([
        { slug: "claude-sonnet-4-6", isCustom: false },
        { slug: "stale-snapshot-custom", isCustom: true },
      ]),
    );
    expect(slugs).toEqual(["claude-sonnet-4-6", "my-model"]);
  });

  it("drops custom models that collide with built-ins, duplicate, or exceed the length cap", () => {
    const long = `x${"y".repeat(300)}`;
    const slugs = pipelineStageModelSlugs(
      settingsWithCustomModels([
        { slug: "claude-sonnet-4-6" },
        { slug: "my-model" },
        { slug: "my-model" },
        { slug: long },
      ]),
      instance([{ slug: "claude-sonnet-4-6", isCustom: false }]),
    );
    expect(slugs).toEqual(["claude-sonnet-4-6", "my-model"]);
  });

  it("reads no custom models for antigravity or when settings lack the instance", () => {
    const antigravity: PipelineModelInstance = {
      instanceId,
      driverKind: ProviderDriverKind.make("antigravity"),
      models: [{ slug: "gemini-3", isCustom: false }],
    };
    expect(pipelineStageModelSlugs(settingsWithCustomModels(["my-model"]), antigravity)).toEqual([
      "gemini-3",
    ]);
    expect(
      pipelineStageModelSlugs({}, instance([{ slug: "claude-haiku-4-5", isCustom: false }])),
    ).toEqual(["claude-haiku-4-5"]);
  });

  it("resolves a declaration identically from both sides' lists", () => {
    // The same settings and instance models feed both sides; the resolver is
    // order-independent, so list order cannot diverge between them.
    const settings = settingsWithCustomModels([{ slug: "my-model" }]);
    const models = [
      { slug: "claude-sonnet-4-6", isCustom: false },
      { slug: "claude-haiku-4-5", isCustom: false },
    ];
    const serverList = pipelineStageModelSlugs(settings, instance(models));
    const clientList = pipelineStageModelSlugs(settings, instance([...models].reverse()));
    expect(resolvePipelineStageModel("claude-haiku", serverList)).toBe(
      resolvePipelineStageModel("claude-haiku", clientList),
    );
    expect(resolvePipelineStageModel("my", serverList)).toBe("my-model");
    expect(resolvePipelineStageModel("my", clientList)).toBe("my-model");
  });
});

describe("pipelineStageModelSlugs hidden models (finding-1 fix)", () => {
  const models = [
    { slug: "claude-sonnet-4-6", isCustom: false },
    { slug: "claude-haiku-4-5", isCustom: false },
    { slug: "claude-opus-4-6", isCustom: false },
  ];
  const settingsWithHidden = (hiddenModels: ReadonlyArray<string>): PipelineModelSettings => ({
    providerModelPreferences: { [instanceId]: { hiddenModels } },
  });

  it("excludes hidden built-in models, so declaring one no-matches", () => {
    const slugs = pipelineStageModelSlugs(
      settingsWithHidden(["claude-haiku-4-5"]),
      instance(models),
    );
    expect(slugs).toEqual(["claude-sonnet-4-6", "claude-opus-4-6"]);
    expect(resolvePipelineStageModel("claude-haiku-4-5", slugs)).toBeNull();
    expect(resolvePipelineStageModel("claude-haiku", slugs)).toBeNull();
  });

  it("treats null preferences (server unmigrated) as nothing hidden", () => {
    const slugs = pipelineStageModelSlugs({ providerModelPreferences: null }, instance(models));
    expect(slugs).toEqual(["claude-sonnet-4-6", "claude-haiku-4-5", "claude-opus-4-6"]);
  });

  it("never hidden-filters custom models, mirroring the picker", () => {
    const settings: PipelineModelSettings = {
      providerInstances: { [instanceId]: { config: { customModels: [{ slug: "my-model" }] } } },
      providerModelPreferences: { [instanceId]: { hiddenModels: ["my-model"] } },
    };
    expect(pipelineStageModelSlugs(settings, instance(models))).toContain("my-model");
  });

  it("dedupes custom models against hidden built-ins too, mirroring the picker", () => {
    const settings: PipelineModelSettings = {
      providerInstances: {
        [instanceId]: { config: { customModels: [{ slug: "claude-haiku-4-5" }] } },
      },
      providerModelPreferences: { [instanceId]: { hiddenModels: ["claude-haiku-4-5"] } },
    };
    expect(pipelineStageModelSlugs(settings, instance(models))).not.toContain("claude-haiku-4-5");
  });
});
