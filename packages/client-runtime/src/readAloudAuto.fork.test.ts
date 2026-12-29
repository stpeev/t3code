import { describe, expect, it } from "vite-plus/test";

import {
  READ_ALOUD_AUTO_STORAGE_KEY,
  READ_ALOUD_AUTO_THREADS_STORAGE_KEY,
  resolveAutoEnabled,
  AutoReadAloudQueue,
  SeenAutoIdentities,
  autoConsentKey,
  autoConsentMatches,
  autoRunEligibility,
  autoRunStatusFromItemStatus,
  autoStreamIdentityKey,
  requiresHostedConsent,
  type AutoQueueItem,
  type AutoStreamIdentity,
} from "./readAloudAuto.fork.ts";

const identity: AutoStreamIdentity = { threadId: "thread-1", messageId: "msg-1" };
const item = (over: Partial<AutoQueueItem> = {}): AutoQueueItem => ({
  identity,
  markdown: "text",
  from: 0,
  kind: "stream",
  ...over,
});

describe("requiresHostedConsent", () => {
  it("exempts off, system and local providers (decision 18)", () => {
    expect(requiresHostedConsent("off")).toBe(false);
    expect(requiresHostedConsent("system")).toBe(false);
    expect(requiresHostedConsent("local")).toBe(false);
  });
  it("requires consent for hosted providers", () => {
    expect(requiresHostedConsent("openrouter")).toBe(true);
    expect(requiresHostedConsent("mistral")).toBe(true);
  });
});

describe("autoConsentKey", () => {
  it("keys by provider + environment + mode", () => {
    const key = { provider: "mistral", environmentId: "env-1", mode: "auto" } as const;
    expect(autoConsentKey(key)).toBe("mistral:env-1:auto");
    expect(autoConsentMatches(autoConsentKey(key), key)).toBe(true);
  });
  it("mismatches on provider, environment or missing consent", () => {
    const stored = autoConsentKey({ provider: "mistral", environmentId: "env-1", mode: "auto" });
    expect(
      autoConsentMatches(stored, { provider: "openrouter", environmentId: "env-1", mode: "auto" }),
    ).toBe(false);
    expect(
      autoConsentMatches(stored, { provider: "mistral", environmentId: "env-2", mode: "auto" }),
    ).toBe(false);
    expect(
      autoConsentMatches(null, { provider: "mistral", environmentId: "env-1", mode: "auto" }),
    ).toBe(false);
  });
  it("uses the versioned device-local key constant (decision 1)", () => {
    expect(READ_ALOUD_AUTO_STORAGE_KEY).toBe("t3code:read-aloud-auto:v1");
  });
});

describe("autoRunEligibility (decision 3)", () => {
  it("treats preparing/starting/running as active", () => {
    expect(autoRunEligibility("preparing")).toBe("active");
    expect(autoRunEligibility("starting")).toBe("active");
    expect(autoRunEligibility("running")).toBe("active");
  });
  it("flushes on completed and drops failed/interrupted/cancelled/rolled_back", () => {
    expect(autoRunEligibility("completed")).toBe("completed");
    expect(autoRunEligibility("failed")).toBe("drop");
    expect(autoRunEligibility("interrupted")).toBe("drop");
    expect(autoRunEligibility("cancelled")).toBe("drop");
    expect(autoRunEligibility("rolled_back")).toBe("drop");
  });
  it("waits silently on queued/waiting", () => {
    expect(autoRunEligibility("queued")).toBe("wait");
    expect(autoRunEligibility("waiting")).toBe("wait");
  });
});

describe("autoStreamIdentityKey", () => {
  it("combines thread and message", () => {
    expect(autoStreamIdentityKey(identity)).toBe("thread-1:msg-1");
  });
});

describe("AutoReadAloudQueue (decision 10)", () => {
  it("starts one active item at a time", () => {
    const queue = new AutoReadAloudQueue();
    queue.enqueue(item());
    queue.enqueue(item({ identity: { threadId: "thread-1", messageId: "msg-2" } }));
    expect(queue.startNext()?.identity.messageId).toBe("msg-1");
    expect(queue.startNext()).toBeNull(); // one active reading at a time
    expect(queue.pendingCount).toBe(1);
    queue.completeActive();
    expect(queue.startNext()?.identity.messageId).toBe("msg-2");
  });
  it("clears a single identity from pending and active (manual precedence)", () => {
    const queue = new AutoReadAloudQueue();
    queue.enqueue(item());
    queue.enqueue(item({ identity: { threadId: "thread-1", messageId: "msg-2" } }));
    queue.startNext();
    queue.clearIdentity(identity);
    expect(queue.activeItem).toBeNull();
    expect(queue.pendingCount).toBe(1);
    expect(queue.startNext()?.identity.messageId).toBe("msg-2");
  });
  it("clears everything on disable/thread switch/popout (decisions 8, 14)", () => {
    const queue = new AutoReadAloudQueue();
    queue.enqueue(item());
    queue.startNext();
    queue.clear();
    expect(queue.activeItem).toBeNull();
    expect(queue.pendingCount).toBe(0);
    expect(queue.startNext()).toBeNull();
  });
});

describe("SeenAutoIdentities (decision 4)", () => {
  it("marks, checks and clears identities", () => {
    const seen = new SeenAutoIdentities();
    expect(seen.has(identity)).toBe(false);
    seen.mark(identity);
    expect(seen.has(identity)).toBe(true);
    expect(seen.has({ threadId: "thread-1", messageId: "msg-2" })).toBe(false);
    seen.clear();
    expect(seen.has(identity)).toBe(false);
  });
});

describe("autoRunStatusFromItemStatus (decision 3, code review major 4)", () => {
  it("maps item statuses to feeder run statuses", () => {
    expect(autoRunStatusFromItemStatus("running")).toBe("running");
    expect(autoRunStatusFromItemStatus("completed")).toBe("completed");
    expect(autoRunStatusFromItemStatus("failed")).toBe("failed");
    expect(autoRunStatusFromItemStatus("cancelled")).toBe("cancelled");
    expect(autoRunStatusFromItemStatus("interrupted")).toBe("interrupted");
    expect(autoRunStatusFromItemStatus("idle")).toBe("queued");
    expect(autoRunStatusFromItemStatus("pending")).toBe("queued");
    expect(autoRunStatusFromItemStatus("waiting")).toBe("queued");
  });
});

describe("resolveAutoEnabled (per-thread override, addendum D2)", () => {
  it("derives the overrides key from the global key", () => {
    expect(READ_ALOUD_AUTO_THREADS_STORAGE_KEY).toBe("t3code:read-aloud-auto:v1:threads");
  });
  it("falls back to the global toggle when no override exists", () => {
    expect(resolveAutoEnabled(true, null)).toBe(true);
    expect(resolveAutoEnabled(false, null)).toBe(false);
  });
  it("lets a thread override win in both directions", () => {
    expect(resolveAutoEnabled(false, true)).toBe(true);
    expect(resolveAutoEnabled(true, false)).toBe(false);
  });
});
