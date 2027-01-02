import {
  PIPELINES_FILE_NAME,
  type PipelineDefinition,
  PipelineError,
  type PipelinesConfigText,
  type PipelinesEnsureConfigFileResult,
  type PipelinesSaveConfigTextInput,
  type PipelinesSaveConfigTextResult,
} from "@t3tools/contracts/pipeline";
import type {
  PipelinesConfigFile,
  PipelinesCopyToSourceFile,
  PipelinesCopyToSourceInput,
  PipelinesCopyToSourceResult,
  PipelinesListFilesResult,
  PipelinesReadFileInput,
  PipelinesWriteFileInput,
} from "@t3tools/contracts/pipelineFiles.fork";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { decodePipelinesValue, type PipelineRunMode } from "@t3tools/shared/pipelines";
import { pipelinesStarterFiles } from "@t3tools/shared/pipelinesNode";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import {
  parseYamlWithIncludes,
  PipelinesIncludeError,
  type IncludeHost,
} from "./pipelinesIncludes.fork.ts";
import {
  detectPipelineSourceRoot,
  gitStatusPorcelain,
  planPipelineCopyToSource,
  type PipelineCopySourceFile,
} from "./pipelineCopyToSource.fork.ts";

const YAML_FILE_NAMES = [PIPELINES_FILE_NAME, "pipelines.yml"] as const;
const CONFIG_FILE_EXTENSIONS = new Set([".yaml", ".yml", ".md"]);
const CONFIG_GLOB_PATTERNS = [
  "*.yaml",
  "*.yml",
  "*.md",
  "pipelines/**/*.yaml",
  "pipelines/**/*.yml",
  "pipelines/**/*.md",
];
const PIPELINE_DIRECTORIES = new Set(["pipelines"]);

interface PipelineRoot {
  readonly path: string;
  readonly dir: string;
  readonly name: string;
}

export interface PipelineDefinitionsState {
  readonly pipelines: ReadonlyArray<PipelineDefinition>;
  readonly issues: ReadonlyArray<string>;
  readonly runModes: Readonly<Record<string, PipelineRunMode>>;
  readonly stageSuffix: string | null;
  readonly autoStageSuffix: string | null;
  readonly loopSuffix: string | null;
  readonly loopVerifyPrompt: string | null;
  readonly stageVerifyPrompt: string | null;
}

export class PipelineDefinitions extends Context.Service<
  PipelineDefinitions,
  {
    readonly configPath: string;
    readonly current: Effect.Effect<PipelineDefinitionsState>;
    readonly changes: Stream.Stream<PipelineDefinitionsState>;
    readonly ensureConfigFile: Effect.Effect<PipelinesEnsureConfigFileResult, PipelineError>;
    readonly readConfigText: Effect.Effect<PipelinesConfigText, PipelineError>;
    readonly saveConfigText: (
      input: PipelinesSaveConfigTextInput,
    ) => Effect.Effect<PipelinesSaveConfigTextResult, PipelineError>;
    readonly listFiles: () => Effect.Effect<PipelinesListFilesResult, PipelineError>;
    readonly readFile: (
      input: PipelinesReadFileInput,
    ) => Effect.Effect<PipelinesConfigText, PipelineError>;
    readonly writeFile: (
      input: PipelinesWriteFileInput,
    ) => Effect.Effect<PipelinesSaveConfigTextResult, PipelineError>;
    /** Absolute source checkout path, or null when not started from one. */
    readonly sourceRoot: string | null;
    readonly copyToSource: (
      input: PipelinesCopyToSourceInput,
    ) => Effect.Effect<PipelinesCopyToSourceResult, PipelineError>;
  }
>()("t3/pipelines/PipelineDefinitions.fork/PipelineDefinitions") {}

const EMPTY_STATE: PipelineDefinitionsState = {
  pipelines: [],
  issues: [],
  stageSuffix: null,
  autoStageSuffix: null,
  loopSuffix: null,
  loopVerifyPrompt: null,
  stageVerifyPrompt: null,
  runModes: {},
};

const make = Effect.fn("PipelineDefinitions.make")(function* (sourceRootOverride?: string | null) {
  const { stateDir, baseDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const digest = yield* Digest.Digest;
  const detectedSourceRoot =
    sourceRootOverride === undefined
      ? yield* detectPipelineSourceRoot(
          path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))),
        ).pipe(Effect.orElseSucceed(() => null))
      : sourceRootOverride;
  // Resolve symlinks (macOS /var -> /private/var): the path guards compare real paths.
  const sourceRoot: string | null =
    detectedSourceRoot === null
      ? null
      : yield* fs.realPath(detectedSourceRoot).pipe(Effect.orElseSucceed(() => detectedSourceRoot));
  const configDir = stateDir;
  const isPipelineConfigPath = (relative: string) => {
    const normalized = relative.replaceAll("\\", "/").replace(/^\.\//, "");
    const segments = normalized.split("/");
    if (
      normalized.length === 0 ||
      normalized.startsWith("/") ||
      segments.some((segment) => segment.length === 0 || segment.startsWith("."))
    ) {
      return false;
    }
    if (YAML_FILE_NAMES.some((name) => normalized === name)) return true;
    if (!CONFIG_FILE_EXTENSIONS.has(path.extname(normalized))) return false;
    return segments.length === 1 || PIPELINE_DIRECTORIES.has(segments[0]!);
  };
  const canonicalPath = (absolute: string) =>
    fs.realPath(absolute).pipe(Effect.orElseSucceed(() => path.resolve(absolute)));
  const pathIdentity = (absolute: string) => {
    const relative = path.relative(configDir, absolute).split(path.sep).join("/");
    return platform === "darwin" || platform === "win32" ? relative.toLowerCase() : relative;
  };
  let currentRoot: PipelineRoot = {
    path: path.join(configDir, YAML_FILE_NAMES[0]),
    dir: configDir,
    name: YAML_FILE_NAMES[0],
  };

  const exists = (candidate: string) =>
    fs
      .exists(candidate)
      .pipe(
        Effect.mapError(
          (cause) => new PipelineError({ message: `Could not inspect ${candidate}.`, cause }),
        ),
      );

  const resolveConfigFile = (root: PipelineRoot, relative: string) =>
    Effect.fromOption(
      path.resolveWithin(root.dir, relative),
      () =>
        new PipelineError({
          message: `Refusing to access a file outside the pipelines config directory: ${relative}`,
        }),
    );

  const outsideConfigError = (inputPath: string) =>
    new PipelineError({
      message: `Refusing to access a file outside the pipelines config directory: ${inputPath}`,
    });

  const validateCanonicalPath = Effect.fn("PipelineDefinitions.validateCanonicalPath")(function* (
    root: PipelineRoot,
    absolute: string,
    inputPath: string,
  ) {
    const relative = path.relative(root.dir, absolute);
    if (Option.isNone(path.resolveWithin(root.dir, relative))) {
      return yield* outsideConfigError(inputPath);
    }
    if (!isPipelineConfigPath(relative)) {
      return yield* new PipelineError({
        message: `Not a pipelines config file: ${inputPath}`,
      });
    }
    return absolute;
  });

  const realPathOrNull = (
    absolute: string,
    inputPath: string,
  ): Effect.Effect<string | null, PipelineError> =>
    fs.realPath(absolute).pipe(
      Effect.map((value): string | null => value),
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound"
            ? Effect.succeed<string | null>(null)
            : Effect.fail(
                new PipelineError({ message: `Could not access ${inputPath}.`, cause: error }),
              ),
      }),
    );

  const isDanglingSymlink = (
    absolute: string,
    inputPath: string,
  ): Effect.Effect<boolean, PipelineError> =>
    fs.lstat(absolute).pipe(
      Effect.map((stat) => stat.type === "SymbolicLink"),
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound"
            ? Effect.succeed(false)
            : Effect.fail(
                new PipelineError({ message: `Could not access ${inputPath}.`, cause: error }),
              ),
      }),
    );

  // Resolve the nearest existing parent so a new file cannot be written through a symlinked directory.
  const canonicalWritePath = Effect.fn("PipelineDefinitions.canonicalWritePath")(function* (
    root: PipelineRoot,
    absolute: string,
    inputPath: string,
  ) {
    const existing = yield* realPathOrNull(absolute, inputPath);
    if (existing !== null) {
      return yield* validateCanonicalPath(root, existing, inputPath);
    }
    if (yield* isDanglingSymlink(absolute, inputPath)) {
      return yield* outsideConfigError(inputPath);
    }
    let parent = path.dirname(absolute);
    const missingSegments: string[] = [];
    while (true) {
      const parentRelative = path.relative(root.dir, parent);
      if (Option.isNone(path.resolveWithin(root.dir, parentRelative))) {
        return yield* outsideConfigError(inputPath);
      }
      const canonicalParent = yield* realPathOrNull(parent, inputPath);
      if (canonicalParent !== null) {
        const candidate = path.join(canonicalParent, ...missingSegments, path.basename(absolute));
        return yield* validateCanonicalPath(root, candidate, inputPath);
      }
      if (yield* isDanglingSymlink(parent, inputPath)) {
        return yield* outsideConfigError(inputPath);
      }
      missingSegments.unshift(path.basename(parent));
      const next = path.dirname(parent);
      if (next === parent) return yield* outsideConfigError(inputPath);
      parent = next;
    }
  });

  const canonicalRootPath = Effect.fn("PipelineDefinitions.canonicalRootPath")(function* (
    root: PipelineRoot,
  ) {
    const canonical = yield* realPathOrNull(root.path, root.name);
    if (canonical === null) return null;
    const safe = yield* validateCanonicalPath(root, canonical, root.name);
    if (pathIdentity(safe) !== pathIdentity(root.path)) {
      return yield* outsideConfigError(root.name);
    }
    return safe;
  });

  const selectRoot = Effect.fn("PipelineDefinitions.selectRoot")(function* () {
    for (const name of YAML_FILE_NAMES) {
      const candidate = path.join(configDir, name);
      if (yield* exists(candidate)) {
        return { path: candidate, dir: configDir, name } as PipelineRoot;
      }
    }
    return {
      path: path.join(configDir, YAML_FILE_NAMES[0]),
      dir: configDir,
      name: YAML_FILE_NAMES[0],
    } as PipelineRoot;
  });

  const rootNow = Effect.fn("PipelineDefinitions.rootNow")(function* () {
    const root = yield* selectRoot();
    currentRoot = root;
    return root;
  });

  const revisionOf = (root: PipelineRoot, text: string) =>
    digest.digest(Digest.sha256, new TextEncoder().encode(text)).pipe(
      Effect.map(Hex.encode),
      Effect.mapError(
        (cause) => new PipelineError({ message: `Could not read ${root.name}.`, cause }),
      ),
    );

  const includeHost = (root: PipelineRoot, onRead?: (target: string) => void): IncludeHost => ({
    readFile: (target): Effect.Effect<string, PipelinesIncludeError> => {
      const absolute = path.resolve(target);
      const relative = path.relative(root.dir, absolute);
      if (Option.isNone(path.resolveWithin(root.dir, relative))) {
        return Effect.fail(
          new PipelinesIncludeError({
            message: `Refusing to include a file outside the pipelines config directory: ${target}`,
          }),
        );
      }
      if (!isPipelineConfigPath(relative)) {
        return Effect.fail(
          new PipelinesIncludeError({
            message: `Refusing to include a non-pipeline file: ${target}`,
          }),
        );
      }
      return fs.realPath(absolute).pipe(
        Effect.mapError(
          (error) =>
            new PipelinesIncludeError({
              message: `Could not read ${absolute}: ${error.message}`,
            }),
        ),
        Effect.flatMap((canonical) => {
          const canonicalRelative = path.relative(root.dir, canonical);
          if (
            Option.isNone(path.resolveWithin(root.dir, canonicalRelative)) ||
            !isPipelineConfigPath(canonicalRelative)
          ) {
            return Effect.fail(
              new PipelinesIncludeError({
                message: `Refusing to include a file outside the pipelines config directory: ${target}`,
              }),
            );
          }
          onRead?.(canonical);
          return fs.readFileString(canonical).pipe(
            Effect.mapError(
              (error) =>
                new PipelinesIncludeError({
                  message: `Could not read ${canonical}: ${error.message}`,
                }),
            ),
          );
        }),
      );
    },
    resolve: (fromDir, target) => path.resolve(fromDir, target),
    dirname: (target) => path.dirname(target),
  });

  const stateFromYaml = (root: PipelineRoot, text: string) =>
    parseYamlWithIncludes({
      text,
      dir: root.dir,
      file: root.path,
      host: includeHost(root),
    }).pipe(
      Effect.map((value) => decodePipelinesValue(value, { file: root.name })),
      Effect.catch((error) =>
        Effect.succeed({
          pipelines: [],
          issues: [error.message],
          stageSuffix: null,
          autoStageSuffix: null,
          loopSuffix: null,
          loopVerifyPrompt: null,
          stageVerifyPrompt: null,
          runModes: {},
        } satisfies PipelineDefinitionsState),
      ),
    );

  const loadRoot = (root: PipelineRoot) =>
    canonicalRootPath(root).pipe(
      Effect.flatMap((canonical) =>
        canonical === null
          ? Effect.succeed(EMPTY_STATE)
          : fs.readFileString(canonical).pipe(
              Effect.flatMap((text) => stateFromYaml(root, text)),
              Effect.catchTags({
                PlatformError: (error) =>
                  Effect.succeed(
                    error.reason._tag === "NotFound"
                      ? EMPTY_STATE
                      : {
                          pipelines: [],
                          issues: [`Could not read ${root.name}: ${error.message}`],
                          stageSuffix: null,
                          autoStageSuffix: null,
                          loopSuffix: null,
                          loopVerifyPrompt: null,
                          stageVerifyPrompt: null,
                          runModes: {},
                        },
                  ),
              }),
            ),
      ),
      Effect.catch((error) =>
        Effect.succeed({
          pipelines: [],
          issues: [error.message],
          stageSuffix: null,
          autoStageSuffix: null,
          loopSuffix: null,
          loopVerifyPrompt: null,
          stageVerifyPrompt: null,
          runModes: {},
        } satisfies PipelineDefinitionsState),
      ),
    );

  const initialRoot = yield* rootNow();
  const stateRef = yield* SubscriptionRef.make(yield* loadRoot(initialRoot));
  const reload = Effect.fn("PipelineDefinitions.reload")(function* () {
    const root = yield* rootNow();
    const state = yield* loadRoot(root);
    yield* SubscriptionRef.set(stateRef, state);
  });

  yield* fs.watch(configDir, { recursive: true }).pipe(
    Stream.filterEffect((event) => {
      const absolute = path.resolve(configDir, event.path);
      if (!isPipelineConfigPath(path.relative(configDir, absolute))) {
        return Effect.succeed(false);
      }
      return fs.realPath(absolute).pipe(
        Effect.map((canonical) => {
          const relative = path.relative(configDir, canonical);
          return (
            Option.isSome(path.resolveWithin(configDir, relative)) && isPipelineConfigPath(relative)
          );
        }),
        // Deleted files no longer have a real path; their lexical path still needs a reload.
        Effect.orElseSucceed(() => true),
      );
    }),
    Stream.debounce(Duration.millis(100)),
    Stream.runForEach(() => reload()),
    Effect.ignoreCause({ log: true }),
    Effect.forkScoped,
  );

  const writeLock = yield* Semaphore.make(1);
  const ensureConfigFile = writeLock.withPermits(1)(
    Effect.gen(function* () {
      const root = yield* rootNow();
      if (yield* exists(root.path)) {
        return { path: root.path, created: false };
      }
      const yamlPath = path.join(configDir, YAML_FILE_NAMES[0]);
      const starterFiles = pipelinesStarterFiles();
      const [rootFile, ...includeFiles] = starterFiles;
      if (rootFile === undefined) {
        return yield* new PipelineError({ message: "The pipelines starter has no root file." });
      }
      const destinations = new Map<string, string>();
      for (const file of starterFiles) {
        const absolute = path.join(configDir, file.path);
        destinations.set(file.path, yield* canonicalWritePath(root, absolute, file.path));
      }
      // Write the root last so a watcher never loads a partially written starter tree.
      for (const file of [...includeFiles, rootFile]) {
        const destination = destinations.get(file.path);
        if (destination === undefined) {
          return yield* new PipelineError({
            message: `Missing starter destination: ${file.path}`,
          });
        }
        if (yield* exists(destination)) continue;
        yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
        yield* writeFileStringAtomically({ filePath: destination, contents: file.text }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
      }
      yield* reload();
      return { path: yamlPath, created: true };
    }).pipe(
      Effect.mapError(
        (cause) =>
          new PipelineError({ message: "Could not create the pipelines YAML files.", cause }),
      ),
    ),
  );

  const readRootText = (root: PipelineRoot) =>
    canonicalRootPath(root).pipe(
      Effect.flatMap((canonical) =>
        canonical === null
          ? Effect.succeed<PipelinesConfigText>({ text: "", revision: null })
          : fs.readFileString(canonical).pipe(
              Effect.flatMap((text) =>
                revisionOf(root, text).pipe(
                  Effect.map((revision): PipelinesConfigText => ({ text, revision })),
                ),
              ),
              Effect.catchTags({
                PlatformError: (error) =>
                  error.reason._tag === "NotFound"
                    ? Effect.succeed<PipelinesConfigText>({ text: "", revision: null })
                    : Effect.fail(
                        new PipelineError({
                          message: `Could not read ${root.name}.`,
                          cause: error,
                        }),
                      ),
              }),
            ),
      ),
    );

  const readConfigText = Effect.flatMap(rootNow(), (root) => readRootText(root));

  const saveConfigText: PipelineDefinitions["Service"]["saveConfigText"] = Effect.fn(
    "PipelineDefinitions.saveConfigText",
  )(function* (input) {
    const root = yield* rootNow();
    const found = yield* readRootText(root);
    if (found.revision !== input.expectedRevision) {
      return { saved: false, current: found } satisfies PipelinesSaveConfigTextResult;
    }
    const destination = yield* canonicalWritePath(root, root.path, root.name);
    yield* writeFileStringAtomically({ filePath: destination, contents: input.text }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) => new PipelineError({ message: `Could not save ${root.name}.`, cause }),
      ),
    );
    yield* reload();
    return {
      saved: true,
      current: { text: input.text, revision: yield* revisionOf(root, input.text) },
    } satisfies PipelinesSaveConfigTextResult;
  }, writeLock.withPermits(1));

  const includedPaths = Effect.fn("PipelineDefinitions.includedPaths")(function* (
    root: PipelineRoot,
  ) {
    const seen = new Set<string>([pathIdentity(yield* canonicalPath(root.path))]);
    const text = yield* Effect.option(readRootText(root));
    if (Option.isNone(text) || text.value.revision === null) return seen;
    yield* parseYamlWithIncludes({
      text: text.value.text,
      dir: root.dir,
      file: root.path,
      host: includeHost(root, (target) => seen.add(pathIdentity(target))),
    }).pipe(Effect.ignore);
    return seen;
  });

  const listFiles: PipelineDefinitions["Service"]["listFiles"] = Effect.fn(
    "PipelineDefinitions.listFiles",
  )(function* () {
    const root = yield* rootNow();
    const included = yield* includedPaths(root);
    const matches = yield* fs
      .glob(CONFIG_GLOB_PATTERNS, { root: configDir })
      .pipe(
        Effect.mapError(
          (cause) => new PipelineError({ message: `Could not list ${configDir}.`, cause }),
        ),
      );
    const absolutes = yield* Effect.forEach(matches, (match) =>
      canonicalPath(path.resolve(configDir, match)),
    );
    const files: PipelinesConfigFile[] = absolutes
      .map((absolute) => ({ absolute, relative: path.relative(configDir, absolute) }))
      .filter(({ relative }) => isPipelineConfigPath(relative))
      .map(({ absolute, relative }) => ({
        path: relative.split(path.sep).join("/"),
        included: included.has(pathIdentity(absolute)),
      }));
    files.sort((a, b) => {
      if (a.path === b.path) return 0;
      if (a.path === root.name) return -1;
      if (b.path === root.name) return 1;
      return a.path < b.path ? -1 : 1;
    });
    return {
      root: root.name,
      configDir,
      homeDir: baseDir,
      sourceRoot,
      files,
    } satisfies PipelinesListFilesResult;
  });

  const readFileAt = Effect.fn("PipelineDefinitions.readFileAt")(function* (
    root: PipelineRoot,
    input: PipelinesReadFileInput,
  ) {
    const absolute = yield* resolveConfigFile(root, input.path);
    if (!isPipelineConfigPath(input.path)) {
      return yield* new PipelineError({ message: `Not a pipelines config file: ${input.path}` });
    }
    const canonical = yield* realPathOrNull(absolute, input.path);
    if (canonical === null) {
      yield* canonicalWritePath(root, absolute, input.path);
      return { text: "", revision: null };
    }
    const safePath = yield* validateCanonicalPath(root, canonical, input.path);
    const text = yield* fs
      .readFileString(safePath)
      .pipe(
        Effect.mapError(
          (cause) => new PipelineError({ message: `Could not read ${input.path}.`, cause }),
        ),
      );
    return { text, revision: yield* revisionOf(root, text) };
  });

  const readFile: PipelineDefinitions["Service"]["readFile"] = Effect.fn(
    "PipelineDefinitions.readFile",
  )(function* (input) {
    const root = yield* rootNow();
    return yield* readFileAt(root, input);
  });

  const writeFile: PipelineDefinitions["Service"]["writeFile"] = Effect.fn(
    "PipelineDefinitions.writeFile",
  )(function* (input) {
    const root = yield* rootNow();
    const absolute = yield* resolveConfigFile(root, input.path);
    if (!isPipelineConfigPath(input.path)) {
      return yield* new PipelineError({ message: `Not a pipelines config file: ${input.path}` });
    }
    const found = yield* readFileAt(root, { path: input.path });
    if (found.revision !== input.expectedRevision) {
      return { saved: false, current: found } satisfies PipelinesSaveConfigTextResult;
    }
    const destination = yield* canonicalWritePath(root, absolute, input.path);
    yield* fs
      .makeDirectory(path.dirname(destination), { recursive: true })
      .pipe(
        Effect.mapError(
          (cause) => new PipelineError({ message: `Could not save ${input.path}.`, cause }),
        ),
      );
    yield* writeFileStringAtomically({ filePath: destination, contents: input.text }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) => new PipelineError({ message: `Could not save ${input.path}.`, cause }),
      ),
    );
    yield* reload();
    return {
      saved: true,
      current: { text: input.text, revision: yield* revisionOf(root, input.text) },
    } satisfies PipelinesSaveConfigTextResult;
  }, writeLock.withPermits(1));

  const copyToSource: PipelineDefinitions["Service"]["copyToSource"] = Effect.fn(
    "PipelineDefinitions.copyToSource",
  )(function* (input) {
    if (sourceRoot === null) {
      return yield* new PipelineError({
        message:
          "This server was not started from a source checkout, so there is no pipeline-yaml/ to copy into.",
      });
    }
    const force = input.force ?? false;
    const sourceDir = path.join(sourceRoot, "pipeline-yaml");
    const sourceTreeRoot: PipelineRoot = {
      path: path.join(sourceDir, YAML_FILE_NAMES[0]),
      dir: sourceDir,
      name: YAML_FILE_NAMES[0],
    };
    const liveRoot = yield* rootNow();

    // Reads a tree with the same path rules listFiles and the watcher use.
    const readTree = Effect.fn("PipelineDefinitions.readTree")(function* (root: PipelineRoot) {
      const matches = yield* fs
        .glob(CONFIG_GLOB_PATTERNS, { root: root.dir })
        .pipe(
          Effect.mapError(
            (cause) => new PipelineError({ message: `Could not list ${root.dir}.`, cause }),
          ),
        );
      const files: PipelineCopySourceFile[] = [];
      for (const match of matches) {
        const canonical = yield* canonicalPath(path.resolve(root.dir, match));
        const relative = path.relative(root.dir, canonical);
        if (
          Option.isNone(path.resolveWithin(root.dir, relative)) ||
          !isPipelineConfigPath(relative)
        ) {
          continue;
        }
        const safe = yield* validateCanonicalPath(root, canonical, relative);
        const text = yield* fs
          .readFileString(safe)
          .pipe(
            Effect.mapError(
              (cause) => new PipelineError({ message: `Could not read ${relative}.`, cause }),
            ),
          );
        files.push({ path: relative.split(path.sep).join("/"), text });
      }
      return files;
    });

    const liveFiles = yield* readTree(liveRoot);

    // Validate the live tree exactly the way the server loads it.
    const rootText = yield* readRootText(liveRoot);
    const state =
      rootText.revision === null
        ? {
            pipelines: [],
            issues: [`Could not read ${liveRoot.name}.`],
            stageSuffix: null,
            autoStageSuffix: null,
            loopSuffix: null,
            loopVerifyPrompt: null,
            stageVerifyPrompt: null,
            runModes: {},
          }
        : yield* stateFromYaml(liveRoot, rootText.text);
    if (state.issues.length > 0 && !force) {
      return {
        status: "refused",
        sourceRoot,
        reason: "The live pipeline files have configuration problems; fix them or copy with force.",
        issues: state.issues,
        files: [],
        regenerationNeeded: false,
      } satisfies PipelinesCopyToSourceResult;
    }

    // Never overwrite uncommitted work in the source tree without force.
    const git = yield* gitStatusPorcelain(fs, path, sourceRoot, "pipeline-yaml");
    if (!git.ok && !force) {
      return {
        status: "refused",
        sourceRoot,
        reason: `Could not run git status in ${sourceRoot} to verify pipeline-yaml/ is clean; copy with force to proceed anyway.`,
        issues: state.issues,
        files: [],
        regenerationNeeded: false,
      } satisfies PipelinesCopyToSourceResult;
    }
    if (git.ok && git.output.trim() !== "" && !force) {
      return {
        status: "refused",
        sourceRoot,
        reason: `pipeline-yaml/ in ${sourceRoot} has uncommitted changes; commit them or copy with force.`,
        issues: state.issues,
        files: [],
        regenerationNeeded: false,
      } satisfies PipelinesCopyToSourceResult;
    }

    const canonicalFiles = (yield* exists(sourceDir)) ? yield* readTree(sourceTreeRoot) : [];
    const plan = planPipelineCopyToSource(liveFiles, canonicalFiles, input.deleteMissing ?? false);

    const files: PipelinesCopyToSourceFile[] = [];
    for (const file of plan) {
      switch (file.status) {
        case "unchanged":
        case "kept": {
          files.push({ path: file.path, status: file.status });
          break;
        }
        case "deleted": {
          const destination = yield* canonicalWritePath(
            sourceTreeRoot,
            path.join(sourceDir, ...file.path.split("/")),
            file.path,
          );
          yield* fs
            .remove(destination)
            .pipe(
              Effect.mapError(
                (cause) => new PipelineError({ message: `Could not delete ${file.path}.`, cause }),
              ),
            );
          files.push({ path: file.path, status: "deleted" });
          break;
        }
        case "added":
        case "updated": {
          const destination = yield* canonicalWritePath(
            sourceTreeRoot,
            path.join(sourceDir, ...file.path.split("/")),
            file.path,
          );
          yield* fs
            .makeDirectory(path.dirname(destination), { recursive: true })
            .pipe(
              Effect.mapError(
                (cause) => new PipelineError({ message: `Could not create ${file.path}.`, cause }),
              ),
            );
          yield* writeFileStringAtomically({ filePath: destination, contents: file.text }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.mapError(
              (cause) => new PipelineError({ message: `Could not write ${file.path}.`, cause }),
            ),
          );
          files.push({ path: file.path, status: file.status });
          break;
        }
      }
    }

    return {
      status: "copied",
      sourceRoot,
      reason: null,
      issues: state.issues,
      files,
      regenerationNeeded: files.some(
        (file) => file.status === "added" || file.status === "updated" || file.status === "deleted",
      ),
    } satisfies PipelinesCopyToSourceResult;
  }, writeLock.withPermits(1));

  return PipelineDefinitions.of({
    get configPath() {
      return currentRoot.path;
    },
    current: SubscriptionRef.get(stateRef),
    changes: SubscriptionRef.changes(stateRef),
    ensureConfigFile,
    readConfigText,
    saveConfigText,
    listFiles,
    readFile,
    writeFile,
    sourceRoot,
    copyToSource,
  });
});

export const layer = Layer.effect(PipelineDefinitions, make());

/** Test seam: pin the source root instead of auto-detecting it from the module location. */
export const layerWithSourceRoot = (sourceRoot: string | null) =>
  Layer.effect(PipelineDefinitions, make(sourceRoot));
