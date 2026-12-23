import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";

import { useOpenInPreferredEditor } from "../editorPreferences";
import { appAtomRegistry, subscribeAtomChanges } from "../rpc/atomRegistry";
import { primaryPipelinesConfigAtom } from "../state/pipelines.fork";
import { primaryServerConfigAtom } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { createPipelinesConfigToastFilter } from "./PipelinesConfigToast.logic.fork";
import { Button } from "./ui/button";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { msg, T, type M, useMessages } from "gt-react";

const SHOWN_ISSUES = 3;

function PipelinesConfigWarning(props: {
  readonly issues: ReadonlyArray<string>;
  readonly environmentId: EnvironmentId;
  readonly configPath: string;
  readonly availableEditors: readonly EditorId[];
}) {
  const m = useMessages();
  const canOpenEditor = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const openInEditor = useOpenInPreferredEditor(props.environmentId, props.availableEditors);
  const hiddenCount = props.issues.length - SHOWN_ISSUES;

  return (
    <>
      <ul className="list-disc ps-4">
        {props.issues.slice(0, SHOWN_ISSUES).map((issue) => (
          <li key={issue} className="whitespace-pre-wrap">
            {issue}
          </li>
        ))}
        {hiddenCount > 0 ? <li>{hiddenCount} more</li> : null}
      </ul>
      <span className="mt-2 flex justify-end">
        <Button
          size="xs"
          variant="outline"
          disabled={!canOpenEditor || props.availableEditors.length === 0}
          onClick={async () => {
            const result = await openInEditor(props.configPath);
            if (result._tag === "Success") return;
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: m(msg("Unable to open pipelines.yaml")),
                description:
                  error instanceof Error ? error.message : m(msg("Unknown error opening file.")),
              }),
            );
          }}
        >
          <T>Open pipelines.yaml</T>
        </Button>
      </span>
    </>
  );
}

/** Toasts the primary server's pipelines.yaml problems as they appear. */
export function startPipelinesConfigToasts(m: M): () => void {
  const filter = createPipelinesConfigToastFilter();
  return subscribeAtomChanges(primaryPipelinesConfigAtom, (config) => {
    const issues = filter(config?.issues ?? null);
    if (config === null || issues === null) return;
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: m(msg("Invalid pipelines configuration")),
        description: (
          <PipelinesConfigWarning
            issues={issues}
            environmentId={config.environmentId}
            configPath={config.configPath}
            availableEditors={appAtomRegistry.get(primaryServerConfigAtom)?.availableEditors ?? []}
          />
        ),
      }),
    );
  });
}
