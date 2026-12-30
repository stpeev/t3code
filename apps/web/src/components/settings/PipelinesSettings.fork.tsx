import {
  copyPipelinesTree,
  type PipelinesCopyAdapter,
  type PipelinesCopyFileStatus,
  type PipelinesCopyMachine,
  type PipelinesCopyReport,
} from "@t3tools/client-runtime/pipelines";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import { renderPipelineStagePrompt, type PipelinesSnapshot } from "@t3tools/contracts/pipeline";
import type {
  PipelinesConfigFile,
  PipelinesCopyToSourceFile,
  PipelinesCopyToSourceResult,
} from "@t3tools/contracts/pipelineFiles.fork";
import { resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { ChevronDownIcon, ChevronRightIcon, FileCodeIcon, FolderOpenIcon } from "lucide-react";
import { useId, useState } from "react";

import { openInEditorMenuLabel } from "../../editorLabels";
import { useOpenInPreferredEditor, usePreferredEditor } from "../../editorPreferences";
import { ensureLocalApi } from "../../localApi";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { PipelineRunsSection } from "./PipelineRunsSection.fork";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { msg, T, type M, useMessages } from "gt-react";

function reportFailure(title: string, error: unknown, m: M) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: error instanceof Error ? error.message : m(msg("An error occurred.")),
    }),
  );
}

function unwrapCopyCommand<A, E>(result: AtomCommandResult<A, E>): A {
  if (result._tag === "Success") return result.value;
  const failure = squashAtomCommandFailure(result);
  throw failure instanceof Error ? failure : new Error(String(failure));
}

function CopyFileStatusLabel(props: { readonly status: PipelinesCopyFileStatus }) {
  switch (props.status) {
    case "saved":
      return <T>Saved</T>;
    case "up-to-date":
      return <T>Already up to date</T>;
    case "changed":
      return <T>Changed before write</T>;
    case "no-access":
      return <T>No access</T>;
    case "failed":
      return <T>Failed</T>;
  }
}

function CopyToSourceStatusLabel(props: { readonly status: PipelinesCopyToSourceFile["status"] }) {
  switch (props.status) {
    case "added":
      return <T>Added</T>;
    case "updated":
      return <T>Updated</T>;
    case "unchanged":
      return <T>Already up to date</T>;
    case "kept":
      return <T>Only in source, kept</T>;
    case "deleted":
      return <T>Deleted</T>;
  }
}

function CopyReportView(props: { readonly report: PipelinesCopyReport }) {
  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-border p-3 text-sm"
      aria-live="polite"
    >
      <p className="font-medium">
        <T>Copy results</T>
      </p>
      {props.report.targets.map((target) => (
        <div key={target.machine.environmentId} className="flex flex-col gap-1">
          <p className="text-muted-foreground">{target.machine.label}</p>
          <ul className="flex flex-col gap-1">
            {target.files.map((file) => (
              <li key={file.path} className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="font-mono text-xs">{file.path}</span>
                <CopyFileStatusLabel status={file.status} />
                {file.detail === null ? null : (
                  <span className="text-xs text-muted-foreground">{file.detail}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

function StagePromptPreview(props: { readonly snapshot: PipelinesSnapshot }) {
  const { snapshot } = props;
  const sampleId = useId();
  const [sample, setSample] = useState("Fix the login bug");
  if (snapshot.pipelines.length === 0) return null;
  const suffixes = {
    stageSuffix: snapshot.stageSuffix,
    autoStageSuffix: snapshot.autoStageSuffix,
  };
  return (
    <div className="flex flex-col gap-2 rounded-md border border-border p-3 text-sm">
      <div className="flex items-center gap-2">
        <label htmlFor={sampleId} className="shrink-0 text-muted-foreground">
          <T>Rendered stage prompts for input</T>
        </label>
        <Input
          id={sampleId}
          size="compact"
          value={sample}
          onChange={(event) => setSample(event.target.value)}
          spellCheck={false}
        />
      </div>
      <div className="flex max-h-64 flex-col gap-1 overflow-y-auto">
        {snapshot.pipelines.flatMap((pipeline) =>
          pipeline.stages.map((stage) => (
            <details key={`${pipeline.id}/${stage.id}`}>
              <summary className="cursor-pointer text-muted-foreground">
                {pipeline.name} / {stage.name}
              </summary>
              <pre className="mt-1 whitespace-pre-wrap rounded bg-muted/40 p-2 text-xs">
                {renderPipelineStagePrompt(
                  stage.prompt,
                  sample,
                  stage.id,
                  (pipeline.automation ?? "manual") === "auto",
                  suffixes,
                )}
              </pre>
            </details>
          )),
        )}
      </div>
    </div>
  );
}

function PipelineFileRow(props: {
  readonly environmentId: EnvironmentId;
  readonly configDir: string;
  readonly root: string;
  readonly file: PipelinesConfigFile;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly availableEditors: readonly EditorId[];
  readonly preferredEditor: EditorId | null;
  readonly canOpenEditor: boolean;
}) {
  const { environmentId, configDir, root, file, expanded, onToggle } = props;
  const m = useMessages();
  const absolutePath = resolveWorkspaceFilePath(file.path, configDir);
  const openInEditor = useOpenInPreferredEditor(environmentId, props.availableEditors);
  const fileQuery = useEnvironmentQuery(
    expanded
      ? serverEnvironment.pipelinesFile({ environmentId, input: { path: file.path } })
      : null,
  );
  const openFile = async () => {
    const result = await openInEditor(absolutePath, { exactPath: true });
    if (result._tag === "Success") return;
    reportFailure(
      m(msg`Unable to open ${{ path: file.path }}`),
      squashAtomCommandFailure(result),
      m,
    );
  };

  return (
    <div className="border-t border-border/50 first:border-t-0">
      <div className="flex items-center gap-2 px-3 py-2 sm:px-4">
        <Button
          variant="ghost"
          size="sm"
          className="min-w-0 flex-1 justify-start"
          onClick={onToggle}
          aria-expanded={expanded}
        >
          {expanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
          <FileCodeIcon className="text-muted-foreground" />
          <span className="min-w-0 truncate font-mono text-xs">{file.path}</span>
          {file.path === root ? (
            <Badge variant="secondary" size="sm">
              <T>Root</T>
            </Badge>
          ) : null}
          <Badge variant={file.included ? "success" : "outline"} size="sm">
            {file.included ? <T>Included</T> : <T>Not included</T>}
          </Badge>
        </Button>
        <Button
          variant="outline"
          size="xs"
          disabled={!props.canOpenEditor || props.availableEditors.length === 0}
          onClick={() => void openFile()}
        >
          {openInEditorMenuLabel(props.preferredEditor)}
        </Button>
      </div>
      {expanded ? (
        <div className="px-3 pb-3 sm:px-4">
          {fileQuery.error ? (
            <p className="text-sm text-warning-foreground">{fileQuery.error}</p>
          ) : fileQuery.data === null ? (
            <p className="text-sm text-muted-foreground">
              <T>Loading file…</T>
            </p>
          ) : (
            <pre className="max-h-96 overflow-auto rounded-md bg-muted/40 p-3 text-xs whitespace-pre-wrap">
              {fileQuery.data.text || m(msg("This file is empty."))}
            </pre>
          )}
        </div>
      ) : null}
    </div>
  );
}

function PipelinesSettingsBody() {
  const m = useMessages();
  const { environment } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const connected = environment?.connection.phase === "connected";
  const snapshotQuery = useEnvironmentQuery(
    environmentId !== null && connected
      ? serverEnvironment.pipelinesLive({ environmentId, input: {} })
      : null,
  );
  const snapshot = snapshotQuery.data;
  const filesQuery = useEnvironmentQuery(
    environmentId !== null && connected
      ? serverEnvironment.pipelinesFilesLive({ environmentId, input: {} })
      : null,
  );
  const fileList = filesQuery.data;
  const [expandedPath, setExpandedPath] = useState<string | null>(null);
  const availableEditors = environment?.serverConfig?.availableEditors ?? [];
  const [preferredEditor] = usePreferredEditor(availableEditors);
  const openInEditor = useOpenInPreferredEditor(environmentId, availableEditors);
  const canOpenEditor = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const machine = environment?.label ?? "this machine";
  const configDir = fileList?.configDir ?? null;
  const homeDir = fileList?.homeDir ?? null;
  const sourceRoot = fileList?.sourceRoot ?? null;
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const ensureStarter = useAtomCommand(serverEnvironment.ensurePipelinesConfigFile, {
    reportFailure: false,
  });
  const listFiles = useAtomCommand(serverEnvironment.listPipelinesFiles, { reportFailure: false });
  const readFile = useAtomCommand(serverEnvironment.readPipelinesFile, { reportFailure: false });
  const writeFile = useAtomCommand(serverEnvironment.writePipelinesFile, { reportFailure: false });
  const copyToSource = useAtomCommand(serverEnvironment.copyPipelinesToSource, {
    reportFailure: false,
  });
  const { environments } = useEnvironments();
  const otherMachines = environments.filter(
    (candidate) =>
      candidate.environmentId !== environmentId &&
      candidate.connection.phase === "connected" &&
      candidate.serverConfig !== null,
  );
  const [starting, setStarting] = useState(false);
  const [copying, setCopying] = useState(false);
  const [copyReport, setCopyReport] = useState<PipelinesCopyReport | null>(null);
  const [copyingToSource, setCopyingToSource] = useState(false);
  const [copyToSourceReport, setCopyToSourceReport] = useState<PipelinesCopyToSourceResult | null>(
    null,
  );
  const hasRoot = fileList?.files.some((file) => file.path === fileList.root) ?? false;
  const showStarter = fileList !== null && !hasRoot;

  const refreshFiles = () => {
    filesQuery.refresh();
    snapshotQuery.refresh();
  };

  const createStarter = async () => {
    if (environmentId === null || starting) return;
    setStarting(true);
    const result = await ensureStarter({ environmentId, input: {} });
    setStarting(false);
    if (result._tag === "Success") {
      refreshFiles();
    } else if (!isAtomCommandInterrupted(result)) {
      reportFailure(
        m(msg("Could not create the pipelines YAML files")),
        squashAtomCommandFailure(result),
        m,
      );
    }
  };

  const copyAdapter: PipelinesCopyAdapter = {
    canWrite: (candidate) => readEnvironmentScope(candidate, AuthSettingsWriteScope),
    listFiles: async (candidate) =>
      unwrapCopyCommand(await listFiles({ environmentId: candidate, input: {} })),
    readFile: async (candidate, path) =>
      unwrapCopyCommand(await readFile({ environmentId: candidate, input: { path } })),
    writeFile: async (candidate, input) =>
      unwrapCopyCommand(await writeFile({ environmentId: candidate, input })),
  };

  const runCopy = async (
    source: PipelinesCopyMachine,
    targets: ReadonlyArray<PipelinesCopyMachine>,
  ) => {
    if (copying) return;
    setCopying(true);
    setCopyReport(null);
    try {
      setCopyReport(await copyPipelinesTree(source, targets, copyAdapter));
      refreshFiles();
    } catch (error) {
      reportFailure(m(msg("Could not copy pipeline files")), error, m);
    }
    setCopying(false);
  };

  const copyFrom = async (source: PipelinesCopyMachine) => {
    if (environmentId === null) return;
    const confirmed = await ensureLocalApi().dialogs.confirm(
      m(
        msg`Copy all pipeline files from ${{ source: source.label }} to ${{ target: machine }}? Different files are replaced; files found only on the target are kept.`,
      ),
    );
    if (confirmed) {
      await runCopy(source, [{ environmentId, label: machine }]);
    }
  };

  const copyEverywhere = async () => {
    if (environmentId === null || otherMachines.length === 0) return;
    const targets = otherMachines.map((candidate) => ({
      environmentId: candidate.environmentId,
      label: candidate.label,
    }));
    const confirmed = await ensureLocalApi().dialogs.confirm(
      m(
        msg`Copy all pipeline files to ${{ targets: targets.map((target) => target.label).join(", ") }}? Different files are replaced; files found only on a target are kept.`,
      ),
    );
    if (confirmed) {
      await runCopy({ environmentId, label: machine }, targets);
    }
  };

  const runCopyToSource = async () => {
    if (environmentId === null) return null;
    // The single confirm dialog is the only gate; it consents to replacing files.
    const result = await copyToSource({ environmentId, input: { force: true } });
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      reportFailure(
        m(msg("Could not copy pipeline files to the source tree")),
        squashAtomCommandFailure(result),
        m,
      );
    }
    return null;
  };

  const copyToSourceRun = async () => {
    if (environmentId === null || sourceRoot === null || copyingToSource) return;
    const target = `${sourceRoot}/pipeline-yaml`;
    const confirmed = await ensureLocalApi().dialogs.confirm(
      m(
        msg`Copy live pipeline files to ${{ path: target }}? Different files are replaced; files found only in the source tree are kept.`,
      ),
    );
    if (!confirmed) return;
    setCopyingToSource(true);
    setCopyToSourceReport(null);
    // Promise.finally, not try/finally: the React Compiler bails out on TryStatement.
    await (async () => {
      const report = await runCopyToSource();
      if (report !== null) setCopyToSourceReport(report);
    })().finally(() => setCopyingToSource(false));
  };

  const openHome = async () => {
    if (homeDir === null) return;
    const result = await openInEditor(homeDir, { exactPath: true });
    if (result._tag === "Success") return;
    reportFailure(m(msg("Unable to open the T3 home folder")), squashAtomCommandFailure(result), m);
  };

  return (
    <SettingsPageContainer width="expanded" className="min-h-full">
      <SettingsSection
        title={msg("Pipelines")}
        headerAction={
          <Button
            size="sm"
            variant="outline"
            disabled={!canOpenEditor || availableEditors.length === 0 || homeDir === null}
            onClick={() => void openHome()}
          >
            <FolderOpenIcon />
            {openInEditorMenuLabel(preferredEditor)}
          </Button>
        }
        className="flex min-h-0 flex-1 flex-col gap-2.5 space-y-0"
      >
        <div className="flex flex-col gap-3 px-4 py-3">
          <p className="text-xs text-muted-foreground">
            {m(
              msg`Stages sent one after another into a single thread. Edit the pipeline files on ${{ machine }} in your editor; saved changes apply right away.`,
            )}
          </p>
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm text-muted-foreground">
              <T>Pipeline files</T>
              {fileList === null ? null : <span className="ml-1">({fileList.files.length})</span>}
            </p>
            <Button
              size="xs"
              variant="ghost"
              disabled={!connected || filesQuery.isPending}
              onClick={refreshFiles}
            >
              <T>Refresh</T>
            </Button>
          </div>
          {showStarter ? (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-border p-3">
              <p className="min-w-48 flex-1 text-sm text-muted-foreground">
                <T>
                  Create a root pipelines.yaml and starter includes without replacing existing
                  files.
                </T>
              </p>
              <Button
                size="sm"
                variant="outline"
                disabled={!canWrite || starting}
                onClick={() => void createStarter()}
              >
                {starting ? <T>Creating…</T> : <T>Create YAML starter</T>}
              </Button>
            </div>
          ) : null}
          {snapshotQuery.error ? (
            <p className="text-sm text-warning-foreground">{snapshotQuery.error}</p>
          ) : null}
          {snapshot?.issues.length ? (
            <div className="flex flex-col gap-1 text-sm" aria-live="polite">
              <p className="text-muted-foreground">
                <T>Configuration problems</T>
              </p>
              <ul className="flex list-disc flex-col gap-1 ps-4 text-warning-foreground">
                {snapshot.issues.map((issue) => (
                  <li key={issue} className="whitespace-pre-wrap">
                    {issue}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {snapshot ? <StagePromptPreview snapshot={snapshot} /> : null}
          {environmentId === null || !connected ? (
            <p className="text-sm text-muted-foreground">
              {m(msg`Reconnect ${{ machine }} to view its pipelines.`)}
            </p>
          ) : filesQuery.error ? (
            <p className="text-sm text-warning-foreground">{filesQuery.error}</p>
          ) : fileList === null ? (
            <p className="text-sm text-muted-foreground">
              <T>Loading pipeline files…</T>
            </p>
          ) : fileList.files.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>No pipeline files yet. Create the YAML starter or add files in your editor.</T>
            </p>
          ) : configDir === null ? null : (
            <div className="overflow-hidden rounded-md border border-border">
              {fileList.files.map((file) => (
                <PipelineFileRow
                  key={file.path}
                  environmentId={environmentId}
                  configDir={configDir}
                  root={fileList.root}
                  file={file}
                  expanded={expandedPath === file.path}
                  onToggle={() => setExpandedPath(expandedPath === file.path ? null : file.path)}
                  availableEditors={availableEditors}
                  preferredEditor={preferredEditor}
                  canOpenEditor={canOpenEditor}
                />
              ))}
            </div>
          )}
          {environmentId !== null && connected ? (
            <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
              <Menu>
                <MenuTrigger
                  disabled={copying || !canWrite || otherMachines.length === 0}
                  render={<Button size="sm" variant="outline" />}
                >
                  <T>Copy from…</T>
                </MenuTrigger>
                <MenuPopup align="end">
                  {otherMachines.map((candidate) => (
                    <MenuItem
                      key={candidate.environmentId}
                      onClick={() =>
                        void copyFrom({
                          environmentId: candidate.environmentId,
                          label: candidate.label,
                        })
                      }
                    >
                      {candidate.label}
                    </MenuItem>
                  ))}
                </MenuPopup>
              </Menu>
              <Button
                size="sm"
                variant="outline"
                disabled={copying || otherMachines.length === 0}
                onClick={() => void copyEverywhere()}
              >
                <T>Copy to all connected machines</T>
              </Button>
              {sourceRoot !== null ? (
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!canWrite || copyingToSource}
                      onClick={() => void copyToSourceRun()}
                    >
                      {copyingToSource ? <T>Copying…</T> : <T>Copy to source</T>}
                    </Button>
                  }
                  label={<span className="font-mono text-xs">{sourceRoot}/pipeline-yaml</span>}
                />
              ) : null}
              {copying ? (
                <span className="text-sm text-muted-foreground">
                  <T>Copying…</T>
                </span>
              ) : null}
            </div>
          ) : null}
          {copyReport === null ? null : <CopyReportView report={copyReport} />}
          {connected && fileList !== null && sourceRoot === null ? (
            <p className="text-xs text-muted-foreground">
              <T>
                Copy to source is unavailable: this server was not started from a source checkout.
              </T>
            </p>
          ) : null}
          {copyToSourceReport === null ? null : (
            <div
              className="flex flex-col gap-2 rounded-md border border-border p-3 text-sm"
              aria-live="polite"
            >
              <p className="font-medium">
                <T>Copy to source results</T>
              </p>
              <p className="font-mono text-xs text-muted-foreground">
                {copyToSourceReport.sourceRoot}/pipeline-yaml
              </p>
              {copyToSourceReport.reason !== null ? (
                <p className="text-warning-foreground">{copyToSourceReport.reason}</p>
              ) : null}
              {copyToSourceReport.issues.length > 0 ? (
                <ul className="flex list-disc flex-col gap-1 ps-4 text-warning-foreground">
                  {copyToSourceReport.issues.map((issue) => (
                    <li key={issue} className="whitespace-pre-wrap">
                      {issue}
                    </li>
                  ))}
                </ul>
              ) : null}
              <ul className="flex flex-col gap-1">
                {copyToSourceReport.files.map((file) => (
                  <li key={file.path} className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <span className="font-mono text-xs">{file.path}</span>
                    <CopyToSourceStatusLabel status={file.status} />
                  </li>
                ))}
              </ul>
              {copyToSourceReport.regenerationNeeded ? (
                <p className="text-muted-foreground">
                  {m(
                    msg`Run vp run pipelines:sync in ${{ path: copyToSourceReport.sourceRoot }} to regenerate the defaults, then review git diff pipeline-yaml/ and commit.`,
                  )}
                </p>
              ) : null}
            </div>
          )}
        </div>
      </SettingsSection>
      <PipelineRunsSection
        environmentId={environmentId}
        snapshot={snapshot ?? null}
        connected={connected}
      />
    </SettingsPageContainer>
  );
}

export function PipelinesSettingsPanel() {
  const { environment } = useSettingsScope();
  return <PipelinesSettingsBody key={environment?.environmentId ?? ""} />;
}
