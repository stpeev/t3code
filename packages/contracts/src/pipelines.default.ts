// Accessor for pipelines.default.json, the one canonical default pipelines.json:
// the server seeds it on first run and the pipelines:install script copies it.
// The data lives in the .json, not in TS strings.
import defaultConfig from "./pipelines.default.json" with { type: "json" };

/** Appended to every stage prompt. */
export const DEFAULT_STAGE_SUFFIX: string = defaultConfig.stageSuffix;

/** Appended in auto mode. */
export const DEFAULT_AUTO_STAGE_SUFFIX: string = defaultConfig.autoStageSuffix;

/** The default file as text, byte-identical to pipelines.default.json. */
export const DEFAULT_PIPELINES_CONFIG_TEXT = `${JSON.stringify(defaultConfig, null, 2)}\n`;
