import type {
  OrchestrationV2RunStatus,
  OrchestrationV2TurnItemStatus,
} from "@t3tools/contracts/orchestrationV2";

import type { SpeechReadAloudSettings } from "./readAloudMistral.fork.ts";

/**
 * Device-local preference key for automatic read-aloud. Storage access lives in apps/web
 * (readAloudAutoStorage.fork.ts); this module is pure state and key derivation so it stays
 * platform-agnostic (2026-12-27 review M5).
 */
export const READ_ALOUD_AUTO_STORAGE_KEY = "t3code:read-aloud-auto:v1";

/** Per-thread overrides record: scopedThreadKey -> boolean. No entry = fall back to global (D2). */
export const READ_ALOUD_AUTO_THREADS_STORAGE_KEY = `${READ_ALOUD_AUTO_STORAGE_KEY}:threads`;

const READ_ALOUD_AUTO_CONSENT_MODE = "auto" as const;

/**
 * System and local providers synthesize on this device; only hosted providers send reply text to a
 * provider and therefore need hosted consent (decision 18).
 */
export function requiresHostedConsent(provider: SpeechReadAloudSettings["provider"]): boolean {
  return provider !== "off" && provider !== "system" && provider !== "local";
}

export type AutoConsentKey = {
  readonly provider: SpeechReadAloudSettings["provider"];
  readonly environmentId: string | null;
  readonly mode: typeof READ_ALOUD_AUTO_CONSENT_MODE;
};

/** Stable consent key: provider + environment + mode. A mismatch requires fresh consent (decision 18). */
export function autoConsentKey(key: AutoConsentKey): string {
  return `${key.provider}:${key.environmentId ?? "none"}:${key.mode}`;
}

export function autoConsentMatches(
  stored: string | null | undefined,
  key: AutoConsentKey,
): boolean {
  return stored === autoConsentKey(key);
}

/** Effective state for a thread: a per-thread override wins in both directions, else global (D2). */
export function resolveAutoEnabled(globalEnabled: boolean, override: boolean | null): boolean {
  return override ?? globalEnabled;
}

/** What a run status means for automatic narration (decision 3). */
export type AutoRunEligibility = "active" | "completed" | "drop" | "wait";

const ACTIVE_RUN_STATUSES: ReadonlySet<OrchestrationV2RunStatus> = new Set([
  "preparing",
  "starting",
  "running",
]);
const DROP_RUN_STATUSES: ReadonlySet<OrchestrationV2RunStatus> = new Set([
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

export function autoRunEligibility(status: OrchestrationV2RunStatus): AutoRunEligibility {
  if (ACTIVE_RUN_STATUSES.has(status)) return "active";
  if (status === "completed") return "completed";
  if (DROP_RUN_STATUSES.has(status)) return "drop";
  // queued / waiting: not yet eligible — wait silently and drop nothing.
  return "wait";
}

export type AutoStreamIdentity = {
  readonly threadId: string;
  readonly messageId: string;
};

export function autoStreamIdentityKey(identity: AutoStreamIdentity): string {
  return `${identity.threadId}:${identity.messageId}`;
}

export type AutoQueueItem = {
  readonly identity: AutoStreamIdentity;
  readonly markdown: string;
  readonly from: number;
  readonly kind: "stream" | "tail";
};

/**
 * One active reading FIFO shared by streaming and completed answers (decision 10). The streaming
 * feeder (readAloudAutoStreaming.fork.ts) owns live streams; this queue holds explicit items the
 * coordinator enqueues (completion tails, held work) so manual actions can clear all pending work
 * in one place.
 */
export class AutoReadAloudQueue {
  private items: AutoQueueItem[] = [];
  private active: AutoQueueItem | null = null;

  get pendingCount(): number {
    return this.items.length;
  }

  get activeItem(): AutoQueueItem | null {
    return this.active;
  }

  enqueue(item: AutoQueueItem): void {
    this.items.push(item);
  }

  /** Takes the next item only when nothing is active — one active reading at a time. */
  startNext(): AutoQueueItem | null {
    if (this.active !== null) return null;
    this.active = this.items.shift() ?? null;
    return this.active;
  }

  completeActive(): void {
    this.active = null;
  }

  clearIdentity(identity: AutoStreamIdentity): void {
    const key = autoStreamIdentityKey(identity);
    this.items = this.items.filter((item) => autoStreamIdentityKey(item.identity) !== key);
    if (this.active !== null && autoStreamIdentityKey(this.active.identity) === key) {
      this.active = null;
    }
  }

  clear(): void {
    this.items = [];
    this.active = null;
  }
}

/** Identities that must not be restarted implicitly after an abort (decision 4). */
export class SeenAutoIdentities {
  private readonly seen = new Set<string>();

  mark(identity: AutoStreamIdentity): void {
    this.seen.add(autoStreamIdentityKey(identity));
  }

  has(identity: AutoStreamIdentity): boolean {
    return this.seen.has(autoStreamIdentityKey(identity));
  }

  clear(): void {
    this.seen.clear();
  }
}

/** Maps a turn item's status to the feeder's run status (decision 3; 2026-12-27 code review). */
export function autoRunStatusFromItemStatus(
  status: OrchestrationV2TurnItemStatus,
): OrchestrationV2RunStatus {
  switch (status) {
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    default:
      // idle / pending / waiting: not eligible yet (autoRunEligibility maps these to "wait").
      return "queued";
  }
}
