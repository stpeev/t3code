import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  EnvironmentAuthorizationError,
} from "./auth.ts";
import { PipelineError, PipelinesConfigText, PipelinesSaveConfigTextResult } from "./pipeline.ts";

/**
 * Fork-owned schemas and WS RPCs for browsing and copying a split pipelines config.
 * `rpc.ts` spreads these so upstream and fork entries auto-merge on syncs.
 */
const CONFIG_FILE_MAX_CHARS = 200_000;

export const PipelinesConfigFile = Schema.Struct({
  /** Path relative to the config directory, using "/" separators. */
  path: Schema.String,
  /** True when the root config reaches this file through !include / !includeText. */
  included: Schema.Boolean,
  /** Legacy JSON is readable but is not replaced by the YAML file API. */
  readonly: Schema.Boolean,
});
export type PipelinesConfigFile = typeof PipelinesConfigFile.Type;

export const PipelinesListFilesResult = Schema.Struct({
  /** Relative path of the root config file the server loaded. */
  root: Schema.String,
  /** Absolute directory containing the root and its includes. */
  configDir: Schema.String,
  /** Absolute T3 home directory, the parent of the runtime state directory. */
  homeDir: Schema.String,
  /** Every config file in the directory, whether or not the root includes it. */
  files: Schema.Array(PipelinesConfigFile),
});
export type PipelinesListFilesResult = typeof PipelinesListFilesResult.Type;

export const PipelinesReadFileInput = Schema.Struct({
  /** Relative to the config directory; absolute paths and `..` are refused. */
  path: Schema.String,
});
export type PipelinesReadFileInput = typeof PipelinesReadFileInput.Type;

export const PipelinesWriteFileInput = Schema.Struct({
  path: Schema.String,
  text: Schema.String.check(Schema.isMaxLength(CONFIG_FILE_MAX_CHARS)),
  /** The revision the editor started from; a write over a newer one is refused. */
  expectedRevision: Schema.NullOr(Schema.String),
});
export type PipelinesWriteFileInput = typeof PipelinesWriteFileInput.Type;

/** Fork-added WS method names; `WS_METHODS` in rpc.ts spreads these. */
export const FORK_PIPELINE_FILES_WS_METHODS = {
  pipelinesListFiles: "pipelines.listFiles",
  pipelinesSubscribeFiles: "pipelines.subscribeFiles",
  pipelinesReadFile: "pipelines.readFile",
  pipelinesWriteFile: "pipelines.writeFile",
} as const;

const WsPipelinesListFilesRpc = Rpc.make(FORK_PIPELINE_FILES_WS_METHODS.pipelinesListFiles, {
  payload: Schema.Struct({}),
  success: PipelinesListFilesResult,
  error: Schema.Union([PipelineError, EnvironmentAuthorizationError]),
});

const WsPipelinesSubscribeFilesRpc = Rpc.make(
  FORK_PIPELINE_FILES_WS_METHODS.pipelinesSubscribeFiles,
  {
    payload: Schema.Struct({}),
    success: PipelinesListFilesResult,
    error: Schema.Union([PipelineError, EnvironmentAuthorizationError]),
    stream: true,
  },
);

const WsPipelinesReadFileRpc = Rpc.make(FORK_PIPELINE_FILES_WS_METHODS.pipelinesReadFile, {
  payload: PipelinesReadFileInput,
  success: PipelinesConfigText,
  error: Schema.Union([PipelineError, EnvironmentAuthorizationError]),
});

const WsPipelinesWriteFileRpc = Rpc.make(FORK_PIPELINE_FILES_WS_METHODS.pipelinesWriteFile, {
  payload: PipelinesWriteFileInput,
  success: PipelinesSaveConfigTextResult,
  error: Schema.Union([PipelineError, EnvironmentAuthorizationError]),
});

/** Fork-added WS RPCs; `WsRpcGroup` in rpc.ts spreads these. */
export const forkPipelineFilesWsRpcs = [
  WsPipelinesListFilesRpc,
  WsPipelinesSubscribeFilesRpc,
  WsPipelinesReadFileRpc,
  WsPipelinesWriteFileRpc,
];

/** Read methods need the orchestration read scope, like pipelines.getConfigText. */
export const FORK_PIPELINE_FILES_RPC_REQUIRED_SCOPES = {
  [FORK_PIPELINE_FILES_WS_METHODS.pipelinesListFiles]: AuthOrchestrationReadScope,
  [FORK_PIPELINE_FILES_WS_METHODS.pipelinesSubscribeFiles]: AuthOrchestrationReadScope,
  [FORK_PIPELINE_FILES_WS_METHODS.pipelinesReadFile]: AuthOrchestrationReadScope,
} as const;

/** Writing a config file is a settings write, like pipelines.saveConfigText. */
export const FORK_PIPELINE_FILES_CLIENT_GUARDED_RPC_SCOPES = {
  [FORK_PIPELINE_FILES_WS_METHODS.pipelinesWriteFile]: AuthSettingsWriteScope,
} as const;

export const FORK_PIPELINE_FILES_RPC_AGGREGATES = {
  [FORK_PIPELINE_FILES_WS_METHODS.pipelinesListFiles]: "pipelines",
  [FORK_PIPELINE_FILES_WS_METHODS.pipelinesSubscribeFiles]: "pipelines",
  [FORK_PIPELINE_FILES_WS_METHODS.pipelinesReadFile]: "pipelines",
  [FORK_PIPELINE_FILES_WS_METHODS.pipelinesWriteFile]: "pipelines",
} as const;
