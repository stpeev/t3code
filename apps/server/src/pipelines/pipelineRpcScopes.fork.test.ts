import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "@effect/vitest";

import { requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";

// Pipeline RPC scopes, kept out of RpcAuthorization.test.ts so that upstream
// test file stays untouched by the fork.
describe("pipeline RPC authorization scopes", () => {
  it("lets readers see pipelines but keeps writing pipelines.yaml behind settings write", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.pipelinesSubscribe)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.pipelinesGetConfigText)).toBe(
      AuthOrchestrationReadScope,
    );
    for (const method of [
      WS_METHODS.pipelinesListFiles,
      WS_METHODS.pipelinesSubscribeFiles,
      WS_METHODS.pipelinesReadFile,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationReadScope);
    }
    for (const method of [
      WS_METHODS.pipelinesEnsureConfigFile,
      WS_METHODS.pipelinesSaveConfigText,
      WS_METHODS.pipelinesWriteFile,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthSettingsWriteScope);
    }
    for (const method of [
      WS_METHODS.pipelinesStartStage,
      WS_METHODS.pipelinesRecordStage,
      WS_METHODS.pipelinesLeave,
      WS_METHODS.pipelinesSetAutomation,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationOperateScope);
    }
  });
});
