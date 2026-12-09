import { resolveProjectExpanded } from "../uiStateStore";
import { describe, expect, it } from "vite-plus/test";
import { sidebarFolderExpansionKeys } from "./Sidebar.logic";
import {
  filterSidebarV2VisibleThreads,
  isSidebarEnvironmentShortcutCommand,
  resolveSidebarEnvironmentExcludedIds,
  resolveSidebarEnvironmentScope,
  resolveSidebarEnvironmentScopeIds,
  resolveSidebarEnvironmentScopeToggle,
  resolveSidebarEnvironmentShortcut,
  resolveSidebarExcludedEnvironmentIds,
} from "./Sidebar.logic.fork";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  SIDEBAR_ENVIRONMENT_ALL_KEYBINDING_COMMAND,
  SIDEBAR_ENVIRONMENT_KEYBINDING_COMMANDS,
} from "@t3tools/contracts/keybindings";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { resolveShortcutCommand } from "../keybindings";
import { makeThreadFixture } from "../test-fixtures";
import { resolveSidebarRouteReveal } from "./sidebar/routeReveal.fork";

describe("resolveSidebarRouteReveal", () => {
  const scopedProjectKeys = new Set(["environment-test:project-scoped"]);
  const hidden = makeThreadFixture({ projectId: ProjectId.make("project-other") });
  const hiddenKey = "environment-test:thread-test";
  const findThread = (key: string) => (key === hiddenKey ? hidden : undefined);

  it("widens the scope for a newly opened thread the scope hides", () => {
    expect(
      resolveSidebarRouteReveal({
        reveal: { observedKey: "environment-test:other", pendingKey: null },
        routeKey: hiddenKey,
        routeKeyInPlace: false,
        isSearching: false,
        scopedProjectKeys,
        scopedEnvironmentIds: null,
        delegatedUnderParent: new Set(),
        findThread,
      }),
    ).toMatchObject({ pendingKey: hiddenKey, widensScope: true, revealEnvironmentId: null });
  });

  it("never widens for a thread whose reveal already completed", () => {
    // A remount's once-per-mount scroll must keep the scope the user chose.
    expect(
      resolveSidebarRouteReveal({
        reveal: { observedKey: hiddenKey, pendingKey: null },
        routeKey: hiddenKey,
        routeKeyInPlace: false,
        isSearching: false,
        scopedProjectKeys,
        scopedEnvironmentIds: null,
        delegatedUnderParent: new Set(),
        findThread,
      }),
    ).toMatchObject({ pendingKey: null, widensScope: false, revealEnvironmentId: null });
  });

  it("widens again for a thread reopened before the thread between them listed its row", () => {
    // The user scoped away from the open thread, then went to a thread whose row
    // never mounted, then came back.
    const reveal = { observedKey: hiddenKey, pendingKey: null };
    const resolve = (routeKey: string) =>
      resolveSidebarRouteReveal({
        reveal,
        routeKey,
        routeKeyInPlace: false,
        isSearching: false,
        scopedProjectKeys,
        scopedEnvironmentIds: null,
        delegatedUnderParent: new Set(),
        findThread,
      });
    resolve("environment-test:unlisted");
    expect(resolve(hiddenKey)).toMatchObject({
      pendingKey: hiddenKey,
      widensScope: true,
      revealEnvironmentId: null,
    });
  });

  it("holds a pending reveal without widening while searching", () => {
    expect(
      resolveSidebarRouteReveal({
        reveal: { observedKey: hiddenKey, pendingKey: hiddenKey },
        routeKey: hiddenKey,
        routeKeyInPlace: false,
        isSearching: true,
        scopedProjectKeys,
        scopedEnvironmentIds: null,
        delegatedUnderParent: new Set(),
        findThread,
      }),
    ).toMatchObject({ pendingKey: hiddenKey, widensScope: false, revealEnvironmentId: null });
  });

  it("reveals the opened thread's environment when the environment scope hides it", () => {
    const remoteThread = makeThreadFixture({
      environmentId: EnvironmentId.make("environment-remote"),
    });
    const remoteKey = scopedThreadKey(scopeThreadRef(remoteThread.environmentId, remoteThread.id));
    expect(
      resolveSidebarRouteReveal({
        reveal: { observedKey: hiddenKey, pendingKey: null },
        routeKey: remoteKey,
        routeKeyInPlace: false,
        isSearching: false,
        scopedProjectKeys: null,
        scopedEnvironmentIds: new Set([EnvironmentId.make("environment-test")]),
        delegatedUnderParent: new Set(),
        findThread: (key) => (key === remoteKey ? remoteThread : undefined),
      }),
    ).toMatchObject({
      pendingKey: remoteKey,
      widensScope: true,
      revealEnvironmentId: EnvironmentId.make("environment-remote"),
    });
  });

  it("leaves the environment scope alone when the project scope hid the route thread", () => {
    expect(
      resolveSidebarRouteReveal({
        reveal: { observedKey: "environment-test:other", pendingKey: null },
        routeKey: hiddenKey,
        routeKeyInPlace: false,
        isSearching: false,
        scopedProjectKeys,
        scopedEnvironmentIds: new Set([EnvironmentId.make("environment-test")]),
        delegatedUnderParent: new Set(),
        findThread,
      }),
    ).toMatchObject({ pendingKey: hiddenKey, widensScope: true, revealEnvironmentId: null });
  });

  it("does not widen when the environment scope already includes the route thread's environment", () => {
    expect(
      resolveSidebarRouteReveal({
        reveal: { observedKey: "environment-test:other", pendingKey: null },
        routeKey: hiddenKey,
        routeKeyInPlace: false,
        isSearching: false,
        scopedProjectKeys: null,
        scopedEnvironmentIds: new Set([EnvironmentId.make("environment-test")]),
        delegatedUnderParent: new Set(),
        findThread,
      }),
    ).toMatchObject({ pendingKey: hiddenKey, widensScope: false, revealEnvironmentId: null });
  });
});

describe("filterSidebarV2VisibleThreads environment scope", () => {
  const local = EnvironmentId.make("environment-local");
  const remote = EnvironmentId.make("environment-remote");
  const threadIn = (id: string, environmentId: EnvironmentId) =>
    makeThreadFixture({ id: ThreadId.make(id), environmentId });

  it("keeps only threads whose environment is in the scope", () => {
    const threads = [threadIn("thread-a", local), threadIn("thread-b", remote)];
    expect(
      filterSidebarV2VisibleThreads(threads, null, new Set(), new Set([local])).map(
        (thread) => thread.id,
      ),
    ).toEqual([ThreadId.make("thread-a")]);
  });

  it("treats a null scope as every environment", () => {
    const threads = [threadIn("thread-a", local), threadIn("thread-b", remote)];
    expect(filterSidebarV2VisibleThreads(threads, null, new Set(), null)).toHaveLength(2);
  });

  it("combines with the project scope", () => {
    const threads = [
      makeThreadFixture({
        id: ThreadId.make("thread-a"),
        environmentId: local,
        projectId: ProjectId.make("project-one"),
      }),
      makeThreadFixture({
        id: ThreadId.make("thread-b"),
        environmentId: local,
        projectId: ProjectId.make("project-two"),
      }),
    ];
    expect(
      filterSidebarV2VisibleThreads(
        threads,
        new Set([`${local}:project-one`]),
        new Set(),
        new Set([local]),
      ).map((thread) => thread.id),
    ).toEqual([ThreadId.make("thread-a")]);
  });
});

describe("resolveSidebarEnvironmentScopeIds", () => {
  it("drops stored ids whose environment is gone and keeps known ones in stored order", () => {
    const local = EnvironmentId.make("environment-local");
    const remote = EnvironmentId.make("environment-remote");
    const gone = EnvironmentId.make("environment-gone");
    expect(
      resolveSidebarEnvironmentScopeIds({
        environmentIds: [local, remote],
        persistedIds: [gone, remote, local],
      }),
    ).toEqual([remote, local]);
  });

  it("reads as unscoped when no stored id survives", () => {
    expect(
      resolveSidebarEnvironmentScopeIds({
        environmentIds: [EnvironmentId.make("environment-local")],
        persistedIds: [EnvironmentId.make("environment-gone")],
      }),
    ).toEqual([]);
  });
});

describe("canonical environment filter mapping", () => {
  const local = EnvironmentId.make("environment-local");
  const vps = EnvironmentId.make("environment-vps");
  const cloud = EnvironmentId.make("environment-cloud");
  const all = [local, vps, cloud];

  it("migrates a legacy inclusion scope and ignores environments no longer in the catalog", () => {
    expect(
      resolveSidebarExcludedEnvironmentIds({
        environmentIds: all,
        excludedIds: [],
        legacyScopeIds: [vps],
      }),
    ).toEqual([local, cloud]);
    expect(
      resolveSidebarExcludedEnvironmentIds({
        environmentIds: all,
        excludedIds: [],
        legacyScopeIds: [EnvironmentId.make("environment-gone")],
      }),
    ).toEqual([]);
    expect(
      resolveSidebarExcludedEnvironmentIds({
        environmentIds: all,
        excludedIds: [cloud],
        legacyScopeIds: undefined,
      }),
    ).toEqual([cloud]);
  });

  it("distinguishes all environments from no environments", () => {
    expect(resolveSidebarEnvironmentScope({ environmentIds: all, excludedIds: [] })).toBeNull();
    expect(resolveSidebarEnvironmentScope({ environmentIds: all, excludedIds: [vps] })).toEqual([
      local,
      cloud,
    ]);
    expect(resolveSidebarEnvironmentScope({ environmentIds: all, excludedIds: all })).toEqual([]);
  });

  it("maps the toggle scope back to exclusions", () => {
    expect(resolveSidebarEnvironmentExcludedIds({ environmentIds: all, scopeIds: null })).toEqual(
      [],
    );
    expect(resolveSidebarEnvironmentExcludedIds({ environmentIds: all, scopeIds: [vps] })).toEqual([
      local,
      cloud,
    ]);
    expect(resolveSidebarEnvironmentExcludedIds({ environmentIds: all, scopeIds: [] })).toEqual(
      all,
    );
  });
});

describe("resolveSidebarEnvironmentScopeToggle", () => {
  const local = EnvironmentId.make("environment-local");
  const vps = EnvironmentId.make("environment-vps");
  const cloud = EnvironmentId.make("environment-cloud");
  const all = [local, vps, cloud];

  it("shows only the clicked environment, even when it is already the only one", () => {
    expect(
      resolveSidebarEnvironmentScopeToggle({
        scopedIds: [],
        allIds: all,
        target: vps,
        additive: false,
      }),
    ).toEqual([vps]);
    expect(
      resolveSidebarEnvironmentScopeToggle({
        scopedIds: [vps],
        allIds: all,
        target: vps,
        additive: false,
      }),
    ).toEqual([vps]);
    expect(
      resolveSidebarEnvironmentScopeToggle({
        scopedIds: [local],
        allIds: all,
        target: vps,
        additive: false,
      }),
    ).toEqual([vps]);
  });

  it("shift-click removes the target from an all-scope and toggles membership otherwise", () => {
    expect(
      resolveSidebarEnvironmentScopeToggle({
        scopedIds: null,
        allIds: all,
        target: vps,
        additive: true,
      }),
    ).toEqual([local, cloud]);
    expect(
      resolveSidebarEnvironmentScopeToggle({
        scopedIds: [local],
        allIds: all,
        target: vps,
        additive: true,
      }),
    ).toEqual([local, vps]);
    expect(
      resolveSidebarEnvironmentScopeToggle({
        scopedIds: [local, vps],
        allIds: all,
        target: vps,
        additive: true,
      }),
    ).toEqual([local]);
  });

  it("collapses a full selection back to the all-scope", () => {
    expect(
      resolveSidebarEnvironmentScopeToggle({
        scopedIds: [local, cloud],
        allIds: all,
        target: vps,
        additive: true,
      }),
    ).toBeNull();
  });

  it("keeps an empty selection distinct from the all-scope", () => {
    expect(
      resolveSidebarEnvironmentScopeToggle({
        scopedIds: [],
        allIds: all,
        target: vps,
        additive: true,
      }),
    ).toEqual([vps]);
  });
});

describe("sidebar environment shortcuts", () => {
  const local = EnvironmentId.make("environment-local");
  const vps = EnvironmentId.make("environment-vps");
  const cloud = EnvironmentId.make("environment-cloud");
  const all = [local, vps, cloud];
  const commandForIndex = (index: number) => ({
    key: String(index),
    metaKey: true,
    ctrlKey: false,
    shiftKey: false,
    altKey: true,
  });

  it("claims every environment command and no other", () => {
    expect(
      SIDEBAR_ENVIRONMENT_KEYBINDING_COMMANDS.filter(isSidebarEnvironmentShortcutCommand),
    ).toEqual([...SIDEBAR_ENVIRONMENT_KEYBINDING_COMMANDS]);
    expect(isSidebarEnvironmentShortcutCommand(SIDEBAR_ENVIRONMENT_ALL_KEYBINDING_COMMAND)).toBe(
      true,
    );
    for (const other of ["thread.jump.1", "thread.next", "sidebar.environment.10", ""]) {
      expect(isSidebarEnvironmentShortcutCommand(other)).toBe(false);
    }
    expect(isSidebarEnvironmentShortcutCommand(null)).toBe(false);
  });

  // A listener that filters keydowns by the commands it handles must resolve these, or the
  // tooltip's chords reach a handler that never sees them.
  it("resolves the default chords through such a filter", () => {
    const resolve = (index: number) =>
      resolveShortcutCommand(commandForIndex(index), DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "MacIntel",
        matchCommand: isSidebarEnvironmentShortcutCommand,
        context: { terminalFocus: false },
      });
    expect(resolve(3)).toBe("sidebar.environment.3");
    expect(resolve(0)).toBe("sidebar.environment.all");
  });

  it("solo-scopes the indexed environment and shows all for All", () => {
    expect(
      resolveSidebarEnvironmentShortcut({
        command: "sidebar.environment.2",
        environmentIds: all,
        scopedIds: [],
      }),
    ).toEqual([vps]);
    expect(
      resolveSidebarEnvironmentShortcut({
        command: "sidebar.environment.all",
        environmentIds: all,
        scopedIds: [vps],
      }),
    ).toBeNull();
  });

  it("ignores other commands and an index past the catalog", () => {
    expect(
      resolveSidebarEnvironmentShortcut({
        command: "thread.jump.1",
        environmentIds: all,
        scopedIds: [],
      }),
    ).toBeUndefined();
    expect(
      resolveSidebarEnvironmentShortcut({
        command: "sidebar.environment.9",
        environmentIds: all,
        scopedIds: [],
      }),
    ).toBeUndefined();
    expect(
      resolveSidebarEnvironmentShortcut({ command: null, environmentIds: all, scopedIds: [] }),
    ).toBeUndefined();
  });
});

describe("sidebarFolderExpansionKeys", () => {
  it("honors a collapse the legacy sidebar saved under a member's cwd", () => {
    const keys = sidebarFolderExpansionKeys({
      projectKey: "github.com/pingdotgg/t3code",
      memberProjects: [{ physicalProjectKey: "local:/code/t3code", workspaceRoot: "/code/t3code" }],
    });
    const cwdKey = keys.at(-1)!;

    expect(resolveProjectExpanded({}, keys)).toBe(true);
    expect(resolveProjectExpanded({ [cwdKey]: false }, keys)).toBe(false);
    expect(resolveProjectExpanded({ [keys[0]!]: true, [cwdKey]: false }, keys)).toBe(true);
  });
});
