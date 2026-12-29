import { describe, expect, it } from "vite-plus/test";

import {
  emitManualReadAloudAction,
  subscribeManualReadAloudActions,
  type ManualReadAloudAction,
} from "./readAloudManualEvents.fork.ts";

describe("manual read-aloud action bus", () => {
  it("notifies subscribers synchronously, before the manual action runs", () => {
    const seen: ManualReadAloudAction[] = [];
    const unsubscribe = subscribeManualReadAloudActions((action) => seen.push(action));
    emitManualReadAloudAction({
      kind: "read",
      readAloudId: "env-1:thread-1:msg-1",
      stopPlayback: true,
    });
    expect(seen).toEqual([
      { kind: "read", readAloudId: "env-1:thread-1:msg-1", stopPlayback: true },
    ]);
    unsubscribe();
  });

  it("stops notifying after unsubscribe and supports multiple listeners", () => {
    const first: ManualReadAloudAction[] = [];
    const second: ManualReadAloudAction[] = [];
    const unsubscribeFirst = subscribeManualReadAloudActions((action) => first.push(action));
    subscribeManualReadAloudActions((action) => second.push(action));
    emitManualReadAloudAction({ kind: "pause", stopPlayback: false });
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    unsubscribeFirst();
    emitManualReadAloudAction({ kind: "stop", stopPlayback: true });
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(2);
  });
});
