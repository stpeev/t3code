import * as NodeServices from "@effect/platform-node/NodeServices";
import { PIPELINE_DEFAULTS_DIRECTORY } from "@t3tools/shared/pipelines";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const stagePipelineDefaults = Effect.fn("stagePipelineDefaults")(function* (input: {
  readonly sourceRoot: string;
  readonly targetRoot: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.copy(
    path.join(input.sourceRoot, PIPELINE_DEFAULTS_DIRECTORY),
    path.join(input.targetRoot, PIPELINE_DEFAULTS_DIRECTORY),
  );
});

export const pipelineDefaultsPlugins = (input: {
  readonly repoRoot: string;
  readonly outDir: string;
  readonly embeddedCli: boolean;
}) => {
  if (input.embeddedCli) return [];
  return [
    {
      name: "t3code:pipeline-defaults",
      closeBundle: () =>
        stagePipelineDefaults({
          sourceRoot: input.repoRoot,
          targetRoot: input.outDir,
        }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise),
    },
  ];
};
