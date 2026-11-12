#!/usr/bin/env node
// Copies the canonical default pipelines.json to <T3 home>/userdata/pipelines.json, where the server hot-reloads it.
// Usage: node scripts/install-pipelines.fork.ts [--home <dir>]   (default: $T3CODE_HOME, else ~/.t3)

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { DEFAULT_PIPELINES_CONFIG_TEXT } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { Command, Flag } from "effect/cli";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

export const installPipelines = Effect.fn("installPipelines")(function* (homeOverride?: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configuredHome = yield* Config.String("T3CODE_HOME").pipe(Config.option);
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const home =
    homeOverride === undefined
      ? Option.getOrElse(configuredHome, () => path.join(homeDirectory, ".t3"))
      : path.resolve(homeOverride);
  const target = path.join(home, "userdata", "pipelines.json");

  const hadTarget = yield* fs.exists(target);
  if (hadTarget && (yield* fs.readFileString(target)) === DEFAULT_PIPELINES_CONFIG_TEXT) {
    yield* Console.log(`${target} is already up to date.`);
    return;
  }
  yield* fs.makeDirectory(path.dirname(target), { recursive: true });
  // The settings editor saves to the target too, so keep what was there.
  if (hadTarget) yield* fs.copyFile(target, `${target}.bak`);
  yield* fs.writeFileString(target, DEFAULT_PIPELINES_CONFIG_TEXT);
  yield* Console.log(`Installed ${target}${hadTarget ? ` (previous copy: ${target}.bak)` : ""}.`);
});

const command = Command.make(
  "install-pipelines",
  {
    home: Flag.String("home").pipe(
      Flag.withDescription("T3 home directory (defaults to T3CODE_HOME, then ~/.t3)."),
      Flag.optional,
    ),
  },
  ({ home }) => installPipelines(Option.getOrUndefined(home)),
).pipe(Command.withDescription("Install the canonical default pipelines configuration."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
