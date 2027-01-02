import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import {
  ORCHESTRATION_V2_SHELL_MESSAGE_SNIPPET_MAX_CHARS,
  OrchestrationV2Command,
  OrchestrationV2ThreadShellJson,
  truncateShellMessageSnippetText,
} from "./orchestrationV2.ts";

describe("thread open stats", () => {
  it("reads a thread whose open stats this build cannot read, without them", () => {
    const shell = {
      id: "thread-test",
      projectId: "project-test",
      title: "Thread",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: "thread-test", parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "mobile",
      latestRunId: null,
      activeRunId: null,
      status: "idle",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
      itemCount: 0,
      visibleItemCount: 0,
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      deletedAt: null,
    };
    const decode = Schema.decodeUnknownSync(OrchestrationV2ThreadShellJson);
    const opens = { openedAt: 1, score: 1, picks: [{ query: "upl", at: 1 }] };
    expect(decode({ ...shell, opens }).opens).toEqual(opens);
    expect(decode({ ...shell, opens: { openedAt: "2026-10-01", score: 1 } }).opens).toBeNull();
    // Older servers send no lastUserMessage; newer ones get it decoded.
    expect(decode(shell).lastUserMessage).toBeUndefined();
    const withLastUserMessage = decode({
      ...shell,
      lastUserMessage: {
        id: "message:last",
        text: "hello",
        createdAt: "2026-10-01T00:00:00.000Z",
      },
    });
    expect(withLastUserMessage.lastUserMessage?.id).toBe("message:last");
    expect(withLastUserMessage.lastUserMessage?.text).toBe("hello");
    expect(DateTime.formatIso(withLastUserMessage.lastUserMessage!.createdAt)).toBe(
      "2026-10-01T00:00:00.000Z",
    );
  });
});

describe("shell message snippet bound", () => {
  it("truncates beyond the snippet bound and keeps short text as is", () => {
    const long = "x".repeat(ORCHESTRATION_V2_SHELL_MESSAGE_SNIPPET_MAX_CHARS + 10);
    expect(truncateShellMessageSnippetText(long)).toHaveLength(
      ORCHESTRATION_V2_SHELL_MESSAGE_SNIPPET_MAX_CHARS + 1,
    );
    expect(truncateShellMessageSnippetText("short")).toBe("short");
  });
});

const decodeOrchestrationV2Command = Schema.decodeUnknownSync(OrchestrationV2Command);

describe("delegated_task.request parent anchoring", () => {
  const base = {
    type: "delegated_task.request",
    createdBy: "system",
    creationSource: "server",
    commandId: "command:runless-decode",
    parentThreadId: "thread:runless-parent",
    task: "Break the epic into stories.",
    title: "Breakdown (Epic)",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
  };

  it("decodes a null parent run/node pair for run-less detached dispatch", () => {
    const command = decodeOrchestrationV2Command({
      ...base,
      parentRunId: null,
      parentNodeId: null,
    });
    expect(command.type).toBe("delegated_task.request");
    if (command.type === "delegated_task.request") {
      expect(command.parentRunId).toBeNull();
      expect(command.parentNodeId).toBeNull();
    }
  });

  it("still decodes a run-backed parent pair", () => {
    const command = decodeOrchestrationV2Command({
      ...base,
      parentRunId: "run:parent",
      parentNodeId: "node:parent-root",
    });
    if (command.type === "delegated_task.request") {
      expect(command.parentRunId).toBe("run:parent");
      expect(command.parentNodeId).toBe("node:parent-root");
    } else {
      throw new Error("expected delegated_task.request");
    }
  });
});
