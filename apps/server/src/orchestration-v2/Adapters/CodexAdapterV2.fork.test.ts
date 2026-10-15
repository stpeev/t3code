import { ProviderInstanceId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as CodexAdapterV2 from "./CodexAdapter.ts";

describe("CodexAdapterV2 runtime policy", () => {
  it.effect.each([false, true])(
    "selects native collaboration modes without prompt overrides with hasT3Mcp=%s",
    (hasT3Mcp) =>
      Effect.gen(function* () {
        for (const interactionMode of ["plan", "default"] as const) {
          for (const reasoningEffort of [undefined, "high"] as const) {
            const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
              nativeThreadId: "native-mode-switch",
              codexInput: [{ type: "text", text: "test" }],
              runtimePolicy: { runtimeMode: "full-access", interactionMode, cwd: null },
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5.4",
                ...(reasoningEffort === undefined
                  ? {}
                  : { options: [{ id: "reasoningEffort", value: reasoningEffort }] }),
              },
              ...(hasT3Mcp === undefined ? {} : { hasT3Mcp }),
            });

            assert.deepEqual(params.collaborationMode, {
              mode: interactionMode,
              settings: {
                model: "gpt-5.4",
                ...(reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort }),
              },
            });
            assert.equal(params.effort, reasoningEffort);
            // Some Responses providers reject `detailed`; `auto` is the most detailed a model supports.
            assert.equal(params.summary, "auto");
            assert.equal(params.additionalContext !== undefined, hasT3Mcp === true);
          }
        }
      }) as Effect.Effect<void, unknown, never>,
  );

  it.effect(
    "derives concrete Codex turn policies from every T3 runtime mode",
    () =>
      Effect.gen(function* () {
        const build = (
          runtimeMode: "approval-required" | "auto-accept-edits" | "auto" | "full-access",
        ) =>
          CodexAdapterV2.buildCodexTurnStartParams({
            nativeThreadId: `native-${runtimeMode}`,
            codexInput: [{ type: "text", text: "test" }],
            runtimePolicy: {
              runtimeMode,
              interactionMode: "default",
              cwd: null,
            },
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5.4",
            },
          });

        const approvalRequired = yield* build("approval-required");
        const autoAcceptEdits = yield* build("auto-accept-edits");
        const auto = yield* build("auto");
        const fullAccess = yield* build("full-access");

        assert.equal(approvalRequired.approvalPolicy, "untrusted");
        assert.equal(approvalRequired.approvalsReviewer, "user");
        assert.equal(approvalRequired.sandboxPolicy?.type, "readOnly");
        assert.equal(autoAcceptEdits.approvalPolicy, "on-request");
        assert.equal(autoAcceptEdits.approvalsReviewer, "user");
        assert.equal(autoAcceptEdits.sandboxPolicy?.type, "workspaceWrite");
        assert.equal(auto.approvalPolicy, "on-request");
        assert.equal(auto.approvalsReviewer, "auto_review");
        assert.equal(auto.sandboxPolicy?.type, "workspaceWrite");
        assert.deepEqual(fullAccess.approvalPolicy, {
          granular: {
            mcp_elicitations: true,
            request_permissions: false,
            rules: false,
            sandbox_approval: false,
            skill_approval: false,
          },
        });
        assert.equal(fullAccess.approvalsReviewer, "user");
        assert.equal(fullAccess.sandboxPolicy?.type, "dangerFullAccess");
      }) as Effect.Effect<void, unknown, never>,
  );

  it.effect(
    "grants a multi-folder thread's other folders only to a writable sandbox",
    () =>
      Effect.gen(function* () {
        const workspace = {
          folders: [{ name: "api", path: "/work/api", isGitRepository: true }],
          extraRoots: ["/work/api"],
        };
        const build = (runtimeMode: "approval-required" | "auto-accept-edits" | "full-access") =>
          CodexAdapterV2.buildCodexTurnStartParams({
            nativeThreadId: `native-workspace-${runtimeMode}`,
            codexInput: [{ type: "text", text: "test" }],
            runtimePolicy: { runtimeMode, interactionMode: "default", cwd: "/work/app", workspace },
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
            hasT3Mcp: false,
          });

        const autoAcceptEdits = yield* build("auto-accept-edits");
        assert.deepEqual(autoAcceptEdits.sandboxPolicy, {
          type: "workspaceWrite",
          writableRoots: ["/work/api"],
        });
        assert.deepEqual((yield* build("approval-required")).sandboxPolicy, { type: "readOnly" });
        assert.deepEqual((yield* build("full-access")).sandboxPolicy, { type: "dangerFullAccess" });
        // The folder list reaches the model without T3 Code's MCP tools.
        assert.deepEqual(Object.keys(autoAcceptEdits.additionalContext ?? {}), [
          "t3_code_workspace",
        ]);
        assert.include(
          autoAcceptEdits.additionalContext?.["t3_code_workspace"]?.value,
          "- api (Git repository): /work/api",
        );
      }) as Effect.Effect<void, unknown, never>,
  );

  it.effect(
    "sends MCP app model context as untrusted Codex context",
    () =>
      Effect.gen(function* () {
        const policy = {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: null,
        } as const;
        const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
        const appContext = [
          { key: "mcp_app_todos_list_todos_item-1", text: "Filtered to overdue" },
        ];
        const alone = yield* CodexAdapterV2.buildCodexTurnStartParams({
          nativeThreadId: "native-app-context",
          codexInput: [{ type: "text", text: "what's on my list?" }],
          runtimePolicy: policy,
          modelSelection,
          appContext,
        });
        assert.deepEqual(alone.additionalContext, {
          "mcp_app_todos_list_todos_item-1": { kind: "untrusted", value: "Filtered to overdue" },
        });
        const withT3 = yield* CodexAdapterV2.buildCodexTurnStartParams({
          nativeThreadId: "native-app-context",
          codexInput: [{ type: "text", text: "what's on my list?" }],
          runtimePolicy: policy,
          modelSelection,
          hasT3Mcp: true,
          appContext,
        });
        assert.deepEqual(withT3.additionalContext?.["mcp_app_todos_list_todos_item-1"], {
          kind: "untrusted",
          value: "Filtered to overdue",
        });
        assert.isDefined(withT3.additionalContext?.["t3_code_runtime"]);
      }) as Effect.Effect<void, unknown, never>,
  );

  it("turns off Codex multi-agent per thread only while native subagents are blocked", () => {
    const configFor = (nativeSubagents?: "allowed" | "blocked") =>
      CodexAdapterV2.codexThreadRuntimeParams({
        threadId: null,
        mcpSession: undefined,
        backgroundCompaction: false,
        lateBackgroundCompaction: false,
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: null,
          ...(nativeSubagents === undefined ? {} : { nativeSubagents }),
        },
      }).config;

    assert.deepEqual(configFor("blocked"), {
      ...CodexAdapterV2.CODEX_THREAD_CONFIG,
      "features.multi_agent": false,
      "features.multi_agent_v2": false,
    });
    assert.deepEqual(configFor("allowed"), CodexAdapterV2.CODEX_THREAD_CONFIG);
    assert.deepEqual(configFor(), CodexAdapterV2.CODEX_THREAD_CONFIG);
  });
});
