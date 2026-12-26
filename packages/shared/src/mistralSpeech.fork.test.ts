import { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  cloudSpeechCredentialPatch,
  mistralCredentialPatch,
  mistralSidecarCredential,
  stripMistralSidecarPatch,
} from "./mistralSpeech.fork.ts";
import { applyServerSettingsPatch } from "./serverSettings.ts";

const encodeServerSettings = Schema.encodeSync(ServerSettings);

describe("Mistral credential sidecar patches", () => {
  it("leaves ordinary patches untouched", () => {
    const patch: ServerSettingsPatch = { speechModelId: "model" };
    expect(stripMistralSidecarPatch(patch)).toBe(patch);
    expect(mistralSidecarCredential(patch)).toBeUndefined();
  });

  it("builds legacy and Mistral patches through one policy", () => {
    expect(cloudSpeechCredentialPatch("xai", "secret")).toEqual({
      cloudSpeechCredentials: { xai: "secret" },
    });
    expect(cloudSpeechCredentialPatch("mistral", "secret")).toEqual(
      mistralCredentialPatch("secret"),
    );
  });

  it("diverts only Mistral while preserving sibling settings and credentials", () => {
    const patch = {
      ...mistralCredentialPatch("mistral-secret"),
      speechModelId: "model",
      cloudSpeechCredentials: { mistral: "mistral-secret", xai: "xai-secret" },
    } as unknown as ServerSettingsPatch;
    expect(stripMistralSidecarPatch(patch)).toEqual({
      speechModelId: "model",
      cloudSpeechCredentials: { xai: "xai-secret" },
    });
    const current = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      cloudSpeechCredentials: { xai: "xai-secret" },
    });
    const next = applyServerSettingsPatch(current, patch);
    expect(next.cloudSpeechCredentials).toMatchObject({ xai: "xai-secret" });
    expect(next.cloudSpeechCredentials).not.toHaveProperty("mistral");
    expect(next.speechModelId).toBe("model");
    expect("mistralSidecar" in next).toBe(false);
    expect(JSON.stringify(encodeServerSettings(next))).not.toContain("mistral-secret");
  });

  it("diverts marker-less Mistral patches and identifies malformed values", () => {
    const patch = {
      cloudSpeechCredentials: { mistral: "marker-less", xai: "keep" },
    } as unknown as ServerSettingsPatch;
    expect(stripMistralSidecarPatch(patch)).toEqual({
      cloudSpeechCredentials: { xai: "keep" },
    });
    expect(mistralSidecarCredential(patch)).toBe("marker-less");
    const malformed = {
      cloudSpeechCredentials: { mistral: undefined },
    } as unknown as ServerSettingsPatch;
    expect(stripMistralSidecarPatch(malformed)).toEqual({});
    expect(mistralSidecarCredential(malformed)).toBeUndefined();
  });

  it("reads literal, referenced, removed, and malformed sidecar values safely", () => {
    const reference = {
      provider: SecretProviderId.make("work"),
      reference: "op://Work/Voice/mistral",
    };
    expect(mistralSidecarCredential(mistralCredentialPatch("literal"))).toBe("literal");
    expect(mistralSidecarCredential(mistralCredentialPatch(reference))).toEqual(reference);
    expect(mistralSidecarCredential(mistralCredentialPatch(""))).toBeNull();
    expect(
      mistralSidecarCredential({ mistralSidecar: true } as unknown as ServerSettingsPatch),
    ).toBeUndefined();
  });

  it("does not write a Mistral credential into the main settings document", () => {
    const next = applyServerSettingsPatch(
      DEFAULT_SERVER_SETTINGS,
      mistralCredentialPatch("sidecar-only"),
    );
    expect(next).toEqual(applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {}));
    expect(JSON.stringify(next)).not.toContain("sidecar-only");
  });
});
