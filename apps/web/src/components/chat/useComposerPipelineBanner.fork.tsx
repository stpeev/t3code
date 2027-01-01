import { useAtomValue } from "@effect/atom-react";
import { resolveThreadPipelineProgress } from "@t3tools/client-runtime/pipelines";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  PipelineAutomation,
  PipelineDefinition,
  PipelineStage,
} from "@t3tools/contracts/pipeline";
import { EllipsisIcon, WorkflowIcon } from "lucide-react";
import { useState } from "react";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  isThreadPipelineBusy,
  leaveThreadPipeline,
  setThreadPipelineAutomation,
  stagePipelineAsDraft,
} from "../threadPipelineActions.fork";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { composerFloatingLayerProps } from "./composerEventScope";
import { msg, T, useMessages } from "gt-react";

/**
 * The banner's actions. On phone viewports the stage's next action moves into
 * the menu so the banner stays one row instead of wrapping its actions onto a
 * second row; desktop keeps the inline button exactly as before.
 */
export function PipelineBannerActions(props: {
  readonly pipeline: PipelineDefinition | null;
  readonly stage: PipelineStage | null;
  readonly next: PipelineStage | null;
  readonly canOperate: boolean;
  readonly busy: boolean;
  readonly pending: boolean;
  readonly startBlockedReason: string | null;
  readonly automation: PipelineAutomation;
  readonly isMobileViewport: boolean;
  readonly onRunStage: (target: PipelineStage) => void;
  readonly onLeavePipeline: () => void;
  readonly onToggleAutomation: (target: PipelineAutomation) => void;
}) {
  const {
    pipeline,
    stage,
    next,
    canOperate,
    busy,
    pending,
    startBlockedReason,
    automation,
    isMobileViewport,
    onRunStage,
    onLeavePipeline,
    onToggleAutomation,
  } = props;
  const automationTarget: PipelineAutomation = automation === "auto" ? "manual" : "auto";
  const startButton =
    stage === null ? null : next === null ? (
      <Button
        size="xs"
        variant="outline"
        disabled={!canOperate || pending}
        onClick={onLeavePipeline}
      >
        <T>Finish</T>
      </Button>
    ) : (
      <Button
        size="xs"
        variant="outline"
        disabled={startBlockedReason !== null || pending}
        onClick={() => onRunStage(next)}
      >
        <T>Next: </T>
        {next.name}
      </Button>
    );

  const menu = (
    <Menu>
      <MenuTrigger
        disabled={!canOperate || pending}
        render={<Button size="icon-xs" variant="ghost" aria-label={msg("Pipeline actions")} />}
      >
        <EllipsisIcon />
      </MenuTrigger>
      <MenuPopup {...composerFloatingLayerProps} side="top" align="end" width="content">
        {isMobileViewport && stage !== null && next !== null ? (
          <MenuItem
            disabled={startBlockedReason !== null || pending}
            onClick={() => onRunStage(next)}
          >
            <T>Next: </T>
            {next.name}
            {startBlockedReason !== null ? (
              <MenuItemDetail className="shrink min-w-0 whitespace-normal text-right">
                {startBlockedReason}
              </MenuItemDetail>
            ) : null}
          </MenuItem>
        ) : null}
        {pipeline === null ? null : (
          <MenuSub>
            <MenuSubTrigger disabled={busy}>
              <T>Run another stage</T>
            </MenuSubTrigger>
            <MenuSubPopup {...composerFloatingLayerProps}>
              {pipeline.stages.map((entry, index) => (
                <MenuItem key={entry.id} onClick={() => onRunStage(entry)}>
                  {index + 1}. {entry.name}
                </MenuItem>
              ))}
            </MenuSubPopup>
          </MenuSub>
        )}
        {pipeline === null ? null : (
          <MenuItem
            disabled={!canOperate || pending}
            onClick={() => onToggleAutomation(automationTarget)}
          >
            <T>Automation: </T>
            {automation} <T>(switch to </T>
            {automationTarget}
            <T>)</T>
          </MenuItem>
        )}
        <MenuItem onClick={onLeavePipeline}>
          <T>Leave pipeline</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );

  // Phones: one row only — the next action lives in the menu.
  if (isMobileViewport) return menu;

  return (
    <>
      {startButton !== null && next !== null && startBlockedReason !== null ? (
        <Tooltip>
          <TooltipTrigger render={<span className="inline-flex">{startButton}</span>} />
          <TooltipPopup side="top">{startBlockedReason}</TooltipPopup>
        </Tooltip>
      ) : (
        startButton
      )}
      {menu}
    </>
  );
}

/** The thread's pipeline stage, shown above the composer while the thread is in a pipeline. */
export function useComposerPipelineBanner(
  thread: EnvironmentThreadShell | null,
): ComposerBannerStackItem | null {
  const m = useMessages();
  const isMobileViewport = useMediaQuery("max-sm");
  const environmentId = thread?.environmentId ?? null;
  const snapshot = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.pipelinesLive({ environmentId, input: {} }),
  ).data;
  const canOperate = useAtomValue(
    serverEnvironment.startPipelineStage.permissionAtom(environmentId),
  );
  const [pendingThreadId, setPendingThreadId] = useState<ThreadId | null>(null);

  const progress = thread && snapshot && resolveThreadPipelineProgress(snapshot, thread.id);
  if (!thread || !progress) return null;
  const { pipeline, stage, next, state } = progress;
  const busy = isThreadPipelineBusy(thread);
  const pending = pendingThreadId === thread.id;

  const run = async (request: () => Promise<unknown>) => {
    setPendingThreadId(thread.id);
    await request();
    setPendingThreadId((current) => (current === thread.id ? null : current));
  };
  // The stage's prompt lands in the composer as a draft; the user presses Send.
  const runStage = (target: PipelineStage) =>
    void run(() =>
      pipeline === null
        ? Promise.resolve(false)
        : stagePipelineAsDraft(thread, progress, pipeline, target, m),
    );
  const leavePipeline = () => void run(() => leaveThreadPipeline(thread, m));

  const startBlockedReason = !canOperate
    ? "This connection cannot change threads."
    : thread.source.pendingRuntimeRequest !== null
      ? "Answer the agent's pending request first."
      : busy
        ? "Wait for the current turn to end."
        : null;
  const pipelineName = pipeline?.name ?? state.pipelineId;
  // The thread's own override wins over the pipeline definition's mode.
  const automation = state.automation ?? pipeline?.automation ?? "manual";

  return {
    id: `pipeline:${thread.environmentId}:${thread.id}`,
    variant: stage === null ? "warning" : "default",
    icon: <WorkflowIcon />,
    title: `${pipelineName}: ${stage?.name ?? state.stageId}`,
    description:
      pipeline === null
        ? m(msg("pipelines.yaml no longer has this pipeline."))
        : stage === null
          ? m(msg("pipelines.yaml no longer has this stage."))
          : state.status === "waiting_input"
            ? state.detail === null
              ? m(msg("Waiting"))
              : m(msg`Waiting: ${{ detail: state.detail }}`)
            : m(
                msg`Stage ${{ position: progress.position }} of ${{ total: pipeline.stages.length }}`,
              ),
    actions: (
      <PipelineBannerActions
        pipeline={pipeline}
        stage={stage}
        next={next}
        canOperate={canOperate}
        busy={busy}
        pending={pending}
        startBlockedReason={startBlockedReason}
        automation={automation}
        isMobileViewport={isMobileViewport}
        onRunStage={runStage}
        onLeavePipeline={leavePipeline}
        onToggleAutomation={(target) =>
          void run(() => setThreadPipelineAutomation(thread, target, m))
        }
      />
    ),
  };
}
