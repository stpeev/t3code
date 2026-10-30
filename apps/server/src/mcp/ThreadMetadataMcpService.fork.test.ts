import { assert, describe, it, vi } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";

const callerThreadId = ThreadId.make("thread-metadata-caller");
const otherThreadId = ThreadId.make("thread-metadata-other");
const targetProjectId = ProjectId.make("project-metadata-target");
const sourceProjectId = ProjectId.make("project-metadata-source");
const sourceWorktreePath = "/source/worktrees/feature";

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-metadata-test"),
  requestNamespace: "provider-session-metadata-test",
  thread: {
    threadId: callerThreadId,
    providerSessionId: "provider-session-metadata-test",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
  name: "thread-metadata-mcp-fork-test",
});

/** Wraps the real in-memory service from `layerBase`, replacing only the methods a test exercises. */
const wrapService = <I, S extends object>(
  tag: Context.Service<I, S>,
  overrides: Partial<S>,
): Layer.Layer<I, never, I> =>
  Layer.effect(
    tag,
    Effect.map(tag, (real) => tag.of({ ...real, ...overrides })),
  );

const makeHarness = (options: { readonly dispatchRefusal?: string } = {}) => {
  const dispatch = vi.fn((command: OrchestrationV2ServerCommand) =>
    options.dispatchRefusal === undefined
      ? Effect.succeed({ sequence: 1, storedEvents: [] })
      : (Effect.fail(
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: options.dispatchRefusal,
          }),
        ) as never),
  );
  const moveThreadTasks = vi.fn(
    (_input: { readonly threadIds: ReadonlyArray<ThreadId>; readonly projectId: ProjectId }) =>
      Effect.void,
  );
  const getThreadShell = vi.fn((id: ThreadId) =>
    Effect.succeed({
      id,
      projectId: sourceProjectId,
      worktreePath: sourceWorktreePath,
      title: "Moved thread",
      titleRegeneration: null,
      linkedPullRequest: null,
      updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      deletedAt: null,
    }),
  );
  const layer = ThreadMetadataMcpService.layer.pipe(
    Layer.provide(
      wrapService(ThreadManagementService.ThreadManagementService, {
        dispatch,
        getThreadShell,
      } as unknown as Partial<ThreadManagementService.ThreadManagementService["Service"]>),
    ),
    Layer.provide(
      wrapService(ScheduledTaskService.ScheduledTaskService, {
        moveThreadTasks,
      } as unknown as Partial<ScheduledTaskService.ScheduledTaskService["Service"]>),
    ),
    Layer.provide(layerBase),
  );
  const move = (threadId?: ThreadId) =>
    ThreadMetadataMcpService.ThreadMetadataMcpService.pipe(
      Effect.flatMap((service) =>
        service.update(scope, {
          action: "move",
          projectId: targetProjectId,
          ...(threadId === undefined ? {} : { threadId }),
        }),
      ),
      Effect.provide(layer),
    );
  return { dispatch, moveThreadTasks, move };
};

describe("ThreadMetadataMcpService move", () => {
  it.effect("moves the thread with the workspace command and re-binds its tasks", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const result = yield* harness.move();
      const [command] = harness.dispatch.mock.calls[0]!;
      if (command.type !== "thread.workspace.move") assert.fail("expected a workspace move");
      assert.equal(command.threadId, callerThreadId);
      assert.equal(command.projectId, targetProjectId);
      assert.isNull(command.worktreePath);
      assert.equal(command.expectedProjectId, sourceProjectId);
      assert.equal(command.expectedWorktreePath, sourceWorktreePath);
      assert.deepEqual(harness.moveThreadTasks.mock.calls, [
        [{ threadIds: [callerThreadId], projectId: targetProjectId }],
      ]);
      assert.equal(result.sequence, 1);
    }),
  );

  it.effect("reports the refusal reason instead of the generic dispatch error", () =>
    Effect.gen(function* () {
      const reason = "Finish or stop the thread's current work before moving it.";
      const error = yield* makeHarness({ dispatchRefusal: reason })
        .move(otherThreadId)
        .pipe(Effect.flip);
      assert.include(error.message, reason);
    }),
  );
});
