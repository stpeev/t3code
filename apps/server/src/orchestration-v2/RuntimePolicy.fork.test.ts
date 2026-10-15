import { assert, it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { type OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { type ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";

const projectId = ProjectId.make("project:runtime-policy");

const providerInstanceId = ProviderInstanceId.make("codex");

const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.5",
} satisfies ModelSelection;

function makeThread(input: {
  readonly now: DateTime.Utc;
  readonly worktreePath: string | null;
  readonly runtimeMode?: RuntimeMode;
}): OrchestrationV2AppThread {
  const threadId = ThreadId.make("thread:runtime-policy");
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Runtime policy",
    providerInstanceId,
    modelSelection,
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: input.worktreePath,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

const grokInstanceId = ProviderInstanceId.make("grok");

const antigravityInstanceId = ProviderInstanceId.make("antigravity");

const supportedRuntimeModesByInstance = new Map<ProviderInstanceId, ReadonlyArray<RuntimeMode>>([
  [grokInstanceId, ["approval-required", "auto", "full-access"]],
  [antigravityInstanceId, ["approval-required", "auto-accept-edits", "full-access"]],
]);

const providerInstanceFor = (instanceId: ProviderInstanceId) =>
  ({
    snapshot: {
      getSnapshot: Effect.succeed({
        supportedRuntimeModes: supportedRuntimeModesByInstance.get(instanceId),
      } as ServerProvider),
    },
  }) as ProviderInstance;

const noWorkspace = { folders: [], extraRoots: [] };

const trackedWorkspace = {
  folders: [
    { name: "api", path: "/project-root/api", isGitRepository: true },
    { name: "docs", path: "/elsewhere/docs", isGitRepository: false },
  ],
  extraRoots: ["/elsewhere/docs"],
};

const layerWorkspaceFoldersTest = Layer.succeed(
  WorkspaceFolders.WorkspaceFolders,
  WorkspaceFolders.WorkspaceFolders.of({
    forThread: (input) =>
      Effect.succeed(input.worktreePath === null ? trackedWorkspace : noWorkspace),
    submodules: () => Effect.succeed([]),
    list: () => Effect.succeed({ folders: [] }),
    scan: () =>
      Effect.succeed({
        workspaceRoot: "/project-root",
        isGitRepository: false,
        codeWorkspaceFile: null,
        folders: [],
      }),
  }),
);

const layerProjectStoreTest = Layer.effect(
  ProjectStore.ProjectStoreV2,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    yield* projects.apply({
      sequence: 1,
      eventId: EventId.make("event:runtime-policy-fork:project"),
      type: "project.created",
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-06-21T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      payload: {
        projectId,
        title: "Project",
        workspaceRoot: "/project-root",
        defaultModelSelection: null,
        scripts: [],
        trackedFolders: [],
        createdAt: "2026-06-21T00:00:00.000Z",
        updatedAt: "2026-06-21T00:00:00.000Z",
      },
    });
    return projects;
  }),
).pipe(
  Layer.provide(ProjectStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.orDie,
);

const layerBaseWith = (
  layerWorkspaceFolders: Layer.Layer<WorkspaceFolders.WorkspaceFolders> = layerWorkspaceFoldersTest,
) =>
  RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(AgentSourceControlEnvironment.layerNone),
    Layer.provide(layerWorkspaceFolders),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) => Effect.succeed(providerInstanceFor(instanceId)),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(layerProjectStoreTest),
  );

const layerBase = layerBaseWith();

const layerWithPolicy = (
  policy?: ManagedPolicySummary,
  layerWorkspaceFolders: Layer.Layer<WorkspaceFolders.WorkspaceFolders> = layerWorkspaceFoldersTest,
) => layerBaseWith(layerWorkspaceFolders).pipe(Layer.provide(ServerSettings.layerTest({}, policy)));

const layerTest = layerWithPolicy();

it.layer(layerTest)("RuntimePolicyV2", (it) => {
  it.effect("runs a mode the provider does not offer in Supervised", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const modeFor = (instanceId: ProviderInstanceId, runtimeMode: RuntimeMode) =>
        policy
          .resolve({
            thread: makeThread({ now, worktreePath: null, runtimeMode }),
            modelSelection: { instanceId, model: "test-model" },
          })
          .pipe(Effect.map((resolved) => resolved.runtimeMode));

      assert.equal(yield* modeFor(grokInstanceId, "auto-accept-edits"), "approval-required");
      assert.equal(yield* modeFor(grokInstanceId, "auto"), "auto");
      assert.equal(yield* modeFor(grokInstanceId, "full-access"), "full-access");
      assert.equal(yield* modeFor(providerInstanceId, "auto-accept-edits"), "auto-accept-edits");
    }),
  );

  it.effect("carries tracked folders only for a thread in the project's own checkout", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (worktreePath: string | null) =>
        policy.resolve({ thread: makeThread({ now, worktreePath }), modelSelection });

      assert.deepEqual((yield* resolve(null)).workspace, trackedWorkspace);
      assert.notProperty(yield* resolve("/work"), "workspace");
    }),
  );

  it.effect("leaves native subagents allowed without server settings", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolved = yield* policy.resolve({
        thread: makeThread({ now, worktreePath: null }),
        modelSelection,
      });
      assert.equal(resolved.nativeSubagents, "allowed");
    }),
  );
});

it.effect("blocks native subagents while a subagent role model applies to the project", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const sonnet = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-5-5",
    };
    const nativeSubagentsFor = (settings: Parameters<typeof ServerSettings.layerTest>[0]) =>
      Effect.gen(function* () {
        const policy = yield* RuntimePolicy.RuntimePolicyV2;
        const resolved = yield* policy.resolve({
          thread: makeThread({ now, worktreePath: null }),
          modelSelection,
        });
        return resolved.nativeSubagents;
      }).pipe(Effect.provide(layerBase.pipe(Layer.provide(ServerSettings.layerTest(settings)))));

    assert.equal(yield* nativeSubagentsFor({}), "allowed");
    assert.equal(yield* nativeSubagentsFor({ testSubagentModelSelection: sonnet }), "blocked");
    assert.equal(
      yield* nativeSubagentsFor({
        projectSettingsOverrides: { [projectId]: { reviewSubagentModelSelection: sonnet } },
      }),
      "blocked",
    );
    // A project that clears the environment's only role model gets native subagents back.
    assert.equal(
      yield* nativeSubagentsFor({
        testSubagentModelSelection: sonnet,
        projectSettingsOverrides: { [projectId]: { testSubagentModelSelection: null } },
      }),
      "allowed",
    );
  }),
);
