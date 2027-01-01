import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isPipelineRunLive,
  isPipelineRunPaused,
  pipelineRunCycleLabel,
  pipelineRunPipelineName,
  pipelineRunStatusLabel,
  pipelineRunTotalsLabel,
  pipelineRunWaitingLabel,
} from "@t3tools/client-runtime/pipelines";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  PipelineDefinition,
  PipelineRunCycle,
  PipelineRunState,
  PipelinesSnapshot,
} from "@t3tools/contracts/pipeline";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, type M, useMessages } from "gt-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsSection } from "./settingsLayout";

function CycleOutcomeLabel(props: { readonly outcome: PipelineRunCycle["outcome"] }) {
  switch (props.outcome) {
    case "verified":
      return <T>verified</T>;
    case "rejected":
      return <T>rejected</T>;
    case "failed":
      return <T>failed</T>;
    case "stopped":
      return <T>stopped</T>;
  }
}

function PipelineRunRow(props: {
  readonly run: PipelineRunState;
  readonly pipelines: ReadonlyArray<PipelineDefinition>;
  readonly environmentId: EnvironmentId;
  readonly m: M;
}) {
  const { run, pipelines, environmentId, m } = props;
  const navigate = useNavigate();
  const [confirmStop, setConfirmStop] = useState(false);
  const [busy, setBusy] = useState(false);
  const stop = useAtomCommand(serverEnvironment.stopPipelineRun, { reportFailure: false });
  const resume = useAtomCommand(serverEnvironment.resumePipelineRun, { reportFailure: false });
  const canStop = useAtomValue(serverEnvironment.stopPipelineRun.permissionAtom(environmentId));
  const canResume = useAtomValue(serverEnvironment.resumePipelineRun.permissionAtom(environmentId));

  const openThread = (threadId: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
  };

  const reportFailure = (title: string, result: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: result instanceof Error ? result.message : m(msg("An error occurred.")),
      }),
    );
  };

  const stopRun = async () => {
    if (busy) return;
    setBusy(true);
    const result = await stop({
      environmentId,
      input: { runId: run.runId, reason: m(msg("Stopped from Settings")) },
    });
    setBusy(false);
    setConfirmStop(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      reportFailure(m(msg("Could not stop the run")), squashAtomCommandFailure(result));
    }
  };

  const resumeRun = async () => {
    if (busy) return;
    setBusy(true);
    const result = await resume({ environmentId, input: { runId: run.runId } });
    setBusy(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      reportFailure(m(msg("Could not resume the run")), squashAtomCommandFailure(result));
    }
  };

  const waiting = run.waiting;
  return (
    <li className="flex flex-col gap-1.5 rounded-md border border-border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">{pipelineRunPipelineName(run, pipelines)}</span>
        <Badge variant="secondary" size="sm">
          {pipelineRunStatusLabel(run.status, m)}
        </Badge>
        <span className="text-xs text-muted-foreground">{pipelineRunCycleLabel(run, m)}</span>
        <span className="text-xs text-muted-foreground">{pipelineRunTotalsLabel(run, m)}</span>
      </div>
      {waiting !== null ? (
        <p className="text-xs text-muted-foreground">
          {pipelineRunWaitingLabel(waiting.kind, m)}: {waiting.detail}
        </p>
      ) : null}
      {run.holdUntil !== null ? (
        <p className="text-xs text-muted-foreground">
          {m(msg`Resumes at ${{ at: run.holdUntil }}`)}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <InlineButton onClick={() => openThread(run.ownerThreadId)}>{m(msg("Owner"))}</InlineButton>
        {run.workerThreadId !== null ? (
          <InlineButton onClick={() => openThread(run.workerThreadId ?? run.ownerThreadId)}>
            {m(msg("Worker"))}
          </InlineButton>
        ) : null}
        {run.verifierThreadId !== null ? (
          <InlineButton onClick={() => openThread(run.verifierThreadId ?? run.ownerThreadId)}>
            {m(msg("Verifier"))}
          </InlineButton>
        ) : null}
      </div>
      {run.history.length > 0 ? (
        <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
          {run.history.slice(-5).map((cycle) => (
            <li key={cycle.cycle} className="flex flex-wrap items-baseline gap-x-2">
              <span>{m(msg`Cycle ${{ cycle: cycle.cycle }}`)}</span>
              <CycleOutcomeLabel outcome={cycle.outcome} />
              {cycle.detail === undefined ? null : <span>{cycle.detail}</span>}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex gap-2">
        {isPipelineRunLive(run) ? (
          <Button
            size="xs"
            variant="outline"
            disabled={!canStop || busy}
            onClick={() => setConfirmStop(true)}
          >
            <T>Stop</T>
          </Button>
        ) : null}
        {isPipelineRunPaused(run) ? (
          <Button
            size="xs"
            variant="outline"
            disabled={!canResume || busy}
            onClick={() => void resumeRun()}
          >
            <T>Resume</T>
          </Button>
        ) : null}
      </div>
      <AlertDialog
        open={confirmStop}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirmStop(false);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{m(msg`Stop this loop run?`)}</AlertDialogTitle>
            <AlertDialogDescription>
              {m(
                msg`Stop interrupts the worker or verifier turn in flight and ends the run. This cannot be undone.`,
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose disabled={busy} render={<Button variant="outline" disabled={busy} />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant="destructive" disabled={busy} onClick={() => void stopRun()}>
              <T>Stop run</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </li>
  );
}

export function PipelineRunsSection(props: {
  readonly environmentId: EnvironmentId | null;
  readonly snapshot: PipelinesSnapshot | null;
  readonly connected: boolean;
}) {
  const { environmentId, snapshot, connected } = props;
  const m = useMessages();
  if (environmentId === null || snapshot === null || !connected || snapshot.runs.length === 0) {
    return null;
  }
  return (
    <SettingsSection title={msg("Loop runs")}>
      <div className="flex flex-col gap-3 px-4 py-3">
        <p className="text-xs text-muted-foreground">
          <T>
            Loop runs repeat a pipeline and verify each cycle in a fresh sub-agent of the worker.
            Stop ends a live run; Resume continues one paused after five rejections.
          </T>
        </p>
        <ul className="flex flex-col gap-2">
          {[...snapshot.runs].reverse().map((run) => (
            <PipelineRunRow
              key={run.runId}
              run={run}
              pipelines={snapshot.pipelines}
              environmentId={environmentId}
              m={m}
            />
          ))}
        </ul>
      </div>
    </SettingsSection>
  );
}
