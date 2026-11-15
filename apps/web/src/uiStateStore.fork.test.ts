import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  legacyProjectCwdPreferenceKey,
  parsePersistedState,
  PERSISTED_STATE_KEY,
  type PersistedUiState,
  persistState,
  resolveProjectExpanded,
  type UiState,
  useUiStateStore,
} from "./uiStateStore";

function makeUiState(overrides: Partial<UiState> = {}): UiState {
  return {
    projectExpandedById: {},
    projectOrder: [],
    sidebarProjectScopeKeys: [],
    sidebarExcludedEnvironmentIds: [],
    threadLastVisitedAtById: {},
    threadChangedFilesExpandedById: {},
    defaultAdvertisedEndpointKey: null,
    pullRequestMergeMethod: "merge",
    ...overrides,
  };
}

describe("parsePersistedState", () => {
  it("hydrates raw UI-owned state without server entities", () => {
    const parsed = parsePersistedState({
      projectExpandedById: {
        logical: false,
        invalid: "no" as unknown as boolean,
      },
      projectOrder: ["physical-b", "", "physical-a", "physical-b"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
        invalid: "not-a-date",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
    });

    expect(parsed).toEqual({
      projectExpandedById: {
        logical: false,
      },
      projectOrder: ["physical-b", "physical-a"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
      sidebarProjectScopeKeys: [],
      sidebarExcludedEnvironmentIds: [],
      threadChangedFilesExpandedById: {},
      pullRequestMergeMethod: "merge",
    });
  });
});

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    clear: () => {
      store.clear();
    },
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
  };
}

describe("uiStateStore persistence", () => {
  let localStorageStub: Storage;

  beforeEach(() => {
    localStorageStub = createLocalStorageStub();
    vi.stubGlobal("window", { localStorage: localStorageStub });
    vi.stubGlobal("localStorage", localStorageStub);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("persists raw UI preferences including thread visit markers", () => {
    const state = makeUiState({
      projectExpandedById: {
        logical: false,
      },
      projectOrder: ["physical-b", "physical-a"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      threadChangedFilesExpandedById: {
        "environment:thread-1": {
          "turn-1": false,
          "turn-2": true,
        },
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
    });

    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    expect(persisted).toEqual({
      projectExpandedById: {
        logical: false,
      },
      projectOrder: ["physical-b", "physical-a"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
      sidebarProjectScopeKeys: [],
      sidebarProjectScopeKey: null,
      sidebarExcludedEnvironmentIds: [],
      threadChangedFilesExpansionVersion: 2,
      threadChangedFilesExpandedById: {
        "environment:thread-1": {
          "turn-1": false,
          "turn-2": true,
        },
      },
      pullRequestMergeMethod: "merge",
    });
    expect(parsePersistedState(persisted)).toEqual({
      ...state,
    });
  });

  it("restores the sidebar project scope across reloads", () => {
    const keys = ["github.com/pingdotgg/t3code", "github.com/pingdotgg/uploadthing"];
    persistState(makeUiState({ sidebarProjectScopeKeys: keys }));

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;

    expect(parsePersistedState(persisted).sidebarProjectScopeKeys).toEqual(keys);
  });

  it("keeps a single-project scope readable by older clients", () => {
    persistState(makeUiState({ sidebarProjectScopeKeys: ["github.com/pingdotgg/t3code"] }));

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;

    expect(persisted.sidebarProjectScopeKey).toBe("github.com/pingdotgg/t3code");
  });

  it("keeps legacy projects omitted from the expanded list collapsed across a save and reload", () => {
    const projectAKey = legacyProjectCwdPreferenceKey("/repo/a");
    const projectBKey = legacyProjectCwdPreferenceKey("/repo/b");
    const migrated = parsePersistedState({ expandedProjectCwds: ["/repo/a"] });
    expect(resolveProjectExpanded(migrated.projectExpandedById, [projectBKey])).toBe(false);

    persistState({ ...migrated, pullRequestMergeMethod: "squash" });
    const reloaded = parsePersistedState(
      JSON.parse(localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}") as PersistedUiState,
    );

    expect(resolveProjectExpanded(reloaded.projectExpandedById, [projectAKey])).toBe(true);
    expect(resolveProjectExpanded(reloaded.projectExpandedById, [projectBKey])).toBe(false);
  });

  it("restores a single-project scope saved before multi-project filtering", () => {
    expect(
      parsePersistedState({ sidebarProjectScopeKey: "github.com/pingdotgg/t3code" })
        .sidebarProjectScopeKeys,
    ).toEqual(["github.com/pingdotgg/t3code"]);
  });

  it("prefers the legacy inclusion scope whenever it is present", () => {
    const ids = [EnvironmentId.make("environment-local"), EnvironmentId.make("environment-vps")];
    const legacy = parsePersistedState({
      sidebarExcludedEnvironmentIds: [],
      sidebarEnvironmentScopeIds: ids,
    });
    expect(legacy.sidebarEnvironmentScopeIds).toEqual(ids);
    expect(legacy.sidebarExcludedEnvironmentIds).toEqual([]);

    const canonical = parsePersistedState({ sidebarExcludedEnvironmentIds: [] });
    expect(canonical.sidebarEnvironmentScopeIds).toBeUndefined();
    expect(
      parsePersistedState({
        sidebarEnvironmentScopeIds: ["environment-local", "", 42 as unknown as string],
      }).sidebarEnvironmentScopeIds,
    ).toEqual([EnvironmentId.make("environment-local")]);
  });

  it("preserves the legacy inclusion scope until canonical exclusions replace it", () => {
    const local = EnvironmentId.make("environment-local");
    const vps = EnvironmentId.make("environment-vps");
    const legacy = parsePersistedState({
      sidebarExcludedEnvironmentIds: [local],
      sidebarEnvironmentScopeIds: [vps],
    });

    persistState({ ...legacy, pullRequestMergeMethod: "squash" });
    const beforeMigration = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    expect(beforeMigration.sidebarEnvironmentScopeIds).toEqual([vps]);
    expect(beforeMigration.sidebarExcludedEnvironmentIds).toBeUndefined();
    expect(parsePersistedState(beforeMigration).sidebarEnvironmentScopeIds).toEqual([vps]);

    persistState({
      ...legacy,
      sidebarEnvironmentScopeIds: undefined,
      sidebarExcludedEnvironmentIds: [local],
    });
    const afterMigration = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    expect(afterMigration.sidebarExcludedEnvironmentIds).toEqual([local]);
    expect(afterMigration.sidebarEnvironmentScopeIds).toBeUndefined();
  });

  it("keeps legacy preferences through unrelated saves and persists their migration", async () => {
    vi.useFakeTimers();
    const original = useUiStateStore.getState();
    try {
      const local = EnvironmentId.make("environment-local");
      const vps = EnvironmentId.make("environment-vps");
      useUiStateStore.setState(
        parsePersistedState({
          sidebarExcludedEnvironmentIds: [local],
          sidebarEnvironmentScopeIds: [vps],
        }),
      );
      useUiStateStore.setState({ pullRequestMergeMethod: "squash" });
      await vi.advanceTimersByTimeAsync(600);

      const beforeMigration = JSON.parse(
        localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
      ) as PersistedUiState;
      expect(beforeMigration.sidebarEnvironmentScopeIds).toEqual([vps]);
      expect(beforeMigration.sidebarExcludedEnvironmentIds).toBeUndefined();

      useUiStateStore.setState((state) => ({
        ...state,
        sidebarExcludedEnvironmentIds: [local],
        sidebarEnvironmentScopeIds: undefined,
      }));
      await vi.advanceTimersByTimeAsync(600);

      const afterMigration = JSON.parse(
        localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
      ) as PersistedUiState;
      expect(afterMigration.sidebarExcludedEnvironmentIds).toEqual([local]);
      expect(afterMigration.sidebarEnvironmentScopeIds).toBeUndefined();
    } finally {
      useUiStateStore.setState(original, true);
      vi.useRealTimers();
    }
  });
});
