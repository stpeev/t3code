import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import type * as Persistence from "../platform/persistence.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

type PipelinesAtomRuntime<R, E> = Atom.AtomRuntime<
  EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore | R,
  E
>;

// The pipeline atoms, kept here so state/server.ts spreads them in with one seam
// line instead of carrying the entries inside its big factory return.
export function createPipelinesAtoms<R, E>(
  runtime: PipelinesAtomRuntime<R, E>,
  deps: {
    readonly configScheduler: ReturnType<typeof createAtomCommandScheduler>;
    readonly configConcurrency: {
      readonly mode: "serial";
      readonly key: (target: { readonly environmentId: string }) => string;
    };
  },
) {
  const { configScheduler, configConcurrency } = deps;
  const pipelinesFilesLive = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:server:pipelines:files-live",
    tag: WS_METHODS.pipelinesSubscribeFiles,
    idleTtlMs: 0,
  });
  return {
    pipelinesLive: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:pipelines:live",
      tag: WS_METHODS.pipelinesSubscribe,
    }),
    // An editor starts from the file as it is now, so nothing is kept between visits.
    pipelinesConfigText: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:pipelines:config-text",
      tag: WS_METHODS.pipelinesGetConfigText,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    pipelinesFilesLive,
    listPipelinesFiles: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:pipelines:list-files",
      tag: WS_METHODS.pipelinesListFiles,
    }),
    pipelinesFile: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:pipelines:file",
      tag: WS_METHODS.pipelinesReadFile,
      staleTimeMs: 0,
      idleTtlMs: 0,
      refreshTrigger: ({ environmentId }) => pipelinesFilesLive({ environmentId, input: {} }),
    }),
    // Off the config lane: a start waits until the stage's message is sent. A double click
    // joins the start in flight instead of being refused as stale.
    startPipelineStage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:pipelines:start-stage",
      tag: WS_METHODS.pipelinesStartStage,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.threadId}`,
      },
    }),
    recordPipelineStage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:pipelines:record-stage",
      tag: WS_METHODS.pipelinesRecordStage,
    }),
    leavePipeline: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:pipelines:leave",
      tag: WS_METHODS.pipelinesLeave,
    }),
    setPipelineAutomation: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:pipelines:set-automation",
      tag: WS_METHODS.pipelinesSetAutomation,
    }),
    stopPipelineRun: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:pipelines:stop-run",
      tag: WS_METHODS.pipelinesStopRun,
    }),
    resumePipelineRun: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:pipelines:resume-run",
      tag: WS_METHODS.pipelinesResumeRun,
    }),
    // A command, not the cached query, so copying and pushing to other machines read them live.
    readPipelinesConfigText: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:pipelines:read-config-text",
      tag: WS_METHODS.pipelinesGetConfigText,
    }),
    savePipelinesConfigText: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:pipelines:save-config-text",
      tag: WS_METHODS.pipelinesSaveConfigText,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    readPipelinesFile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:pipelines:read-file",
      tag: WS_METHODS.pipelinesReadFile,
    }),
    writePipelinesFile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:pipelines:write-file",
      tag: WS_METHODS.pipelinesWriteFile,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    copyPipelinesToSource: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:pipelines:copy-to-source",
      tag: WS_METHODS.pipelinesCopyToSource,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    ensurePipelinesConfigFile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:pipelines:ensure-config-file",
      tag: WS_METHODS.pipelinesEnsureConfigFile,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
  };
}
