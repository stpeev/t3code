import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import { makeMcpTestBaseLayer } from "../testkit/McpToolkitSupport.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as ProjectEnrichment from "./project/ProjectEnrichmentService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import { subscribeOrchestrationV2Shell } from "./ws.ts";

const layerShellReplay = Layer.mergeAll(
  OrchestrationEventStore.layer,
  ThreadViewers.layer,
  CommandOutputHub.layer,
).pipe(Layer.provideMerge(makeMcpTestBaseLayer({ prefix: "t3-ws-fork-shell-replay-" })));

const provideServiceOverride =
  <Id, S extends object>(tag: Context.Service<Id, S>, overrides: Partial<S>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(tag, (base) =>
      Effect.provideService(effect, tag, tag.of({ ...base, ...overrides })),
    );

it.effect("shell snapshots omit idle children and older settled threads only on request", () =>
  Effect.gen(function* () {
    const shell = (
      id: string,
      parent: string | null,
      activityRunStatus: "running" | null,
      settledDaysAgo: number | null = null,
      root = parent ?? id,
    ) =>
      ({
        id: ThreadId.make(id),
        projectId: "project",
        archivedAt: null,
        status: activityRunStatus ?? "completed",
        activityRunStatus,
        pendingRuntimeRequest: null,
        pendingBackgroundTasks: [],
        settledOverride: settledDaysAgo === null ? null : "settled",
        settledAt:
          settledDaysAgo === null ? null : DateTime.makeUnsafe(-settledDaysAgo * 86_400_000),
        lineage: {
          parentThreadId: parent === null ? null : ThreadId.make(parent),
          relationshipToParent: parent === null ? null : "subagent",
          rootThreadId: ThreadId.make(root),
        },
      }) as unknown as OrchestrationV2ThreadShell;
    const threads = [
      shell("parent", null, null),
      shell("idle", "parent", null),
      shell("live", "parent", "running"),
      ...Array.from({ length: 25 }, (_, index) => shell(`recent-${index}`, null, null, 1)),
      shell("old", null, null, 30),
      shell("remote-parent", null, null, 40),
      shell("remote-child-parent", "parent", null),
      // A live grandchild keeps the idle subagent between it and its root.
      shell("chain-middle", "parent", null),
      shell("chain-leaf", "chain-middle", "running", null, "parent"),
      // A dormant chain is left out, but its older settled root stays listed.
      shell("nested-root", null, null, 50),
      shell("nested-middle", "nested-root", null),
      shell("nested-leaf", "nested-middle", null, null, "nested-root"),
    ];
    const firstSnapshot = (input: {
      readonly omitIdleSubagents?: boolean;
      readonly omitOlderSettled?: boolean;
    }) =>
      subscribeOrchestrationV2Shell(input).pipe(
        Effect.flatMap((stream) => stream.pipe(Stream.take(1), Stream.runCollect)),
        Effect.map(([item]) => (item?.kind === "snapshot" ? item.snapshot : null)),
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          listActiveShellIndex: () =>
            Effect.succeed(
              threads.map((thread) => ({
                ...thread,
                pinnedAt: null,
                snoozedUntil: null,
                mayBeLive: thread.activityRunStatus !== null,
                hasRemoteTasks: thread.id.startsWith("remote-"),
              })),
            ),
          readShellSnapshot: (options) =>
            Effect.succeed(
              Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 0,
                threads: threads.filter(
                  (thread) => options?.threadIds?.includes(thread.id) ?? true,
                ),
                archivedThreads: [],
              }),
            ),
        }),
        provideServiceOverride(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        }),
        provideServiceOverride(ProjectService.ProjectService, {
          getShell: () => Effect.succeedNone,
        }),
        (effect) =>
          PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>().pipe(
            Effect.flatMap((changes) =>
              effect.pipe(
                provideServiceOverride(ProjectEnrichment.ProjectEnrichmentService, {
                  subscribeChanges: PubSub.subscribe(changes),
                }),
              ),
            ),
          ),
      );

    const recent = threads.slice(3, 28).map((thread) => thread.id);
    const full = yield* firstSnapshot({});
    assert.deepEqual(
      full?.threads.map((thread) => thread.id),
      threads.map((thread) => thread.id),
    );
    assert.isUndefined(full?.olderSettled);
    const withoutChildren = yield* firstSnapshot({ omitIdleSubagents: true });
    assert.deepEqual(
      withoutChildren?.threads.map((thread) => thread.id),
      [
        "parent",
        "live",
        ...recent,
        "old",
        "remote-parent",
        "remote-child-parent",
        "chain-middle",
        "chain-leaf",
        "nested-root",
      ],
    );
    // A linked environment's clients nest its task under its parent, so that parent stays: an
    // older settled thread or an idle subagent.
    const withoutOld = yield* firstSnapshot({ omitIdleSubagents: true, omitOlderSettled: true });
    assert.deepEqual(
      withoutOld?.threads.map((thread) => thread.id),
      [
        "parent",
        "live",
        ...recent,
        "remote-parent",
        "remote-child-parent",
        "chain-middle",
        "chain-leaf",
        "nested-root",
      ],
    );
    assert.deepEqual(withoutOld?.olderSettled?.counts, [
      { projectId: ProjectId.make("project"), count: 3 },
    ]);
  }).pipe(Effect.scoped, Effect.provide(layerShellReplay)),
);
