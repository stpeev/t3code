// oxlint-disable effecttsgo/global-console, effecttsgo/global-date -- Synchronous projection code has no Effect runtime; the server captures stderr.
import * as DateTime from "effect/DateTime";

const SUSPICIOUS_ACTIVITY_AGE_MS = 5 * 60 * 1000;

export interface ShellActivityRunProbeInput {
  readonly threadId: string;
  readonly threadTitle: string | undefined;
  readonly activityRun: {
    readonly id: string;
    readonly status: string;
    readonly requestedAt: DateTime.Utc;
    readonly ordinal: number;
  } | null;
  readonly activeRun: {
    readonly id: string;
    readonly status: string;
  } | null;
  readonly allRuns: ReadonlyArray<{
    readonly id: string;
    readonly status: string;
    readonly ordinal: number;
    readonly requestedAt: DateTime.Utc;
    readonly completedAt: DateTime.Utc | null;
  }>;
}

export const logShellActivityRun = (input: ShellActivityRunProbeInput): void => {
  if (input.activityRun === null) return;

  const requestedMs = DateTime.toEpochMillis(input.activityRun.requestedAt);
  const ageMs = Date.now() - requestedMs;
  if (ageMs < SUSPICIOUS_ACTIVITY_AGE_MS) return;

  const ageMinutes = Math.round(ageMs / 60000);
  const runSummary = input.allRuns
    .map((r) => {
      const done = r.completedAt !== null ? "(done)" : "";
      return `${r.status}#${r.ordinal}${done}`;
    })
    .join(",");

  console.warn(
    `[shell-runtime-probe] STALE-ACTIVE thread=${input.threadId} ` +
      `title=${JSON.stringify(input.threadTitle ?? null)} ` +
      `activityRun=${input.activityRun.id} ` +
      `status=${input.activityRun.status} ` +
      `ordinal=${input.activityRun.ordinal} ` +
      `requestedAt=${DateTime.formatIso(input.activityRun.requestedAt)} ` +
      `ageMin=${ageMinutes} ` +
      `activeRun=${input.activeRun?.id ?? "null"}:${input.activeRun?.status ?? "null"} ` +
      `runsCount=${input.allRuns.length} ` +
      `runs=[${runSummary}]`,
  );
};
