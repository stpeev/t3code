import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { type CustomModelDefinition, readCustomModelEntries } from "./model.ts";

/** Mirrors MAX_CUSTOM_MODEL_LENGTH in apps/web/src/modelSelection.ts (upstream-owned). */
const MAX_CUSTOM_MODEL_LENGTH = 256;

/**
 * The settings slice the list builder reads. Both ServerSettings (server) and
 * UnifiedSettings (web) satisfy it structurally, so one builder serves both.
 * providerModelPreferences is NullOr on ServerSettings (null = unmigrated).
 */
export interface PipelineModelSettings {
  readonly providerInstances?: Readonly<Record<string, { readonly config?: unknown } | undefined>>;
  readonly providerModelPreferences?: Readonly<
    Record<string, { readonly hiddenModels?: ReadonlyArray<string> } | undefined>
  > | null;
}

/** The instance slice the list builder reads; ProviderInstanceEntry and the registry's ProviderInstance both satisfy it. */
export interface PipelineModelInstance {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly models: ReadonlyArray<{ readonly slug: string; readonly isCustom?: boolean }>;
}

// Mirrors readInstanceCustomModels in apps/web/src/modelSelection.ts (upstream-owned),
// so server and web resolve against the same settings custom models.
function readInstanceCustomModels(
  settings: PipelineModelSettings,
  instanceId: ProviderInstanceId,
  driverKind: ProviderDriverKind,
): CustomModelDefinition[] {
  if (driverKind === "antigravity") return [];
  const config = settings.providerInstances?.[instanceId]?.config;
  if (config !== null && typeof config === "object") {
    const value = (config as Record<string, unknown>).customModels;
    if (Array.isArray(value)) return readCustomModelEntries(value);
  }
  return [];
}

// Mirrors normalizeCustomModelEntries in apps/web/src/modelSelection.ts (upstream-owned).
function normalizeCustomModels(
  models: ReadonlyArray<CustomModelDefinition>,
  builtInModelSlugs: ReadonlySet<string>,
): CustomModelDefinition[] {
  const normalized: CustomModelDefinition[] = [];
  const seen = new Set<string>();
  for (const candidate of models) {
    if (
      candidate.slug.length > MAX_CUSTOM_MODEL_LENGTH ||
      builtInModelSlugs.has(candidate.slug) ||
      seen.has(candidate.slug)
    ) {
      continue;
    }
    seen.add(candidate.slug);
    normalized.push(candidate);
  }
  return normalized;
}

/**
 * Candidate slugs for stage resolution, mirroring the picker's membership for a NEW choice:
 * listed non-custom models minus hidden ones (a declaration is a new choice, so the picker's
 * kept-selection exception does not apply; custom models are never hidden-filtered), plus
 * settings custom models. Preference order is excluded: matching is order-independent.
 */
export function pipelineStageModelSlugs(
  settings: PipelineModelSettings,
  instance: PipelineModelInstance,
): ReadonlyArray<string> {
  const allBuiltInSlugs = new Set(
    instance.models.filter((model) => model.isCustom !== true).map((model) => model.slug),
  );
  const hidden = new Set(
    settings.providerModelPreferences?.[instance.instanceId]?.hiddenModels ?? [],
  );
  const customModels = normalizeCustomModels(
    readInstanceCustomModels(settings, instance.instanceId, instance.driverKind),
    allBuiltInSlugs,
  );
  const slugs = [...allBuiltInSlugs].filter((slug) => !hidden.has(slug));
  const seen = new Set(slugs);
  for (const custom of customModels) {
    if (seen.has(custom.slug)) continue;
    seen.add(custom.slug);
    slugs.push(custom.slug);
  }
  return slugs;
}

const SEPARATORS = new Set(["-", ".", "/"]);

function startsAtSeparatorBoundary(candidate: string, declared: string): boolean {
  if (!candidate.startsWith(declared)) return false;
  return SEPARATORS.has(candidate.charAt(declared.length));
}

/**
 * Resolves a declared slug or family prefix to one listed model, order-independent:
 * exact wins; a prefix match (full slug or final `/`-segment, at a `-`/`.`/`/`
 * boundary) applies only when unambiguous. Zero or several matches → null.
 */
export function resolvePipelineStageModel(
  declared: string,
  availableSlugs: ReadonlyArray<string>,
): string | null {
  if (availableSlugs.includes(declared)) return declared;
  const matches = availableSlugs.filter((slug) => {
    const segment = slug.slice(slug.lastIndexOf("/") + 1);
    return (
      startsAtSeparatorBoundary(slug, declared) || startsAtSeparatorBoundary(segment, declared)
    );
  });
  return matches.length === 1 ? (matches[0] ?? null) : null;
}
