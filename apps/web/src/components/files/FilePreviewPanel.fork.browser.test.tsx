import { RegistryContext } from "@effect/atom-react";
import { DEFAULT_THEMES, preloadHighlighter } from "@pierre/diffs";
import type { WorkerPoolManager } from "@pierre/diffs/worker";
import {
  PrimaryConnectionTarget,
  type EnvironmentPresentation,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { AuthEnvironmentScope, type AuthSessionState } from "@t3tools/contracts/auth";
import type { AssetResource } from "@t3tools/contracts/assets";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ProjectReadFileError,
  type ProjectEntry,
  type ProjectListEntriesResult,
  type ProjectReadFileResult,
} from "@t3tools/contracts/project";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ClientSettings } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import JSZip from "jszip";
import { StrictMode, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { act, render as baseRender, stubGlobal } from "../../../test/render";
import appCss from "~/index.css?inline";
import { isMacPlatform } from "~/lib/utils";
import { ToastProvider } from "~/components/ui/toast";
import { useComposerDraftStore } from "~/composerDraftStore";
import {
  createWorkspaceFocusController,
  startWorkspaceFocus,
  workspaceAreaProps,
} from "~/lib/workspaceFocus";
import {
  __resetClientSettingsPersistenceForTests,
  updateClientSettings,
} from "~/hooks/useSettings";
import { setAppearanceMode, setTheme } from "~/hooks/useTheme";
import { I18nProvider } from "~/i18n/I18nProvider";
import { startI18n, whenLocaleReady } from "~/i18n/runtime";
import { ensureLocalApi } from "~/localApi";
import {
  AssetUrlDependenciesContext,
  type AssetUrlDependencies,
  type AssetUrlState,
} from "~/assets/assetUrls";
import { environmentCatalog } from "~/connection/catalog";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { projectEnvironment } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import FilePreviewPanel from "./FilePreviewPanel";
import type { FileBrowserPanelProps } from "./FileBrowserPanel";
import { FileBrowserPanelOverrideContext } from "./fileBrowserPanelContext";
import { createDiffWorkerPool, DiffWorkerPoolOverrideContext } from "../DiffWorkerPoolProvider";
import BinaryViewer from "./BinaryViewer";
import NotebookPreview from "./NotebookPreview";
import OpenXmlOfficeViewer from "./OpenXmlOfficeViewer";
import Presentation from "./office/Presentation";
import type { WordPageSize, WordSpan } from "./office/word-protocol";
import { PREVIEW_PAGE_ROWS } from "./largeTextProtocol";
import { PreviewPositionKey } from "./previewPosition";
import VirtualTablePreview from "./VirtualTablePreview";
import { ChunkedMarkdown } from "./ChunkedMarkdown";
import { markdownPieces } from "./markdownPieces";
import type { OfficeFilePreviewProps } from "./OfficeFilePreview";
import { OfficeFilePreviewOverrideContext } from "./officePreviewContext";
import {
  getOptimisticProjectFileQueryData,
  getProjectFileQueryAtom,
} from "./projectFilesQueryState";

const state = vi.hoisted(() => ({
  file: null as ProjectReadFileResult | null,
  readError: null as ProjectReadFileError | null,
  fileRefresh: vi.fn(),
  writeFile: vi.fn(),
  assetUrl: { _tag: "Loading" } as AssetUrlState,
  assetUrlForRevision: null as ((revision: string | null | undefined) => AssetUrlState) | null,
  assetResources: [] as Array<AssetResource>,
  mintUrl: vi.fn<() => Promise<string | null>>(),
}));

type FileQueryResult = AsyncResult.AsyncResult<ProjectReadFileResult, unknown>;
type FileQueryAtom = Atom.Writable<FileQueryResult>;
type EntriesResult = AsyncResult.AsyncResult<ProjectListEntriesResult, unknown>;
type EntriesAtom = Atom.Writable<EntriesResult>;

const fileQueryAtoms = new Map<string, FileQueryAtom>();
const fileQueryAtomSet = new Set<FileQueryAtom>();
const fileQueryInputs = new WeakMap<
  FileQueryAtom,
  { readonly file: ProjectReadFileResult | null; readonly readError: ProjectReadFileError | null }
>();
const entriesAtoms = new Map<string, EntriesAtom>();
const sessionAtoms = new Map<
  string,
  Atom.Writable<AsyncResult.AsyncResult<AuthSessionState, unknown>>
>();
const connectionAtoms = new Map<string, Atom.Writable<Option.Option<PreparedConnection>>>();
const configAtoms = new Map<string, Atom.Writable<ServerConfig | null>>();
const presentationAtoms = new Map<string, Atom.Writable<EnvironmentPresentation | null>>();

let testSequence = 0;
let environmentId = EnvironmentId.make("markdown-preview-test-0");
let threadRef = { environmentId, threadId: ThreadId.make("thread") };
let workerPoolOverride: WorkerPoolManager | null = null;

function resetState() {
  state.file = null;
  state.readError = null;
  state.fileRefresh.mockReset();
  state.writeFile.mockReset();
  state.assetUrl = { _tag: "Loading" };
  state.assetUrlForRevision = null;
  state.assetResources = [];
  let mints = 0;
  state.mintUrl.mockReset().mockImplementation(async () => `/assets/report.docx?mint=${++mints}`);
}

function sessionAtom(id: EnvironmentId) {
  let atom = sessionAtoms.get(id);
  if (atom === undefined) {
    const session = {
      authenticated: true,
      permissions: AuthEnvironmentScope.literals,
    } as unknown as AuthSessionState;
    atom = Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(
      AsyncResult.success(session),
    );
    sessionAtoms.set(id, atom);
  }
  return atom;
}

function connectionAtom(id: EnvironmentId) {
  let atom = connectionAtoms.get(id);
  if (atom === undefined) {
    atom = Atom.make<Option.Option<PreparedConnection>>(
      Option.some({
        environmentId: id,
        httpBaseUrl: "http://environment.test",
      } as PreparedConnection),
    );
    connectionAtoms.set(id, atom);
  }
  return atom;
}

function configAtom(id: EnvironmentId | null) {
  const key = id ?? "null";
  let atom = configAtoms.get(key);
  if (atom === undefined) {
    atom = Atom.make<ServerConfig | null>(null);
    configAtoms.set(key, atom);
  }
  return atom;
}

function presentationAtom(id: EnvironmentId) {
  let atom = presentationAtoms.get(id);
  if (atom === undefined) {
    atom = Atom.make<EnvironmentPresentation | null>(null);
    presentationAtoms.set(id, atom);
  }
  return atom;
}

function useLoopbackPresentation() {
  const target = new PrimaryConnectionTarget({
    environmentId,
    label: "Local test environment",
    httpBaseUrl: "http://127.0.0.1:21660",
    wsBaseUrl: "ws://127.0.0.1:21660",
  });
  appAtomRegistry.set(presentationAtom(environmentId), {
    entry: { target, profile: Option.none(), enabled: true },
    connection: { phase: "connected", error: null, traceId: null },
    serverConfig: null,
    refusedRouteIds: [],
  });
}

const rootEntries: readonly ProjectEntry[] = [
  { path: "src", kind: "directory" },
  { path: "server.ts", kind: "file" },
];

environmentCatalog.catalogValueAtom = Atom.make({ isReady: true, entries: new Map() });

function beginPanelTest() {
  testSequence += 1;
  environmentId = EnvironmentId.make(`markdown-preview-test-${testSequence}`);
  threadRef = { environmentId, threadId: ThreadId.make("thread") };
  resetState();
}

// File-scoped like the former module replacements. Individual tests own their state through
// setup(); the exported atom-family seams themselves stay installed for the whole file.
vi.spyOn(environmentSession, "sessionStateAtom").mockImplementation(
  (id) => sessionAtom(id) as never,
);
vi.spyOn(environmentSession, "preparedConnectionValueAtom").mockImplementation(
  (id) => connectionAtom(id) as never,
);
vi.spyOn(environmentSession, "initialConfigValueAtom").mockImplementation(
  (id) => configAtom(id) as never,
);
vi.spyOn(serverEnvironment, "configValueAtom").mockImplementation((id) => configAtom(id) as never);
vi.spyOn(environmentPresentations, "presentationAtom").mockImplementation(
  (id) => presentationAtom(id) as never,
);
vi.spyOn(projectEnvironment, "readFile").mockImplementation((target) => {
  const key = JSON.stringify(target);
  let atom = fileQueryAtoms.get(key);
  if (atom === undefined) {
    atom = Atom.make<FileQueryResult>(AsyncResult.initial(false));
    fileQueryAtoms.set(key, atom);
    fileQueryAtomSet.add(atom);
  }
  return atom as never;
});
vi.spyOn(projectEnvironment, "listEntries").mockImplementation((target) => {
  const key = JSON.stringify(target);
  let atom = entriesAtoms.get(key);
  if (atom === undefined) {
    const directoryPath = target.input.directoryPath ?? "";
    const result: ProjectListEntriesResult = {
      entries: directoryPath === "" ? rootEntries : [],
      truncated: false,
    };
    atom = Atom.make<EntriesResult>(AsyncResult.success(result));
    entriesAtoms.set(key, atom);
  }
  return atom as never;
});
vi.spyOn(projectEnvironment.writeFile, "run").mockImplementation(((
  _registry: unknown,
  input: unknown,
) =>
  Effect.sync(() => {
    state.writeFile(input);
  })) as never);

const refresh = appAtomRegistry.refresh.bind(appAtomRegistry);
vi.spyOn(appAtomRegistry, "refresh").mockImplementation(((atom: unknown) => {
  if (fileQueryAtomSet.has(atom as FileQueryAtom)) {
    state.fileRefresh();
    return;
  }
  return refresh(atom as never);
}) as never);

setTheme("dark");
setAppearanceMode("dark");

const assetUrlDependencies: AssetUrlDependencies = {
  getState: (_environmentId, resource, revision) => {
    if (resource) state.assetResources.push(resource);
    return state.assetUrlForRevision ? state.assetUrlForRevision(revision) : state.assetUrl;
  },
  getRefresh: () => state.mintUrl,
};

function renderOfficePreview({ src }: OfficeFilePreviewProps): ReactNode {
  return <div data-testid="office-preview">{src}</div>;
}

function renderFileBrowserPanel({ onRefreshSelectedFile }: FileBrowserPanelProps): ReactNode {
  return (
    <div role="tree">
      {onRefreshSelectedFile ? (
        <button type="button" onClick={onRefreshSelectedFile}>
          Refresh workspace files
        </button>
      ) : null}
      <button type="button" role="treeitem" data-item-path="src/">
        src
      </button>
      <button type="button" role="treeitem" data-item-path="server.ts">
        server.ts
      </button>
    </div>
  );
}

function withHarness(ui: ReactNode): ReactNode {
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <AssetUrlDependenciesContext.Provider value={assetUrlDependencies}>
        <FileBrowserPanelOverrideContext.Provider value={renderFileBrowserPanel}>
          <DiffWorkerPoolOverrideContext.Provider value={workerPoolOverride}>
            <OfficeFilePreviewOverrideContext.Provider value={renderOfficePreview}>
              {ui}
            </OfficeFilePreviewOverrideContext.Provider>
          </DiffWorkerPoolOverrideContext.Provider>
        </FileBrowserPanelOverrideContext.Provider>
      </AssetUrlDependenciesContext.Provider>
    </RegistryContext.Provider>
  );
}

async function render(ui: ReactNode, options?: Parameters<typeof baseRender>[1]) {
  const screen = await baseRender(withHarness(ui), options);
  const rerender = screen.rerender;
  // The shared renderer owns rerender; keep this file's providers around the next tree as well.
  return { ...screen, rerender: (next: ReactNode) => rerender(withHarness(next)) };
}

function syncFileQuery(relativePath: string) {
  const atom = getProjectFileQueryAtom(
    environmentId,
    "/workspace",
    relativePath,
  ) as unknown as FileQueryAtom;
  fileQueryAtomSet.add(atom);
  const previous = fileQueryInputs.get(atom);
  if (previous?.file === state.file && previous.readError === state.readError) return;
  const result: FileQueryResult =
    state.readError !== null
      ? AsyncResult.failure(Cause.fail(state.readError))
      : state.file !== null
        ? AsyncResult.success(state.file)
        : AsyncResult.initial(false);
  appAtomRegistry.set(atom, result);
  fileQueryInputs.set(atom, { file: state.file, readError: state.readError });
}

function setup() {
  beginPanelTest();
  const keys = ["t3code.fileExplorerOpen", "t3code.renderMarkdown"];
  const previous = keys.map((key) => localStorage.getItem(key));
  localStorage.setItem(keys[0]!, "false");
  localStorage.setItem(keys[1]!, "true");
  return {
    [Symbol.dispose]() {
      for (const [index, key] of keys.entries()) {
        const value = previous[index];
        if (value == null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
    },
  };
}

function markdownPreview(
  truncated: boolean,
  contents = "- [ ] Keep the rest of this file\n",
  relativePath = "tasks.md",
) {
  state.file = {
    relativePath,
    contents,
    byteLength: truncated ? 1_200_000 : contents.length,
    truncated,
  };
  return filePreview(relativePath);
}

function filePreview(
  relativePath: string,
  workspaceMutationId: string | null = null,
  reveal: { line: number; requestId: number } | null = null,
  thread = threadRef,
) {
  syncFileQuery(relativePath);
  return (
    <FilePreviewPanel
      environmentId={environmentId}
      cwd="/workspace"
      projectName="Project"
      relativePath={relativePath}
      threadRef={thread}
      composerDraftTarget={thread}
      keybindings={[]}
      availableEditors={[]}
      openInShortcutEnabled={false}
      revealLine={reveal?.line ?? null}
      revealRequestId={reveal?.requestId ?? 0}
      onOpenFile={vi.fn()}
      onNavigateFolder={vi.fn()}
      folderTrail={undefined}
      onPendingChange={vi.fn()}
      selectedFilePending={false}
      workspaceMutationId={workspaceMutationId}
    />
  );
}

function documentPreview(workspaceMutationId: string, fileRevision: string) {
  state.file = null;
  state.assetUrl = {
    _tag: "Success",
    url: "/assets/report.docx",
    expiresAt: Number.MAX_SAFE_INTEGER,
    fileRevision,
  };
  return filePreview("report.docx", workspaceMutationId);
}

function deepActiveElement() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

describe("source file focus", () => {
  it("hands panel focus to the file's editor, which owns mod+f", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const panel = () => (
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>
    );
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);

    await using screen = await render(panel());
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    expect(focus.focus("panel")).toBe(true);
    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    await screen.rerender(panel());
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard("x");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("xconst server"));

    (deepActiveElement() as HTMLElement).blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
    );
    await vi.waitFor(() => expect(deepActiveElement()).toBeInstanceOf(HTMLInputElement));

    const findField = deepActiveElement() as HTMLInputElement;
    await userEvent.keyboard("server");
    findField.blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    const editor = deepActiveElement() as HTMLElement;
    await userEvent.keyboard("ab");
    await vi.waitFor(() => expect(editor.textContent).toContain("xabconst server"));
    expect(findField.value).toBe("server");
    editorHasFocus();
  });

  it("does not undo a reload from disk back over the reloaded file", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const file = (contents: string) => {
      state.file = {
        relativePath: "server.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return filePreview("server.ts");
    };
    const editor = () =>
      [...document.querySelectorAll("*")]
        .map((element) => element.shadowRoot?.querySelector<HTMLElement>("[data-content]"))
        .find((content) => content != null);

    await using screen = await render(file("const server = 1;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("server = 1"));
    await screen.rerender(file("const server = 2;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("server = 2"));

    editor()!.focus();
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}z{/Meta}" : "{Control>}z{/Control}",
    );
    expect(
      getOptimisticProjectFileQueryData(environmentId, "/workspace", "server.ts")?.contents ??
        "const server = 2;\n",
    ).toBe("const server = 2;\n");
    expect(editor()?.textContent).toContain("server = 2");
  });

  it("focuses the editor when a file row is clicked or activated with Enter", async () => {
    using _settings = setup();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    await using screen = await render(
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")} style={{ width: 900 }}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>,
    );
    using _focus = {
      [Symbol.dispose]: startWorkspaceFocus({ subscribe: () => () => {} } as never),
    };
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
    // The explorer measures its parent row; a wrapper without a box would cap it at the minimum.
    await expect
      .element(screen.getByRole("separator", { name: "Resize file explorer" }))
      .toHaveAttribute("aria-valuemax", "560");
    const folderRow = screen.getByRole("treeitem", { name: "src" });
    const fileRow = screen.getByRole("treeitem", { name: "server.ts" });

    (folderRow.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(folderRow.element());

    await userEvent.click(fileRow);
    await vi.waitFor(editorHasFocus);

    (fileRow.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(editorHasFocus);
  });

  it("does not trap panel focus on the hidden proxy for a read-only workspace file", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const panel = () => (
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>
    );
    const expectVisiblePanelControl = () => {
      const active = document.activeElement;
      expect(active).toBeInstanceOf(HTMLElement);
      expect(active?.matches(".sr-only, [data-file-content-focus]")).toBe(false);
      expect(active?.closest("[data-right-panel-surface-content]")).not.toBeNull();
    };

    await using screen = await render(panel());
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    expect(focus.focus("panel")).toBe(true);
    expect(document.activeElement?.matches("[data-file-content-focus]")).toBe(true);

    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
      readOnly: true,
    };
    await screen.rerender(panel());
    await vi.waitFor(() => {
      expect(document.querySelector("[data-file-content-focus]")).toBeNull();
      expectVisiblePanelControl();
    });

    (document.activeElement as HTMLElement).blur();
    expect(focus.focus("panel", false)).toBe(true);
    expectVisiblePanelControl();
  });
});

describe("source file scroll", () => {
  it("returns a file tab to where it was scrolled after another file was shown", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const sourceFile = (relativePath: string, lines: number) => {
      const contents = Array.from({ length: lines }, (_, i) => `const line${i} = ${i};`).join("\n");
      state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
      // The app mounts under StrictMode, whose remount must not wipe the saved offset.
      return (
        <StrictMode>
          <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
            {filePreview(relativePath)}
          </div>
        </StrictMode>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    await using screen = await render(sourceFile("a.ts", 2000));
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000));
    scroller()!.scrollTop = 4200;
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));

    await screen.rerender(sourceFile("b.ts", 1500));
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(0));
    await screen.rerender(sourceFile("a.ts", 2000));

    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));
  });

  it("returns a file to where it was scrolled in each thread after the panel remounts", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const contents = Array.from({ length: 2000 }, (_, i) => `const line${i} = ${i};`).join("\n");
    state.file = { relativePath: "a.ts", contents, byteLength: contents.length, truncated: false };
    const otherThread = { environmentId, threadId: ThreadId.make("other-thread") };
    const panel = (thread: typeof threadRef) => (
      <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
        {filePreview("a.ts", null, null, thread)}
      </div>
    );
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");
    const scrollTo = async (top: number) => {
      await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000));
      scroller()!.scrollTop = top;
      await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(top));
    };

    for (const [thread, top] of [
      [threadRef, 4200],
      [otherThread, 1000],
    ] as const) {
      await using _screen = await render(panel(thread));
      await scrollTo(top);
    }
    for (const [thread, top] of [
      [threadRef, 4200],
      [otherThread, 1000],
    ] as const) {
      await using _screen = await render(panel(thread));
      await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(top));
    }
  });

  it.each([
    ["an editable file", "a.ts"],
    ["a read-only host file", "/outside/a.ts"],
  ])(
    "keeps each thread's offset in %s when the panel stays mounted across threads",
    async (_, path) => {
      using _settings = setup();
      const style = document.createElement("style");
      style.textContent = appCss;
      document.head.append(style);
      using _style = { [Symbol.dispose]: () => style.remove() };
      await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
      const contents = Array.from({ length: 2000 }, (_, i) => `const line${i} = ${i};`).join("\n");
      state.file = { relativePath: path, contents, byteLength: contents.length, truncated: false };
      const first = { environmentId, threadId: ThreadId.make(`mounted-first:${path}`) };
      const second = { environmentId, threadId: ThreadId.make(`mounted-second:${path}`) };
      const panel = (thread: typeof threadRef) => (
        <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
          {filePreview(path, null, null, thread)}
        </div>
      );
      const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");
      const scrollTo = async (top: number) => {
        await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000));
        scroller()!.scrollTop = top;
        await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(top));
      };

      await using screen = await render(panel(first));
      await scrollTo(4200);
      await screen.rerender(panel(second));
      await scrollTo(1000);
      await screen.rerender(panel(first));
      await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));
      await screen.rerender(panel(second));
      await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(1000));
    },
  );

  it("centers a linked line in a scrolled read-only file, and again when the viewer is rebuilt", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["text"] });
    // Wrapped lines of differing lengths, so the viewer estimates heights until it measures them.
    const contents = Array.from(
      { length: 140 },
      (_, i) =>
        `Line ${i + 1}. ${"Notes that wrap across the preview. ".repeat(2 + ((i * 7) % 9))}`,
    ).join("\n");
    // A file outside the workspace is read-only, which CodeView renders.
    const hostFile = (reveal: { line: number; requestId: number } | null) => {
      const relativePath = "/outside/notes.txt";
      state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
      return (
        <div style={{ height: 400, width: 500, display: "flex", flexDirection: "column" }}>
          {filePreview(relativePath, null, reveal)}
        </div>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");
    const row = (line: number) =>
      document.querySelector("diffs-container")?.shadowRoot?.querySelector(`[data-line="${line}"]`);
    const middle = (element: Element | null | undefined) => {
      const rect = element?.getBoundingClientRect();
      return rect ? (rect.top + rect.bottom) / 2 : Number.NaN;
    };
    const lineIsCentered = () =>
      expect(Math.abs(middle(row(82)) - middle(scroller()))).toBeLessThan(2);

    {
      await using screen = await render(hostFile(null));
      await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(3000));
      scroller()!.scrollTop = 2500;
      // The viewer has moved its window of mounted rows to the new offset.
      await vi.waitFor(() => expect(row(1)).toBeNull());

      await screen.rerender(hostFile({ line: 82, requestId: 1 }));
      await vi.waitFor(lineIsCentered);
    }

    // A host-owned pool starts unready. Gate its real initialization once, then release it: the
    // viewer remounts only after the pool is usable and reveals the same line again.
    const pool = createDiffWorkerPool(2);
    const initialization = Promise.withResolvers<void>();
    const initialize = pool.pool.initialize.bind(pool.pool);
    using _initialize = vi.spyOn(pool.pool, "initialize").mockImplementation(async () => {
      await initialization.promise;
      await initialize();
    });
    workerPoolOverride = pool.pool;
    using _pool = {
      [Symbol.dispose]: () => {
        workerPoolOverride = null;
        pool.unsubscribeTheme();
        pool.pool.terminate();
      },
    };
    {
      await using _screen = await render(hostFile({ line: 82, requestId: 1 }));
      await vi.waitFor(() => expect(scroller()).toBeNull());
      initialization.resolve();
      await vi.waitFor(lineIsCentered);
    }
  });

  it("reveals a large file's requested line once the line arrives past the preview", async () => {
    using _settings = setup();
    using _style = withAppCss();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["text"] });
    const lines = (count: number) =>
      Array.from({ length: count }, (_, i) => `large ${i + 1}`).join("\n");
    const download = Promise.withResolvers<Response>();
    const requested = Promise.withResolvers<void>();
    state.file = {
      relativePath: "large.log",
      contents: lines(100),
      byteLength: 2_000_000,
      truncated: true,
    };
    state.assetUrl = {
      _tag: "Success",
      url: "/assets/large.log",
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    const realFetch = globalThis.fetch;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (new URL(String(input), location.href).pathname !== "/assets/large.log") {
        return realFetch(input, init);
      }
      requested.resolve();
      return download.promise;
    });
    const root = () => document.querySelector("diffs-container")?.shadowRoot;
    const expectRevealed = (line: number) => {
      const target = root()?.querySelector(`[data-line="${line}"]`);
      expect(target?.hasAttribute("data-file-link-reveal")).toBe(true);
      const box = target!.getBoundingClientRect();
      const viewport = document
        .querySelector<HTMLElement>(".file-preview-virtualizer")!
        .getBoundingClientRect();
      expect(box.top).toBeGreaterThanOrEqual(viewport.top);
      expect(box.bottom).toBeLessThanOrEqual(viewport.bottom);
    };

    await using screen = await render(
      sized(filePreview("large.log", null, { line: 100, requestId: 1 })),
    );
    await requested.promise;
    await vi.waitFor(() => expectRevealed(100));

    await screen.rerender(sized(filePreview("large.log", null, { line: 450, requestId: 2 })));
    await vi.waitFor(() => expect(root()?.querySelector("[data-file-link-reveal]")).toBeNull());

    download.resolve(new Response(`${lines(500)}\n`));
    await vi.waitFor(() => expectRevealed(450));
  });

  it.each([
    {
      label: "keeps a downward drag whose anchor stays mounted across a window shift",
      startLine: 65,
      initialScrollLine: 65,
      direction: "down" as const,
      targetFirstMounted: 101,
      expectedIncludedLine: 121,
    },
    {
      label: "keeps a downward drag whose anchor unmounts on a window shift",
      startLine: 5,
      initialScrollLine: null,
      direction: "down" as const,
      targetFirstMounted: 101,
      expectedIncludedLine: 121,
    },
    {
      label: "keeps an upward drag whose anchor unmounts on a window shift",
      startLine: 385,
      initialScrollLine: 385,
      direction: "up" as const,
      targetFirstMounted: 201,
      expectedIncludedLine: 290,
    },
  ])(
    "$label",
    async ({
      label,
      startLine,
      initialScrollLine,
      direction,
      targetFirstMounted,
      expectedIncludedLine,
    }) => {
      using _settings = setup();
      localStorage.setItem("t3code.renderMarkdown", "false");
      const style = document.createElement("style");
      style.textContent = appCss;
      document.head.append(style);
      using _style = { [Symbol.dispose]: () => style.remove() };
      await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["markdown"] });

      const lines = Array.from({ length: 400 }, (_, index) => `line ${index + 1} markdown content`);
      const contents = `${lines.join("\n")}\n`;
      state.file = {
        relativePath: "notes.md",
        contents,
        byteLength: contents.length,
        truncated: false,
      };

      await using screen = await render(
        <div style={{ width: 560, height: 400, display: "flex", flexDirection: "column" }}>
          {/* Each case gets its own thread so it does not resume the previous case's scroll. */}
          {filePreview("notes.md", null, null, { environmentId, threadId: ThreadId.make(label) })}
        </div>,
      );

      const shadowRoot = () => screen.container.querySelector("diffs-container")?.shadowRoot;
      const rows = () => shadowRoot()?.querySelectorAll<HTMLElement>("[data-line]") ?? [];
      await vi.waitFor(() =>
        expect(
          shadowRoot()?.querySelector('[data-content][contenteditable="true"]'),
        ).not.toBeNull(),
      );

      const scroller = screen.container.querySelector<HTMLElement>(".file-preview-virtualizer")!;
      if (initialScrollLine !== null) {
        if (direction === "up") {
          await vi.waitFor(() => expect(scroller.scrollHeight).toBeGreaterThan(5000));
          scroller.scrollTop = scroller.scrollHeight;
          await vi.waitFor(() =>
            expect(
              [...rows()].some((row) => row.getAttribute("data-line") === String(startLine)),
            ).toBe(true),
          );
        }
        const target = [...rows()].find(
          (row) => row.getAttribute("data-line") === String(initialScrollLine),
        );
        expect(target).toBeDefined();
        target!.scrollIntoView({ block: direction === "up" ? "end" : "start" });
        await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0));
      }

      const startRow = [...rows()].find(
        (row) => row.getAttribute("data-line") === String(startLine),
      );
      expect(startRow).toBeDefined();
      const startRect = startRow!.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      const nearEdgeY = direction === "down" ? scrollerRect.bottom - 5 : scrollerRect.top + 5;
      const outsideEdgeY = direction === "down" ? scrollerRect.bottom + 60 : scrollerRect.top - 60;
      const frame = window.frameElement?.getBoundingClientRect();
      const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) =>
        cdp().send("Input.dispatchMouseEvent", {
          type,
          x: x + (frame?.left ?? 0),
          y: y + (frame?.top ?? 0),
          button: "left",
          buttons: type === "mouseReleased" ? 0 : 1,
          clickCount: 1,
        });

      const startX = direction === "up" ? startRect.left + 140 : startRect.left + 2;
      // The editor records the drag anchor on the press's selectionchange; drag only after it.
      const anchored = new Promise((resolve) =>
        document.addEventListener("selectionchange", resolve, { once: true }),
      );
      await mouse("mousePressed", startX, startRect.top + 5);
      await anchored;
      await mouse("mouseMoved", startRect.left + 80, nearEdgeY);
      await mouse("mouseMoved", startRect.left + 80, outsideEdgeY);
      await vi.waitFor(() => {
        const firstMounted = Number(rows()[0]?.getAttribute("data-line"));
        if (direction === "down") {
          expect(firstMounted).toBeGreaterThanOrEqual(targetFirstMounted);
        } else {
          expect(firstMounted).toBeLessThanOrEqual(targetFirstMounted);
        }
      });
      await mouse("mouseReleased", startRect.left + 80, outsideEdgeY);

      const overlayRanges = shadowRoot()!.querySelectorAll("[data-selection-range]");
      expect(overlayRanges.length).toBeGreaterThan(0);

      const clipboardData = new DataTransfer();
      const contentEl = shadowRoot()!.querySelector("[data-content]")!;
      const handled = !contentEl.dispatchEvent(
        new ClipboardEvent("copy", {
          clipboardData,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
      expect(handled).toBe(true);
      const copied = clipboardData.getData("text/plain");
      expect(copied).toContain(`line ${startLine} `);
      expect(copied).toContain(`line ${expectedIncludedLine} markdown content`);
    },
  );

  it("scrolls a find match below many wrapped lines into view", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const wrapped = "wrap ".repeat(60);
    const lines = Array.from({ length: 800 }, (_, i) => `const line${i} = "${wrapped}";`);
    lines.push(
      "const needle = 1;",
      ...Array.from({ length: 40 }, (_, i) => `const tail${i} = ${i};`),
    );
    const contents = lines.join("\n");
    state.file = {
      relativePath: "wrapped.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    await using _screen = await render(
      <div style={{ width: 500, height: 400, display: "flex", flexDirection: "column" }}>
        {filePreview("wrapped.ts")}
      </div>,
    );
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(20_000));
    const shadowRows = () =>
      [...document.querySelectorAll("*")].flatMap((host) =>
        host.shadowRoot ? [...host.shadowRoot.querySelectorAll<HTMLElement>("[data-line]")] : [],
      );
    await userEvent.click(shadowRows().find((row) => row.getAttribute("data-line") === "1")!);
    await vi.waitFor(() => expect(deepActiveElement()?.matches("[data-content]")).toBe(true));
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
    );
    await vi.waitFor(() => expect(deepActiveElement()).toBeInstanceOf(HTMLInputElement));
    await userEvent.keyboard("needle{Enter}");

    const visibleLines = () => {
      const viewport = scroller()!.getBoundingClientRect();
      return shadowRows()
        .filter((row) => {
          const box = row.getBoundingClientRect();
          return box.height > 0 && box.top >= viewport.top && box.bottom <= viewport.bottom;
        })
        .map((row) => Number(row.getAttribute("data-line")));
    };
    await vi.waitFor(() => expect(visibleLines()).toContain(801));
  });
});

describe("workspace document previews", () => {
  it("keeps an unchanged document loaded when another workspace change lands", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");
    const loaded = preview.element();

    await screen.rerender(documentPreview("mutation-2", "revision-1"));

    expect(state.mintUrl, "an unchanged document re-minted its URL").toHaveBeenCalledOnce();
    expect(screen.container.contains(loaded), "an unchanged document was remounted").toBe(true);
  });

  it("keeps an unchanged document mounted while its revision check reloads", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");
    const loaded = preview.element();

    state.assetUrl = { _tag: "Loading" };
    await screen.rerender(filePreview("report.docx", "mutation-1"));
    await screen.rerender(documentPreview("mutation-1", "revision-1"));

    expect(
      state.mintUrl,
      "a reloading revision check re-minted the document URL",
    ).toHaveBeenCalledOnce();
    expect(
      screen.container.contains(loaded),
      "a reloading revision check remounted the document",
    ).toBe(true);
  });

  it("reloads the document when its URL can no longer be minted", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");

    state.assetUrl = { _tag: "Failure", reason: "missing-file-access" };
    await screen.rerender(filePreview("report.docx", "mutation-2"));

    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=2");
  });

  it("loads the new bytes when the document itself changes", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");

    await screen.rerender(documentPreview("mutation-2", "revision-2"));

    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=2");
  });
});

describe("workspace browser preview refresh", () => {
  it.each([
    {
      label: "reloads a rendered HTML preview on refresh when fileRevision advances",
      relativePath: "page.html",
      workspaceMutationId: null as string | null,
      withFileRevision: true,
    },
    {
      label: "reloads a rendered HTML preview on refresh without a server fileRevision",
      relativePath: "page.html",
      workspaceMutationId: "mutation-1" as string | null,
      withFileRevision: false,
    },
    {
      label: "reloads a PDF preview on refresh when fileRevision advances",
      relativePath: "report.pdf",
      workspaceMutationId: null as string | null,
      withFileRevision: true,
    },
  ])("$label", async ({ relativePath, workspaceMutationId, withFileRevision }) => {
    using _settings = setup();
    using _native = vi.spyOn(navigator, "pdfViewerEnabled", "get").mockReturnValue(true);
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    const isPdf = relativePath.endsWith(".pdf");
    if (isPdf) useLoopbackPresentation();
    const mediaType = isPdf ? "application/pdf" : "text/html";
    const v1Url = `data:${mediaType},v1`;
    const v2Url = `data:${mediaType},v2`;
    if (!isPdf) {
      state.file = {
        relativePath,
        contents: "<h1>v1</h1>",
        byteLength: 11,
        truncated: false,
      };
    }
    const seenRevisions: Array<string | null | undefined> = [];
    state.assetUrlForRevision = (revision) => {
      seenRevisions.push(revision);
      const refreshed = revision !== workspaceMutationId;
      return {
        _tag: "Success",
        url: refreshed ? v2Url : v1Url,
        expiresAt: Number.MAX_SAFE_INTEGER,
        ...(withFileRevision ? { fileRevision: refreshed ? "rev-2" : "rev-1" } : {}),
      };
    };

    await using screen = await render(filePreview(relativePath, workspaceMutationId));
    const shownIframeSrc = () =>
      screen.container.querySelector('iframe:not([aria-hidden="true"])')?.getAttribute("src");
    await vi.waitFor(() => expect(shownIframeSrc()?.startsWith(v1Url)).toBe(true));

    // Mount-time revalidation is separate from the refresh action under test.
    state.fileRefresh.mockClear();
    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));

    await vi.waitFor(() => expect(shownIframeSrc()?.startsWith(v2Url)).toBe(true));
    expect(seenRevisions.at(-1)).not.toBe(workspaceMutationId);
    if (isPdf) expect(state.fileRefresh).not.toHaveBeenCalled();
    else expect(state.fileRefresh).toHaveBeenCalledOnce();
  });
});

describe("workspace large file preview refresh", () => {
  it.each([
    {
      label: "reloads a large file preview on refresh when fileRevision advances",
      workspaceMutationId: null as string | null,
      withFileRevision: true,
      assetPath: "/assets/large-refresh-rev.md",
    },
    {
      label: "reloads a large file preview on refresh without a server fileRevision",
      workspaceMutationId: "mutation-1" as string | null,
      withFileRevision: false,
      assetPath: "/assets/large-refresh-legacy.md",
    },
  ])("$label", async ({ workspaceMutationId, withFileRevision, assetPath }) => {
    using _settings = setup();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    state.file = {
      relativePath: "large.md",
      contents: "Initial preview.\n",
      byteLength: 1_200_000,
      truncated: true,
    };
    let waitingForRefresh = false;
    state.assetUrlForRevision = (revision) => {
      const refreshed = (revision ?? null) !== workspaceMutationId;
      if (refreshed && waitingForRefresh) {
        return {
          _tag: "Success",
          url: `${assetPath}?v=1`,
          expiresAt: Number.MAX_SAFE_INTEGER,
          waiting: true,
          ...(withFileRevision ? { fileRevision: "rev-1" } : {}),
        };
      }
      return {
        _tag: "Success",
        url: refreshed ? `${assetPath}?v=2` : `${assetPath}?v=1`,
        expiresAt: Number.MAX_SAFE_INTEGER,
        ...(withFileRevision ? { fileRevision: refreshed ? "rev-2" : "rev-1" } : {}),
      };
    };
    const realFetch = globalThis.fetch;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = new URL(String(input), location.href);
      if (url.pathname !== assetPath) return realFetch(input, init);
      const version = url.searchParams.get("v");
      if (version === "1") return Promise.resolve(new Response("Initial large body.\n"));
      if (version === "2") return Promise.resolve(new Response("Updated large body.\n"));
      return Promise.resolve(new Response("", { status: 404 }));
    });

    await using screen = await render(filePreview("large.md", workspaceMutationId));
    await expect.element(screen.getByText("Initial large body.")).toBeVisible();

    waitingForRefresh = true;
    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));
    waitingForRefresh = false;
    await screen.rerender(filePreview("large.md", workspaceMutationId));

    await expect.element(screen.getByText("Updated large body.")).toBeVisible();
  });
});

describe("save file", () => {
  it("offers one Save file, whether the toolbar or the preview provides it", async () => {
    using _settings = setup();
    state.file = { relativePath: "notes.txt", contents: "notes", byteLength: 5, truncated: false };
    await using screen = await render(filePreview("notes.txt"));
    await expect.element(screen.getByRole("button", { name: "Save file" })).toBeVisible();

    await screen.rerender(documentPreview("mutation-1", "revision-1"));
    await expect.element(screen.getByTestId("office-preview")).toBeVisible();
    expect(screen.getByRole("button", { name: "Save file" }).elements()).toHaveLength(1);
  });
});

describe("binary file previews", () => {
  it("switches a CSV that is not UTF-8 to source with its one table toggle", async () => {
    using _settings = setup();
    using _style = withAppCss();
    // "张三" in GBK, which the server cannot read as text.
    const csv = new Blob(["Name,Role\n", new Uint8Array([0xd5, 0xc5, 0xc8, 0xfd]), ",Engineer\n"]);
    const url = URL.createObjectURL(csv);
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(url) };
    state.mintUrl.mockResolvedValue(url);
    state.readError = new ProjectReadFileError({
      cwd: "/workspace",
      relativePath: "people.csv",
      failure: "binary_file",
    });
    state.assetUrl = {
      _tag: "Success",
      url,
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    await using screen = await render(sized(filePreview("people.csv")));
    const cell = screen.getByRole("cell", { name: "Engineer", exact: true });
    await expect.element(cell).toBeVisible();

    const showSource = screen.getByRole("button", { name: "Show source", exact: true });
    expect(showSource.elements()).toHaveLength(1);
    await userEvent.click(showSource.first());
    await expect.element(cell).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Show table" })).toBeVisible();
    // The bytes are not UTF-8, so the source shows replacement characters before the comma.
    await expect.element(screen.getByText(/,Engineer$/)).toBeVisible();
  });

  it("switches an HTML page that is not UTF-8 to source with its one source toggle", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const previous = localStorage.getItem("t3code.renderBrowserFile");
    using _rendered = {
      [Symbol.dispose]: () =>
        previous === null
          ? localStorage.removeItem("t3code.renderBrowserFile")
          : localStorage.setItem("t3code.renderBrowserFile", previous),
    };
    localStorage.removeItem("t3code.renderBrowserFile");
    // "张三" in GBK, which the server cannot read as text.
    const html = new Blob(
      [
        '<!doctype html><meta charset="gbk"><h1>Quarterly report</h1><p>',
        new Uint8Array([0xd5, 0xc5, 0xc8, 0xfd]),
        "</p>",
      ],
      { type: "text/html" },
    );
    const url = URL.createObjectURL(html);
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(url) };
    state.mintUrl.mockResolvedValue(url);
    state.readError = new ProjectReadFileError({
      cwd: "/workspace",
      relativePath: "report.html",
      failure: "binary_file",
    });
    state.assetUrl = { _tag: "Success", url, expiresAt: Number.MAX_SAFE_INTEGER };
    await using screen = await render(sized(filePreview("report.html")));
    await vi.waitFor(() =>
      expect(screen.container.querySelector('iframe[title="report.html"]')).not.toBeNull(),
    );
    const showSource = screen.getByRole("button", { name: "Show HTML source", exact: true });
    await expect.element(showSource).toBeVisible();
    await userEvent.click(showSource);

    await vi.waitFor(() =>
      expect(
        screen.container.querySelector("diffs-container")?.shadowRoot?.querySelector("pre")
          ?.textContent ?? "",
      ).toContain("<h1>Quarterly report</h1><p>张三</p>"),
    );
    expect(screen.container.querySelector('iframe[title="report.html"]')).toBeNull();
    expect(showSource.elements()).toHaveLength(0);
    const showRendered = screen.getByRole("button", { name: "Show rendered page", exact: true });
    expect(showRendered.elements()).toHaveLength(1);

    await userEvent.click(showRendered);
    await vi.waitFor(() =>
      expect(screen.container.querySelector('iframe[title="report.html"]')).not.toBeNull(),
    );
    await expect.element(showSource).toBeVisible();
  });
});

describe("workspace image previews", () => {
  it("omits the word-wrap toggle on SVG image previews", async () => {
    using _settings = setup();
    const contents = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>';
    state.file = {
      relativePath: "icon.svg",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    state.assetUrl = {
      _tag: "Success",
      url: `data:image/svg+xml,${encodeURIComponent(contents)}`,
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    await using screen = await render(filePreview("icon.svg"));
    await expect.element(screen.getByRole("img", { name: "icon.svg" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /word wrap/i }))
      .not.toBeInTheDocument();
  });
});

describe("workspace image preview refresh", () => {
  it("reloads an open image when workspace files refresh", async () => {
    using _settings = setup();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    state.file = null;
    const seenRevisions: Array<string | null | undefined> = [];
    state.assetUrlForRevision = (revision) => {
      seenRevisions.push(revision);
      return {
        _tag: "Success",
        url: "/assets/diagram.png",
        expiresAt: Number.MAX_SAFE_INTEGER,
      };
    };
    await using screen = await render(filePreview("diagram.png"));
    await vi.waitFor(() => expect(seenRevisions).not.toHaveLength(0));
    const loaded = seenRevisions.at(-1);

    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));

    await vi.waitFor(() => {
      expect(seenRevisions.at(-1)).toEqual(expect.any(String));
      expect(seenRevisions.at(-1)).not.toBe(loaded);
    });
  });
});

describe("rendered Markdown select all", () => {
  it("selects only the rendered file, including after a task toggle", async () => {
    using _settings = setup();
    await using screen = await render(
      <>
        <p>Transcript text from the chat thread.</p>
        {markdownPreview(false, "- [ ] Task item\n\nRendered file body.\n")}
      </>,
    );
    const expectFileOnlySelection = async () => {
      await userEvent.keyboard(
        isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
      );
      const selection = window.getSelection()?.toString() ?? "";
      expect(selection).toContain("Rendered file body.");
      expect(selection).not.toContain("Transcript text from the chat thread.");
    };

    await userEvent.click(screen.getByText("Rendered file body."));
    await expectFileOnlySelection();
    // A toggled checkbox keeps focus on an input inside the preview.
    await userEvent.click(screen.getByRole("checkbox"));
    await expectFileOnlySelection();
  });
});

function diagramSetup() {
  beginPanelTest();
  const keys = [
    "t3code.fileExplorerOpen",
    "t3code.renderMermaid",
    "t3code.renderDiagrams",
    "t3code.renderMarkdown",
  ];
  const previous = keys.map((key) => localStorage.getItem(key));
  localStorage.setItem(keys[0]!, "false");
  localStorage.setItem(keys[1]!, "true");
  localStorage.setItem(keys[2]!, "true");
  localStorage.setItem(keys[3]!, "true");
  return {
    [Symbol.dispose]() {
      for (const [index, key] of keys.entries()) {
        const value = previous[index];
        if (value == null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
    },
  };
}

function diagramPanel(relativePath: string, contents: string, draftRef = threadRef) {
  state.file = {
    relativePath,
    contents,
    byteLength: contents.length,
    truncated: false,
  };
  syncFileQuery(relativePath);
  return (
    <FilePreviewPanel
      environmentId={environmentId}
      cwd="/workspace"
      projectName="Project"
      relativePath={relativePath}
      threadRef={draftRef}
      composerDraftTarget={draftRef}
      keybindings={[]}
      availableEditors={[]}
      openInShortcutEnabled={false}
      revealLine={null}
      revealRequestId={0}
      onOpenFile={vi.fn()}
      onNavigateFolder={vi.fn()}
      folderTrail={undefined}
      onPendingChange={vi.fn()}
      selectedFilePending={false}
      workspaceMutationId={null}
    />
  );
}

async function clickElement(element: Element): Promise<void> {
  await act(() => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

describe("mermaid file preview", () => {
  it("renders .mmd files as diagrams with a source toggle", async () => {
    using _settings = diagramSetup();
    await using screen = await render(
      diagramPanel("diagram.mmd", "graph TD\n  A[Login] --> B[Home]\n"),
    );
    await vi.waitFor(() =>
      expect(screen.container.querySelector("g.pele-node[data-id='A']")).not.toBeNull(),
    );
    expect(
      screen.container.querySelector('button[aria-label="Show Mermaid source"]'),
    ).not.toBeNull();
  });

  it("renders mermaid blocks embedded in a JS file as diagrams", async () => {
    using _settings = diagramSetup();
    const contents = [
      "/**",
      " * ```mermaid",
      " * graph TD",
      " *   A[Login] --> B[Home]",
      " * ```",
      " */",
      "export const flow = 1;",
    ].join("\n");
    await using screen = await render(diagramPanel("src/flow.ts", contents));
    await vi.waitFor(() =>
      expect(screen.container.querySelector("g.pele-node[data-id='A']")).not.toBeNull(),
    );
    expect(screen.container.textContent).toContain("Diagram 1 of 1");
    expect(screen.container.textContent).toContain("L3 to L4");
    expect(screen.container.querySelector('button[aria-label="Show source"]')).not.toBeNull();
  });

  it("sends a comment on a marked diagram section to the chat composer", async () => {
    using _settings = diagramSetup();
    const draftRef = {
      environmentId: EnvironmentId.make("mermaid-comment-test"),
      threadId: ThreadId.make("thread-mermaid-comment"),
    };
    await using screen = await render(
      diagramPanel("diagram.mmd", "graph TD\n  A[Login] --> B[Home]\n", draftRef),
    );

    let node: Element | null = null;
    await vi.waitFor(() => {
      node = screen.container.querySelector("g.pele-node[data-id='A']");
      expect(node).not.toBeNull();
    });
    await clickElement(node!);

    await vi.waitFor(() =>
      expect(
        screen.container.querySelector("g.pele-node[data-id='A'].t3-mermaid-marked"),
      ).not.toBeNull(),
    );
    const commentBox = page.getByRole("textbox", { name: /Comment on lines/ });
    await userEvent.type(commentBox, "Should this handle SSO?");
    await userEvent.click(page.getByRole("button", { name: "Send to chat" }));

    const comments =
      useComposerDraftStore.getState().getComposerDraft(draftRef)?.reviewComments ?? [];
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({
      sectionId: "file:diagram.mmd",
      sectionTitle: 'Diagram node "Login"',
      filePath: "diagram.mmd",
      startIndex: 1,
      endIndex: 1,
      rangeLabel: "L2",
      text: "Should this handle SSO?",
      diff: "  A[Login] --> B[Home]",
      fenceLanguage: "mermaid",
    });
    useComposerDraftStore.getState().setReviewComments(draftRef, []);
  });
  it("sends a comment on a diagram section in a Markdown file to the chat composer", async () => {
    using _settings = diagramSetup();
    const draftRef = {
      environmentId: EnvironmentId.make("mermaid-md-comment-test"),
      threadId: ThreadId.make("thread-mermaid-md-comment"),
    };
    const contents = [
      "# Plan",
      "",
      "```mermaid",
      "graph TD",
      "  A[Login] --> B[Home]",
      "```",
      "",
      "Some text.",
    ].join("\n");
    await using screen = await render(diagramPanel("docs/plan.md", contents, draftRef));

    let node: Element | null = null;
    await vi.waitFor(() => {
      node = screen.container.querySelector("g.pele-node[data-id='A']");
      expect(node).not.toBeNull();
    });
    await clickElement(node!);

    await vi.waitFor(() =>
      expect(
        screen.container.querySelector("g.pele-node[data-id='A'].t3-mermaid-marked"),
      ).not.toBeNull(),
    );
    const commentBox = page.getByRole("textbox", { name: /Comment on lines/ });
    await userEvent.type(commentBox, "Rename this node?");
    await userEvent.click(page.getByRole("button", { name: "Send to chat" }));

    const comments =
      useComposerDraftStore.getState().getComposerDraft(draftRef)?.reviewComments ?? [];
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({
      sectionId: "file:docs/plan.md",
      sectionTitle: 'Diagram node "Login"',
      filePath: "docs/plan.md",
      startIndex: 4,
      endIndex: 4,
      rangeLabel: "L5",
      text: "Rename this node?",
      diff: "  A[Login] --> B[Home]",
      fenceLanguage: "mermaid",
    });
    useComposerDraftStore.getState().setReviewComments(draftRef, []);
  });
  it("sends a text selection in a rendered Markdown file to the chat composer", async () => {
    using _settings = diagramSetup();
    const draftRef = {
      environmentId: EnvironmentId.make("md-selection-test"),
      threadId: ThreadId.make("thread-md-selection"),
    };
    const contents = ["# Plan", "", "Some text here.", "", "More words."].join("\n");
    await using screen = await render(diagramPanel("docs/notes.md", contents, draftRef));

    // Select the rendered paragraph text and let the selection observer settle.
    const paragraph = await vi.waitFor(() => {
      const element = screen.container.querySelector("p");
      expect(element?.textContent).toContain("Some text here.");
      return element!;
    });
    await act(() => {
      const range = document.createRange();
      range.selectNodeContents(paragraph!);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });

    const commentButton = await vi.waitFor(() => {
      const button = [...screen.container.querySelectorAll("button")].find((candidate) =>
        candidate.textContent?.includes("Comment"),
      );
      expect(button).toBeTruthy();
      return button!;
    });
    await userEvent.click(commentButton);

    const commentBox = page.getByRole("textbox", { name: /Comment on lines/ });
    await userEvent.type(commentBox, "Expand this section");
    await userEvent.click(page.getByRole("button", { name: "Send to chat" }));

    const comments =
      useComposerDraftStore.getState().getComposerDraft(draftRef)?.reviewComments ?? [];
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({
      sectionId: "file:docs/notes.md",
      sectionTitle: "File comment",
      filePath: "docs/notes.md",
      startIndex: 2,
      endIndex: 2,
      rangeLabel: "L3",
      text: "Expand this section",
      diff: "Some text here.",
    });
    useComposerDraftStore.getState().setReviewComments(draftRef, []);
  });

  it("copies the whole chunked file with its own line endings", async () => {
    using _settings = setup();
    const contents = `first\r\r# ${"x\r\r# ".repeat(2_000)}end`;
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, contents, "cr.md")}
      </div>,
    );
    const firstChunk = await vi.waitFor(() => {
      const first = document.querySelector("h1");
      expect(first).not.toBeNull();
      return first!;
    });
    await userEvent.click(firstChunk);
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
    );
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      copied = event.clipboardData?.getData("text/plain");
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied).toBe(contents);
  });

  it("selects and copies the whole file in a large rendered Markdown preview", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const block = `## Section\n\n${"Paragraph body text. ".repeat(4)}\n\n`;
    const contents = `Loaded opening body.\n\n${block.repeat(400)}Trailing sentinel.`;
    state.assetUrl = {
      _tag: "Success",
      url: "/assets/large.md",
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    const realFetch = globalThis.fetch;
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        new URL(String(input), location.href).pathname === "/assets/large.md"
          ? Promise.resolve(new Response(contents))
          : realFetch(input, init),
      );
    await using screen = await render(
      <>
        <p>Transcript text from the chat thread.</p>
        {sized(markdownPreview(true, `Initial preview.\n\n${block.repeat(40)}`, "large.md"))}
      </>,
    );
    await expect.element(screen.getByText("Loaded opening body.")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Trailing sentinel.");

    await userEvent.click(screen.getByText("Loaded opening body."));
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
    );
    const selection = window.getSelection()?.toString() ?? "";
    expect(selection).toContain("Loaded opening body.");
    expect(selection).not.toContain("Transcript text from the chat thread.");

    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      copied = event.clipboardData?.getData("text/plain");
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied).toBe(contents);
  });
});

describe("table preview select all", () => {
  it("selects only the table, headers included, in a CSV preview", async () => {
    using _settings = setup();
    using _style = withAppCss();
    state.file = {
      relativePath: "cities.csv",
      contents: "name,city\nAda,London\nBob,Paris\n",
      byteLength: 31,
      truncated: false,
    };
    await using screen = await render(
      <>
        <p>Transcript text from the chat thread.</p>
        {sized(filePreview("cities.csv"))}
      </>,
    );
    await userEvent.click(screen.getByText("London"));
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
    );
    const selection = window.getSelection()?.toString() ?? "";
    expect(selection).toContain("city");
    expect(selection).toContain("London");
    expect(selection).not.toContain("Transcript text from the chat thread.");
  });

  it("selects only the table, headers included, in archive and SQLite previews", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const selectAll = isMacPlatform(navigator.platform)
      ? "{Meta>}a{/Meta}"
      : "{Control>}a{/Control}";
    const archiveSrc = URL.createObjectURL(
      new Blob([
        await new JSZip().file("readme.txt", "hello").generateAsync({ type: "arraybuffer" }),
      ]),
    );
    const [{ default: initSqlJs }, { default: wasmUrl }] = await Promise.all([
      import("sql.js"),
      import("sql.js/dist/sql-wasm.wasm?url"),
    ]);
    const SQL = await initSqlJs({ locateFile: () => wasmUrl });
    const database = new SQL.Database();
    database.run(
      "CREATE TABLE products (name TEXT, price INTEGER); INSERT INTO products VALUES ('Widget Alpha', 29)",
    );
    const sqliteSrc = URL.createObjectURL(new Blob([new Uint8Array(database.export())]));
    database.close();
    try {
      {
        await using screen = await render(
          <>
            <p>Transcript text from the chat thread.</p>
            {sized(<BinaryViewer src={archiveSrc} name="bundle.zip" kind="archive" />)}
          </>,
        );
        await expect.element(screen.getByText("readme.txt")).toBeVisible();
        await userEvent.click(screen.getByText("1 KB"));
        await userEvent.keyboard(selectAll);
        const selection = window.getSelection()?.toString() ?? "";
        expect(selection).toContain("Name");
        expect(selection).toContain("readme.txt");
        expect(selection).not.toContain("Archive contents");
        expect(selection).not.toContain("Transcript text from the chat thread.");
      }

      {
        await using screen = await render(
          <>
            <p>Transcript text from the chat thread.</p>
            {sized(<BinaryViewer src={sqliteSrc} name="catalog.sqlite" kind="sqlite" />)}
          </>,
        );
        await expect.element(screen.getByText("Widget Alpha")).toBeVisible();
        await userEvent.click(screen.getByText("Widget Alpha"));
        await userEvent.keyboard(selectAll);
        const selection = window.getSelection()?.toString() ?? "";
        expect(selection).toContain("price");
        expect(selection).toContain("Widget Alpha");
        expect(selection).not.toContain("Read-only.");
        expect(selection).not.toContain("Transcript text from the chat thread.");

        window.getSelection()?.removeAllRanges();
        const scroller = screen
          .getByRole("table", { name: "catalog.sqlite: products" })
          .element().parentElement;
        await act(() =>
          screen.container.querySelector<HTMLButtonElement>('[aria-label="Next rows"]')!.focus(),
        );
        await userEvent.tab();
        expect(document.activeElement).toBe(scroller);
        await userEvent.keyboard(selectAll);
        const tabSelection = window.getSelection()?.toString() ?? "";
        expect(tabSelection).toContain("price");
        expect(tabSelection).toContain("Widget Alpha");
        expect(tabSelection).not.toContain("Read-only.");
        expect(tabSelection).not.toContain("Transcript text from the chat thread.");
      }
    } finally {
      URL.revokeObjectURL(archiveSrc);
      URL.revokeObjectURL(sqliteSrc);
    }
  });
});

function stubWordDocumentWorker(pages: readonly WordPageSize[], spans: readonly WordSpan[]) {
  const RealWorker = globalThis.Worker;
  class StubWordWorker extends EventTarget {
    private terminated = false;
    onerror: Worker["onerror"] = null;
    onmessage: Worker["onmessage"] = null;
    onmessageerror: Worker["onmessageerror"] = null;

    postMessage(message: { id?: number; method?: string; cancel?: number }) {
      if (this.terminated || typeof message.id !== "number") return;
      const value =
        message.method === "open"
          ? { pages, loading: false }
          : message.method === "text"
            ? spans
            : undefined;
      queueMicrotask(() => {
        if (this.terminated) return;
        this.dispatchEvent(
          new MessageEvent("message", {
            data: { id: message.id, ok: true, value, transferred: [] },
          }),
        );
      });
    }

    terminate() {
      this.terminated = true;
    }
  }

  return stubGlobal(
    "Worker",
    function WorkerStub(scriptURL: string | URL, options?: WorkerOptions) {
      if (String(scriptURL).includes("document.worker")) return new StubWordWorker();
      return new RealWorker(scriptURL, options);
    },
  );
}

describe("Word document preview select all", () => {
  it("selects only the document text, excluding surrounding UI and subheader", async () => {
    using _settings = setup();
    using _style = withAppCss();
    // Stub only the ~30 MB Word WASM worker so the test stays fast while exercising the real
    // OpenXmlOfficeViewer, WordDocument, OfficePages, and WordTextLayer DOM.
    using _worker = stubWordDocumentWorker(
      [{ width: 612, height: 792, background: "#fff" }],
      [
        {
          text: "Quarterly Engineering Brief",
          left: 0.1,
          top: 0.1,
          size: 0.03,
          transform: "scaleX(1)",
          dir: "ltr",
          link: undefined,
          title: undefined,
          after: "br",
        },
        {
          text: "Throughput improved after worker migration.",
          left: 0.1,
          top: 0.15,
          size: 0.02,
          transform: "scaleX(1)",
          dir: "ltr",
          link: undefined,
          title: undefined,
          after: undefined,
        },
      ],
    );
    const ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
    const bytes = await new JSZip()
      .file(
        "[Content_Types].xml",
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      )
      .file(
        "_rels/.rels",
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
      )
      .file("word/document.xml", `<w:document ${ns}><w:body/></w:document>`)
      .generateAsync({ type: "arraybuffer" });
    const realFetch = globalThis.fetch;
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        new URL(String(input), location.href).pathname === "/assets/report.docx"
          ? Promise.resolve(new Response(bytes))
          : realFetch(input, init),
      );
    await using screen = await render(
      <>
        <p>Transcript text from the chat thread.</p>
        {sized(
          <OpenXmlOfficeViewer
            src="/assets/report.docx"
            name="report.docx"
            kind="docx"
            allowLargeFile={false}
            onLoadAnyway={() => {}}
          />,
        )}
      </>,
    );
    await expect.element(screen.getByText("1 page · Fit to width")).toBeVisible();
    await expect.element(screen.getByText("Quarterly Engineering Brief")).toBeVisible();

    await userEvent.click(screen.getByText("Quarterly Engineering Brief"));
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
    );
    const selection = window.getSelection()?.toString() ?? "";
    expect(selection).toContain("Quarterly Engineering Brief");
    expect(selection).toContain("Throughput improved after worker migration.");
    expect(selection).not.toContain("Transcript text from the chat thread.");
    expect(selection).not.toContain("Fit to width");
  });
});

describe("PowerPoint preview select all", () => {
  it("selects only the slides and speaker notes, excluding surrounding UI and subheader", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const RealWorker = globalThis.Worker;
    class StubSlideWorker extends EventTarget {
      postMessage(message: { id?: number; method?: string }) {
        if (typeof message.id !== "number") return;
        const value =
          message.method === "open"
            ? [{ width: 960, height: 540, hidden: false, notes: "Mention the hiring plan." }]
            : { kind: "cancelled" };
        queueMicrotask(() =>
          this.dispatchEvent(
            new MessageEvent("message", {
              data: { id: message.id, ok: true, value, transferred: [] },
            }),
          ),
        );
      }
      terminate() {}
    }
    using _worker = stubGlobal(
      "Worker",
      function WorkerStub(scriptURL: string | URL, options?: WorkerOptions) {
        if (String(scriptURL).includes("presentation.worker")) return new StubSlideWorker();
        return new RealWorker(scriptURL, options);
      },
    );
    const noop = () => {};
    await using screen = await render(
      <>
        <p>Transcript text from the chat thread.</p>
        {sized(<Presentation bytes={new ArrayBuffer(8)} onDetails={noop} onError={noop} />)}
      </>,
    );
    await expect.element(screen.getByText("Mention the hiring plan.")).toBeVisible();

    await userEvent.click(screen.getByText("Mention the hiring plan."));
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
    );
    const selection = window.getSelection()?.toString() ?? "";
    window.getSelection()?.removeAllRanges();
    expect(selection).toContain("Mention the hiring plan.");
    expect(selection).not.toContain("Transcript text from the chat thread.");
    expect(selection).not.toContain("Slide 1 of 1");
  });
});

describe("rendered Markdown relative images", () => {
  it.each([
    ["2026-11-23T14:05/README.md", "/workspace/2026-11-23T14:05/diagram.png"],
    ["/README.md", "/diagram.png"],
  ])("resolves relative images in %s against its folder", async (relativePath, expectedPath) => {
    using _settings = setup();
    await using _screen = await render(
      markdownPreview(false, "![diagram](diagram.png)\n", relativePath),
    );
    await vi.waitFor(() => expect(state.assetResources).not.toHaveLength(0));
    expect(state.assetResources).toContainEqual(
      expect.objectContaining({ _tag: "media-file", path: expectedPath }),
    );
  });
});

describe("rendered Markdown image refresh", () => {
  it("re-mints embedded workspace images when workspace files refresh", async () => {
    using _settings = setup();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    const seenRevisions: Array<string | null | undefined> = [];
    state.assetUrlForRevision = (revision) => {
      seenRevisions.push(revision);
      return {
        _tag: "Success",
        url: `data:image/png;base64,${typeof revision === "string" ? "djI=" : "djE="}`,
        expiresAt: Number.MAX_SAFE_INTEGER,
      };
    };
    await using screen = await render(markdownPreview(false, "![diagram](diagram.png)\n"));
    await vi.waitFor(() => expect(seenRevisions).not.toHaveLength(0));
    const loaded = seenRevisions.at(-1);

    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));

    await vi.waitFor(() => {
      expect(seenRevisions.at(-1)).toEqual(expect.any(String));
      expect(seenRevisions.at(-1)).not.toBe(loaded);
    });
  });
});

describe("large rendered Markdown image refresh", () => {
  it("re-mints embedded workspace images when workspace files refresh", async () => {
    using _settings = setup();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    const imageRevisions: Array<string | null | undefined> = [];
    state.assetUrlForRevision = (revision) => {
      if (!JSON.stringify(state.assetResources.at(-1)).includes("diagram.png")) {
        return {
          _tag: "Success",
          url: "/assets/large-image.md",
          expiresAt: Number.MAX_SAFE_INTEGER,
        };
      }
      imageRevisions.push(revision);
      return {
        _tag: "Success",
        url: `data:image/png;base64,${typeof revision === "string" ? "djI=" : "djE="}`,
        expiresAt: Number.MAX_SAFE_INTEGER,
      };
    };
    const realFetch = globalThis.fetch;
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        new URL(String(input), location.href).pathname === "/assets/large-image.md"
          ? Promise.resolve(new Response("![diagram](diagram.png)\n\nPast the first megabyte\n"))
          : realFetch(input, init),
      );
    await using screen = await render(markdownPreview(true, "![diagram](diagram.png)\n", "big.md"));
    await expect.element(screen.getByText("Past the first megabyte")).toBeVisible();
    await vi.waitFor(() => expect(imageRevisions).not.toHaveLength(0));
    const loaded = imageRevisions.at(-1);

    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));
    await expect.element(screen.getByText("Past the first megabyte")).toBeVisible();

    await vi.waitFor(() => {
      expect(imageRevisions.at(-1)).toEqual(expect.any(String));
      expect(imageRevisions.at(-1)).not.toBe(loaded);
    });
  });
});

function withAppCss() {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

function sized(children: ReactNode) {
  return (
    <div style={{ width: 500, height: 400, display: "flex", flexDirection: "column" }}>
      {children}
    </div>
  );
}

describe("rendered Markdown scroll position", () => {
  const sections = Array.from(
    { length: 200 },
    (_, index) => `## Section ${index}\n\nParagraph ${index}.\n`,
  ).join("\n");
  const scroller = () =>
    document.querySelector<HTMLElement>(".scrollbar-gutter-both") ?? expect.unreachable();
  /** The first heading in view and its offset from the top of the viewport. */
  const readingPosition = () => {
    const top = scroller().getBoundingClientRect().top;
    for (const heading of scroller().querySelectorAll("h2")) {
      const offset = Math.round(heading.getBoundingClientRect().top - top);
      if (offset > -100) return { heading: heading.textContent, offset };
    }
    return null;
  };
  const scrollDown = async () => {
    scroller().scrollTop = 3000;
    scroller().dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(readingPosition()?.heading).not.toBe("Section 0"));
    return readingPosition();
  };
  const expectReadingPosition = (saved: ReturnType<typeof readingPosition>) =>
    vi.waitFor(() => {
      const position = readingPosition();
      expect(position?.heading).toBe(saved?.heading);
      expect(Math.abs((position?.offset ?? 0) - (saved?.offset ?? 0))).toBeLessThanOrEqual(2);
    });

  it("restores each file's reading position after the preview remounts", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const preview = (relativePath: string) => sized(markdownPreview(false, sections, relativePath));

    let saved: ReturnType<typeof readingPosition>;
    {
      await using screen = await render(preview("long.md"));
      await expect.element(screen.getByText("Section 0", { exact: true })).toBeInTheDocument();
      saved = await scrollDown();
    }
    {
      await using screen = await render(preview("other.md"));
      await expect.element(screen.getByText("Section 0", { exact: true })).toBeInTheDocument();
      expect(scroller().scrollTop, "another file opens at the top").toBe(0);
    }
    await using _screen = await render(preview("long.md"));
    await expectReadingPosition(saved);
  });

  it("waits for the saved chunk when a reopened file is still streaming in", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const pieces = markdownPieces(sections, false);
    const preview = (loaded: number, loading: boolean) =>
      sized(
        <ChunkedMarkdown
          text={sections}
          pieces={pieces.slice(0, loaded)}
          loading={loading}
          cwd="/workspace"
          relativePath="streaming.md"
          threadRef={threadRef}
          workspaceMutationId={null}
        />,
      );

    let saved: ReturnType<typeof readingPosition>;
    {
      await using screen = await render(preview(pieces.length, false));
      await expect.element(screen.getByText("Section 0", { exact: true })).toBeInTheDocument();
      saved = await scrollDown();
    }
    await using screen = await render(preview(0, true));
    expect(document.querySelector(".scrollbar-gutter-both"), "no list before the chunk").toBeNull();
    await screen.rerender(preview(pieces.length, false));
    await expectReadingPosition(saved);
  });

  it("keeps each thread's position when the same file stays open across threads", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const pieces = markdownPieces(sections, false);
    const preview = (threadId: string) =>
      sized(
        <ChunkedMarkdown
          text={sections}
          pieces={pieces}
          cwd="/workspace"
          relativePath="shared.md"
          threadRef={{ environmentId, threadId: ThreadId.make(threadId) }}
          workspaceMutationId={null}
        />,
      );

    await using screen = await render(preview("first"));
    await expect.element(screen.getByText("Section 0", { exact: true })).toBeInTheDocument();
    const saved = await scrollDown();
    await screen.rerender(preview("second"));
    await vi.waitFor(() => expect(readingPosition()?.heading).toBe("Section 0"));
    await screen.rerender(preview("first"));
    await expectReadingPosition(saved);
  });
});

describe("rendered Markdown footnotes across chunks", () => {
  it("renders cross-chunk footnotes with document-wide numbering and one footnotes section", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const paragraphs = Array.from(
      { length: 60 },
      (_, i) =>
        `Paragraph ${i}. ${"Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(2)}`,
    );
    const markdown = [
      "A footnote reference.[^1]",
      "",
      ...paragraphs.slice(0, 35).flatMap((p) => [p, ""]),
      "Second note[^second] and repeat[^1].",
      "",
      ...paragraphs.slice(35).flatMap((p) => [p, ""]),
      "[^1]: The footnote text.",
      "[^second]: The second footnote.",
      "",
      "    - [ ] Footnote task",
    ].join("\n");
    const onTaskListChange = vi.fn();

    const pieces = markdownPieces(markdown, false);
    expect(pieces.length).toBeGreaterThan(1);

    await using screen = await render(
      sized(
        <ChunkedMarkdown
          text={markdown}
          pieces={pieces}
          cwd="/workspace"
          relativePath="footnotes.md"
          threadRef={threadRef}
          workspaceMutationId={null}
          onTaskListChange={onTaskListChange}
        />,
      ),
    );

    const firstRef = await vi.waitFor(() => {
      const link = screen.container.querySelector<HTMLAnchorElement>(
        'a[data-footnote-ref][href="#user-content-fn-1"]',
      );
      expect(link).not.toBeNull();
      return link!;
    });
    expect(firstRef.textContent).toBe("1");
    expect(screen.container.textContent).not.toContain("[^1]");

    // Clicking the footnote ref scrolls to the trailing footnotes section even in a virtualized list.
    firstRef.click();
    await vi.waitFor(() => {
      const sections = screen.container.querySelectorAll("section[data-footnotes]");
      expect(sections.length).toBe(1);
      expect(sections[0]!.textContent).toContain("The footnote text.");
      expect(sections[0]!.textContent).toContain("The second footnote.");
    });

    // A task in a footnote edits its line in the file, not in the section's own text.
    await act(async () =>
      screen.container
        .querySelector<HTMLInputElement>('section[data-footnotes] input[type="checkbox"]')!
        .click(),
    );
    expect(onTaskListChange).toHaveBeenCalledExactlyOnceWith({
      markerOffset: markdown.indexOf("[ ] Footnote task"),
      checked: true,
    });

    // Clicking the backref returns to the first reference (fnref-1) at the top of chunk 0.
    const backref = screen.container.querySelector<HTMLAnchorElement>(
      'section[data-footnotes] a[data-footnote-backref][href="#user-content-fnref-1"]',
    );
    expect(backref).not.toBeNull();
    const scroller = screen.container.querySelector<HTMLElement>(".scrollbar-gutter-both")!;
    expect(scroller.scrollTop).toBeGreaterThan(0);
    backref!.click();
    await vi.waitFor(() => {
      const topRef = screen.container.querySelector<HTMLAnchorElement>(
        'a[data-footnote-ref][id$="fnref-1"]',
      );
      expect(topRef).not.toBeNull();
      expect(topRef!.textContent).toBe("1");
      expect(scroller.scrollTop).toBeLessThan(200);
    });
  });
});

function withPreviewAppCss() {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

function opened(positionKey: string, children: ReactNode, height = 400) {
  return (
    <PreviewPositionKey value={positionKey}>
      <div style={{ width: 500, height, display: "flex", flexDirection: "column" }}>{children}</div>
    </PreviewPositionKey>
  );
}

describe("large text scroll position", () => {
  const log = (count: number, indexing = false, revealLine?: number) => (
    <VirtualTablePreview
      name="app.log"
      indexing={indexing}
      revealLine={revealLine ?? null}
      revealRequestId={1}
      count={count}
      columns={1}
      source
      getRows={(page) =>
        Array.from({ length: PREVIEW_PAGE_ROWS }, (_, row) => [
          `entry ${page * PREVIEW_PAGE_ROWS + row + 1}`,
        ])
      }
    />
  );
  const scroller = () =>
    document
      .querySelector<HTMLElement>("[data-preview-row]")
      ?.closest<HTMLElement>(".overflow-auto") ?? expect.unreachable();
  const firstVisibleRow = () => {
    const top = scroller().getBoundingClientRect().top;
    const row = Array.from(scroller().querySelectorAll<HTMLElement>("[data-preview-row]")).find(
      (node) => node.getBoundingClientRect().bottom > top + 1,
    );
    return Number(row?.dataset.previewRow);
  };

  it("returns a reopened log to its line, once that line has streamed in", async () => {
    using _settings = setup();
    using _style = withPreviewAppCss();
    let saved: number;
    {
      await using _screen = await render(opened("app.log", log(5000)));
      await vi.waitFor(() => expect(firstVisibleRow()).toBe(0));
      scroller().scrollTop = 1000 * 29;
      scroller().dispatchEvent(new Event("scroll"));
      await vi.waitFor(() => expect(firstVisibleRow()).toBeGreaterThan(900));
      saved = firstVisibleRow();
    }
    {
      await using _screen = await render(opened("other.log", log(5000)));
      await vi.waitFor(() => expect(firstVisibleRow(), "another file opens at the top").toBe(0));
    }
    await using screen = await render(opened("app.log", log(100)));
    await vi.waitFor(() => expect(firstVisibleRow()).toBe(0));
    await screen.rerender(opened("app.log", log(5000)));
    await vi.waitFor(() => expect(firstVisibleRow()).toBe(saved));
  });

  it.each([{ indexing: true }, { indexing: false }])(
    "keeps the reading row past a cited line on return (indexing: $indexing)",
    async ({ indexing }) => {
      using _settings = setup();
      using _style = withPreviewAppCss();
      const key = `cited-log-${indexing}`;
      {
        await using _screen = await render(opened(key, log(66000, false, 1000), 608));
        await vi.waitFor(() => expect(firstVisibleRow()).toBe(999));
        scroller().scrollTop = 1499 * 29;
        scroller().dispatchEvent(new Event("scroll"));
        await vi.waitFor(() => expect(firstVisibleRow()).toBe(1499));
      }
      // While indexing, the viewer has no line request yet.
      await using screen = await render(
        opened(key, indexing ? log(2000, true) : log(66000, false, 1000), 608),
      );
      if (indexing) {
        await vi.waitFor(() => expect(firstVisibleRow()).toBe(1499));
        await screen.rerender(opened(key, log(66000, false, 1000), 608));
      }
      await vi.waitFor(() => expect(firstVisibleRow()).toBe(1499));
    },
  );

  const wrappedLog = (
    count: number,
    { missingPage = -1, indexing = false, wrap = true, wide = false } = {},
  ) => (
    <VirtualTablePreview
      name="wrapped.log"
      count={count}
      indexing={indexing}
      columns={wide ? 8 : 1}
      source={!wide}
      wrap={wrap}
      getRows={(page) =>
        page === missingPage
          ? undefined
          : Array.from({ length: PREVIEW_PAGE_ROWS }, (_, local) => {
              const index = page * PREVIEW_PAGE_ROWS + local;
              return [
                `entry ${index}: ${index >= 80 ? "wrapped content ".repeat(wide && index >= 96 ? 2 : 60) : ""}`,
              ];
            })
      }
    />
  );
  const row = (index: number) =>
    scroller().querySelector<HTMLElement>(`[data-preview-row="${index}"]`);
  const waitForRowLayout = (index: number) =>
    new Promise<void>((resolve) => {
      const observer = new ResizeObserver(() => {
        observer.disconnect();
        resolve();
      });
      observer.observe(row(index)!);
    });
  const atEnd = (index: number) =>
    Math.abs(
      (row(index)?.getBoundingClientRect().bottom ?? 0) - scroller().getBoundingClientRect().bottom,
    ) < 2;
  const scrollToEnd = async () => {
    await vi.waitFor(() => expect(firstVisibleRow()).toBe(0));
    await act(() =>
      scroller().dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })),
    );
    await vi.waitFor(() => expect(atEnd(99)).toBe(true));
    await act(() => scroller().dispatchEvent(new Event("scroll")));
  };
  const scrollToRow = async (index: number) => {
    const viewport = scroller();
    await act(() => {
      viewport.scrollTop +=
        row(index)!.getBoundingClientRect().top - viewport.getBoundingClientRect().top + 2;
      viewport.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() => expect(firstVisibleRow()).toBe(index));
  };

  it.each([
    { name: "an interior row in the wrapped tail", interior: true, count: 100 },
    { name: "the new bottom after truncation", interior: false, count: 98 },
  ])("restores $name when reopening a preview", async ({ name, interior, count }) => {
    using _settings = setup();
    using _style = withPreviewAppCss();
    {
      await using _screen = await render(opened(name, wrappedLog(100)));
      await scrollToEnd();
      if (interior) await scrollToRow(94);
    }
    await using screen = await render(
      opened(name, wrappedLog(interior ? count : 85, { indexing: !interior })),
    );
    if (!interior) {
      await vi.waitFor(() => expect(firstVisibleRow()).toBe(0));
      await screen.rerender(opened(name, wrappedLog(count)));
    }
    await vi.waitFor(() => {
      if (interior) expect(firstVisibleRow()).toBe(94);
      else expect(atEnd(count - 1)).toBe(true);
    });
  });

  it("keeps a manual scroll made before the final page arrives", async () => {
    using _settings = setup();
    using _style = withPreviewAppCss();
    const key = "wrapped log with delayed final page";
    {
      await using _screen = await render(opened(key, wrappedLog(100)));
      await scrollToEnd();
    }
    await using screen = await render(opened(key, wrappedLog(100, { missingPage: 3 })));
    await vi.waitFor(() => expect(row(94)?.textContent).toContain("entry 94"));
    await scrollToRow(94);
    await screen.rerender(opened(key, wrappedLog(100)));
    await vi.waitFor(() => expect(row(99)?.textContent).toContain("entry 99"));
    await waitForRowLayout(99);
    expect(firstVisibleRow()).toBe(94);
  });

  it.each([false, true])(
    "handles a late preceding page with manual scrolling set to %s",
    async (manualScroll) => {
      using _settings = setup();
      using _style = withPreviewAppCss();
      const key = `wrapped log with late preceding page ${manualScroll}`;
      {
        await using _screen = await render(opened(key, wrappedLog(100)));
        await scrollToEnd();
        await scrollToRow(96);
      }
      await using screen = await render(opened(key, wrappedLog(100, { missingPage: 2 })));
      await vi.waitFor(() => expect(row(96)?.textContent).toContain("entry 96"));
      await waitForRowLayout(96);
      const viewport = scroller();
      if (manualScroll) {
        viewport.style.overflowAnchor = "none";
        await scrollToRow(97);
      }
      const manualTop = viewport.scrollTop;
      await screen.rerender(opened(key, wrappedLog(100)));
      await vi.waitFor(() => expect(row(94)?.textContent).toContain("entry 94"));
      if (manualScroll) {
        await waitForRowLayout(94);
        expect(viewport.scrollTop).toBe(manualTop);
      } else await vi.waitFor(() => expect(firstVisibleRow()).toBe(96));
    },
  );

  it("keeps a wide table at the bottom when the preceding tail page arrives last", async () => {
    using _settings = setup();
    using _style = withPreviewAppCss();
    const key = "wide table with late preceding page";
    {
      await using _screen = await render(opened(key, wrappedLog(100, { wide: true })));
      await scrollToEnd();
    }
    await using screen = await render(opened(key, wrappedLog(100, { wide: true, missingPage: 2 })));
    // Require the preview to preserve the bottom even when the browser does not anchor it.
    scroller().style.overflowAnchor = "none";
    await vi.waitFor(() => expect(atEnd(99)).toBe(true));
    await waitForRowLayout(99);
    await screen.rerender(opened(key, wrappedLog(100, { wide: true })));
    await vi.waitFor(() => {
      expect(row(94)?.offsetHeight).toBeGreaterThan(29);
      expect(atEnd(99)).toBe(true);
    });
  });

  it("allows scrolling up after a saved tail row can no longer align with the top", async () => {
    using _settings = setup();
    using _style = withPreviewAppCss();
    const key = "wrapped log with wrap turned off";
    {
      await using _screen = await render(opened(key, wrappedLog(100)));
      await scrollToEnd();
      await scrollToRow(94);
    }
    await using _screen = await render(opened(key, wrappedLog(100, { wrap: false })));
    const viewport = scroller();
    await vi.waitFor(() => {
      expect(viewport.scrollTop).toBeGreaterThan(0);
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeLessThan(2);
    });
    await act(() => {
      viewport.scrollTop -= 3 * 29;
      viewport.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() => expect(firstVisibleRow()).toBeLessThan(87));
  });
});

describe("notebook scroll position", () => {
  const notebook = (
    <NotebookPreview
      notebook={{
        type: "notebook",
        language: "python",
        cells: Array.from({ length: 40 }, (_, index) => ({
          kind: "raw" as const,
          source: Array.from({ length: 8 }, (_, line) => `cell ${index} line ${line}`).join("\n"),
          outputs: [],
        })),
      }}
    />
  );
  const scroller = () =>
    document.querySelector<HTMLElement>("section")?.closest<HTMLElement>(".overflow-auto") ??
    expect.unreachable();
  const readingPosition = () => {
    const top = scroller().getBoundingClientRect().top;
    const cells = Array.from(scroller().querySelectorAll("section"));
    const cell = cells.findIndex((node) => node.getBoundingClientRect().bottom > top);
    return { cell, offset: Math.round(top - cells[cell]!.getBoundingClientRect().top) };
  };

  it("keeps cells shown with Show more when the notebook closes without another scroll", async () => {
    using _settings = setup();
    using _style = withPreviewAppCss();
    {
      await using screen = await render(opened("expanded.ipynb", notebook));
      await screen.getByRole("button", { name: /Show more cells/ }).click();
      await vi.waitFor(() => expect(scroller().querySelectorAll("section")).toHaveLength(40));
    }
    await using _screen = await render(opened("expanded.ipynb", notebook));
    await vi.waitFor(() => expect(scroller().querySelectorAll("section")).toHaveLength(40));
  });

  it("returns a reopened notebook to its cell, including cells shown with Show more", async () => {
    using _settings = setup();
    using _style = withPreviewAppCss();
    let saved: ReturnType<typeof readingPosition>;
    {
      await using screen = await render(opened("analysis.ipynb", notebook));
      await screen.getByRole("button", { name: /Show more cells/ }).click();
      await vi.waitFor(() => expect(scroller().querySelectorAll("section")).toHaveLength(40));
      scroller().scrollTop = scroller().scrollHeight - scroller().clientHeight - 200;
      scroller().dispatchEvent(new Event("scroll"));
      saved = readingPosition();
      expect(saved.cell, "scrolled into the cells Show more added").toBeGreaterThan(20);
    }
    {
      await using _screen = await render(opened("other.ipynb", notebook));
      await vi.waitFor(() => expect(scroller().querySelectorAll("section")).toHaveLength(20));
      expect(scroller().scrollTop, "another notebook opens at the top").toBe(0);
    }
    await using _screen = await render(opened("analysis.ipynb", notebook));
    await vi.waitFor(() => {
      const position = readingPosition();
      expect(position.cell).toBe(saved.cell);
      expect(Math.abs(position.offset - saved.offset)).toBeLessThanOrEqual(2);
    });
  });
});

it("highlights Jupyter kernel languages while keeping labels and raw cells plain", async () => {
  using _settings = setup();
  // Loading a grammar on first use can outlast waitFor on a busy runner.
  await preloadHighlighter({
    themes: Object.values(DEFAULT_THEMES),
    langs: ["rust", "cpp", "csharp", "fsharp", "zsh"],
  });
  for (const [language, source] of [
    ["Rust", 'fn main() { println!("hi"); }'],
    ["C++17", "int main() { return 0; }"],
    ["C#", "class C { int x = 1; }"],
    ["F#", "let answer = 42"],
    ["Bash", 'if [ -n "$HOME" ]; then echo "hi"; fi'],
  ] as const) {
    const cells = (["code", "raw"] as const).map((kind) => ({ kind, source, outputs: [] }));
    const notebook = { type: "notebook" as const, language, cells };
    await using screen = await render(<NotebookPreview notebook={notebook} />);
    expect(screen.getByRole("status").first().element().textContent).toContain(`· ${language}`);
    expect(screen.container.querySelector("section > div")?.textContent).toBe(`${language} · 1`);
    await vi.waitFor(() => {
      const [code, raw] = [...screen.container.querySelectorAll("diffs-container")].map((el) => {
        const spans = el.shadowRoot?.querySelectorAll("[data-line] span") ?? [];
        return new Set(Array.from(spans, (span) => getComputedStyle(span).color)).size;
      });
      expect(code, language).toBeGreaterThan(1);
      expect(raw, `raw:${language}`).toBe(1);
    });
  }
});

it("groups a truncated preview's byte count in the app language, not the browser's", async () => {
  using _settings = setup();
  const { persistence } = ensureLocalApi();
  let savedSettings: ClientSettings | null = null;
  using _readSettings = vi
    .spyOn(persistence, "getClientSettings")
    .mockImplementation(async () => savedSettings);
  using _writeSettings = vi
    .spyOn(persistence, "setClientSettings")
    .mockImplementation(async (settings) => {
      savedSettings = settings;
    });
  __resetClientSettingsPersistenceForTests();
  const setLanguage = async (language: string) => {
    await act(async () => {
      await updateClientSettings({ language });
      await whenLocaleReady();
    });
  };
  try {
    startI18n();
    await setLanguage("de");
    state.file = {
      relativePath: "flow.mmd",
      contents: "graph TD\n  A --> B\n",
      byteLength: 2_345_678,
      truncated: true,
    };
    await using screen = await render(<I18nProvider>{filePreview("flow.mmd")}</I18nProvider>, {
      locale: false,
    });
    const byteCount = () => /einer (\S+) Byte/.exec(screen.container.textContent ?? "")?.[1];
    await vi.waitFor(() => expect(byteCount()).toBe("2.345.678"));
  } finally {
    await setLanguage("en");
    __resetClientSettingsPersistenceForTests();
  }
});

it("selects only notebook content on Cmd/Ctrl+A", async () => {
  using _settings = setup();
  using _style = withAppCss();
  const baseCells = [
    { kind: "markdown" as const, source: "Quarterly analysis notes.", outputs: [] },
    {
      kind: "code" as const,
      source: "total = 42",
      outputs: [
        {
          kind: "text" as const,
          text: Array.from({ length: 12 }, (_, index) => `Result: ${42 + index}`).join("\n"),
        },
      ],
    },
  ];
  const selectAllKey = isMacPlatform(navigator.platform)
    ? "{Meta>}a{/Meta}"
    : "{Control>}a{/Control}";
  const renderView = (
    cells: typeof baseCells,
    style: { width?: number; height: number } = { height: 240 },
  ) => (
    <>
      <p>Transcript text from the chat thread.</p>
      <button type="button">Before notebook</button>
      <div style={{ display: "flex", flexDirection: "column", ...style }}>
        <NotebookPreview
          notebook={{ type: "notebook", language: "python", cells }}
          sizeBytes={512}
        />
      </div>
    </>
  );
  await using screen = await render(renderView(baseCells));
  const scroller = screen.container
    .querySelector<HTMLElement>("section")!
    .closest<HTMLElement>(".overflow-auto")!;

  const expectNotebookOnlySelection = () => {
    const selection = window.getSelection()?.toString() ?? "";
    expect(selection).toContain("Quarterly analysis notes.");
    expect(selection).toContain("Result: 42");
    expect(selection).not.toContain("Transcript text from the chat thread.");
    expect(selection).not.toContain("Saved outputs only. Code is never executed.");
    expect(selection).not.toContain("cells · python");
    expect(selection).not.toContain("Show more cells");
  };

  // Cmd/Ctrl+A inside a code cell's Find input still selects the search query, not the notebook.
  const firstCodeLine = await vi.waitFor(() => {
    const line = screen.container
      .querySelector("diffs-container")
      ?.shadowRoot?.querySelector<HTMLElement>("[data-line]");
    expect(line?.textContent).toContain("total = 42");
    return line!;
  });
  await userEvent.click(firstCodeLine);
  await userEvent.keyboard(
    isMacPlatform(navigator.platform) ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
  );
  const findInput = await vi.waitFor(() => {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    expect(active).toBeInstanceOf(HTMLInputElement);
    return active as HTMLInputElement;
  });
  await userEvent.keyboard("total");
  await userEvent.keyboard(selectAllKey);
  expect(findInput.selectionStart).toBe(0);
  expect(findInput.selectionEnd).toBe("total".length);
  expect(window.getSelection()?.toString() ?? "").not.toContain("Quarterly analysis notes.");
  await userEvent.keyboard("{Escape}");

  await userEvent.click(screen.getByText("Quarterly analysis notes."));
  await userEvent.keyboard(selectAllKey);
  expectNotebookOnlySelection();

  // Clicking blank side gutters or space below the last cell focuses the wrapper, not <body>.
  await screen.rerender(renderView([baseCells[0]!], { width: 1100, height: 420 }));
  const inner = scroller.firstElementChild as HTMLElement;
  const firstCellRect = scroller.querySelector("section")!.getBoundingClientRect();
  const scrollerRect = scroller.getBoundingClientRect();
  expect(firstCellRect.left - scrollerRect.left).toBeGreaterThan(60);
  expect(scrollerRect.bottom - firstCellRect.bottom).toBeGreaterThan(60);
  for (const position of [
    { x: 8, y: Math.round(firstCellRect.top - scrollerRect.top + 16) },
    { x: 200, y: Math.round(scrollerRect.height - 16) },
  ]) {
    screen.getByRole("button", { name: "Before notebook" }).element().focus();
    window.getSelection()?.removeAllRanges();
    await userEvent.click(scroller, { position });
    expect(document.activeElement).toBe(inner);
    await userEvent.keyboard(selectAllKey);
    const selection = window.getSelection()?.toString() ?? "";
    expect(selection).toContain("Quarterly analysis notes.");
    expect(selection).not.toContain("Transcript text from the chat thread.");
    expect(selection).not.toContain("Saved outputs only. Code is never executed.");
  }

  // Show more cells pagination chrome stays excluded from notebook selection.
  await screen.rerender(
    renderView([
      ...baseCells,
      ...Array.from({ length: 19 }, (_, index) => ({
        kind: "markdown" as const,
        source: `Extra cell ${index + 3}.`,
        outputs: [],
      })),
    ]),
  );
  await expect.element(screen.getByRole("button", { name: /Show more cells/ })).toBeInTheDocument();
  await userEvent.click(screen.getByText("Quarterly analysis notes."));
  await userEvent.keyboard(selectAllKey);
  expectNotebookOnlySelection();
});

it("reports a denied clipboard write for a CSV past the 1 MB preview", async () => {
  using _settings = setup();
  const csv = "Event,Status\nEvent 1,done\nEvent 2,done\n";
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(url) };
  state.file = {
    relativePath: "events.csv",
    contents: "Event,Status\n",
    byteLength: 1_200_000,
    truncated: true,
  };
  // The fragment keeps the panel's appended revision query out of the blob URL.
  state.assetUrl = { _tag: "Success", url: `${url}#`, expiresAt: Number.MAX_SAFE_INTEGER };
  await using screen = await render(
    <ToastProvider timeout={0}>{sized(filePreview("events.csv"))}</ToastProvider>,
  );
  using write = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValue(new DOMException("Write permission denied.", "NotAllowedError"));
  using _execCommand = vi.spyOn(document, "execCommand").mockReturnValue(false);
  // A cold large-text worker can take longer than the default wait to index on CI.
  await expect.element(screen.getByText(/2 rows · 2 columns ·/), { timeout: 10_000 }).toBeVisible();

  await screen.getByRole("button", { name: "Copy contents" }).click();
  await expect.element(page.getByText("Could not copy file")).toBeVisible();
  expect(write).toHaveBeenCalledWith(csv);
  expect(screen.getByRole("button", { name: "Copied" }).query()).toBeNull();
});

it.each([
  { label: "a file", truncated: false },
  { label: "a file past the 1 MB preview", truncated: true },
])("does not carry the copied indicator from $label to another file", async ({ truncated }) => {
  using _settings = setup();
  const show = (name: string) => {
    state.file = {
      relativePath: `${name}.txt`,
      contents: `${name}\n`,
      byteLength: truncated ? 1_200_000 : name.length + 1,
      truncated,
    };
    state.assetUrl = {
      _tag: "Success",
      url: `/assets/${name}.txt`,
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    return filePreview(`${name}.txt`);
  };
  const realFetch = globalThis.fetch;
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const name = /^\/assets\/(\w+)\.txt$/.exec(new URL(String(input), location.href).pathname);
    return name ? Promise.resolve(new Response(`${name[1]} body\n`)) : realFetch(input, init);
  });
  await using screen = await render(show("alpha"));
  using _write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  if (truncated) await expect.element(screen.getByText("alpha body")).toBeVisible();
  await screen.rerender(show("beta"));
  // Check before any wait: polling or loading can outlast useCopyToClipboard's 2s reset timer.
  expect(screen.getByRole("button", { name: "Copied" }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Copy contents" }).query()).not.toBeNull();
  if (truncated) await expect.element(screen.getByText("beta body")).toBeVisible();
});

describe("rendered Markdown find", () => {
  function findPanel(contents: string) {
    state.file = {
      relativePath: "notes.md",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    syncFileQuery("notes.md");
    return (
      <FilePreviewPanel
        environmentId={environmentId}
        cwd="/workspace"
        projectName="Project"
        relativePath="notes.md"
        threadRef={threadRef}
        composerDraftTarget={threadRef}
        keybindings={[]}
        availableEditors={[]}
        openInShortcutEnabled={false}
        revealLine={null}
        revealRequestId={0}
        onOpenFile={vi.fn()}
        onNavigateFolder={vi.fn()}
        folderTrail={undefined}
        onPendingChange={vi.fn()}
        selectedFilePending={false}
        workspaceMutationId={null}
      />
    );
  }

  function findLabel(container: HTMLElement) {
    return container.querySelector<HTMLElement>(
      '[data-markdown-find-ignore] span[aria-live="polite"]',
    );
  }

  it("opens on Cmd+F, counts and steps matches, highlights them, and closes on Escape", async () => {
    using _settings = setup();
    const contents = [
      "# Notes",
      "",
      "needle one",
      "",
      "some **nee**dle two",
      "",
      "needle three",
    ].join("\n");
    await using screen = await render(findPanel(contents));

    const scope = screen.container.querySelector<HTMLElement>("[data-markdown-find-scope]")!;
    expect(scope).not.toBeNull();
    await act(() => {
      scope.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "f",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    const input = await vi.waitFor(() => {
      const element = screen.container.querySelector<HTMLInputElement>(
        'input[placeholder="Find in file"]',
      );
      expect(element).not.toBeNull();
      return element!;
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(input));

    await userEvent.type(input, "needle");
    await vi.waitFor(() => expect(findLabel(screen.container)?.textContent).toBe("1/3"));
    expect(CSS.highlights.get("t3-markdown-find")?.size).toBe(3);
    expect(CSS.highlights.get("t3-markdown-find-active")?.size).toBe(1);

    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(findLabel(screen.container)?.textContent).toBe("2/3"));
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    await vi.waitFor(() => expect(findLabel(screen.container)?.textContent).toBe("1/3"));

    // The next-match button steps too.
    const nextButton = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Next match"]',
    )!;
    await userEvent.click(nextButton);
    await vi.waitFor(() => expect(findLabel(screen.container)?.textContent).toBe("2/3"));

    // A query without matches reports no results.
    await userEvent.type(input, " zzz");
    await vi.waitFor(() => expect(findLabel(screen.container)?.textContent).toBe("No results"));
    expect(CSS.highlights.get("t3-markdown-find")?.size ?? 0).toBe(0);

    await act(() => {
      scope.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await vi.waitFor(() =>
      expect(screen.container.querySelector('input[placeholder="Find in file"]')).toBeNull(),
    );
    expect(CSS.highlights.get("t3-markdown-find")?.size ?? 0).toBe(0);
  });

  it("does not open on Cmd+Shift+F", async () => {
    using _settings = setup();
    await using screen = await render(findPanel("# Notes\n\nneedle\n"));
    const scope = screen.container.querySelector<HTMLElement>("[data-markdown-find-scope]")!;
    await act(() => {
      scope.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "F",
          metaKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(screen.container.querySelector('input[placeholder="Find in file"]')).toBeNull();
  });
});
