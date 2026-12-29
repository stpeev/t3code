import { useGT } from "gt-react";
import { useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { Button } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";
import { ComposerBanner } from "./ComposerBanner";
import { getAutoReadAloudUiSnapshot, subscribeAutoReadAloudUi } from "./readAloudAutoUiState.fork";
import { allowAutoReadAloudAudio, stopAutoReadAloud } from "./useReadAloudAuto.fork";

type ReadAloudAutoBarProps = {
  readonly onRequestComposerFocus: () => void;
};

/**
 * Recovery banner for automatic read-aloud (decisions 12, 16, 20). The live region is portaled out
 * of the banner column: as a column child it takes :last-child from the context meter, which then
 * keeps its negative tuck margin and gets clipped. Visible only while latched; Allow audio resumes
 * from the frontier, Stop/Escape clear work and refocus the composer.
 */
export function ReadAloudAutoBar({ onRequestComposerFocus }: ReadAloudAutoBarProps) {
  const gt = useGT();
  const portalContainer = usePortalContainer();
  const state = useSyncExternalStore(subscribeAutoReadAloudUi, getAutoReadAloudUiSnapshot);
  const stopAndFocusComposer = () => {
    stopAutoReadAloud();
    onRequestComposerFocus();
  };
  const announcement = state.latched
    ? gt`Automatic read-aloud was blocked by the browser. Allow audio to continue from where it stopped.`
    : state.speaking
      ? gt`Automatic read-aloud is reading.`
      : state.enabled
        ? gt`Automatic read-aloud is on.`
        : "";
  return (
    <>
      {createPortal(
        <div className="sr-only" role="status" aria-live="polite">
          {announcement}
        </div>,
        portalContainer ?? document.body,
      )}
      {state.latched ? (
        <ComposerBanner.Attachment>
          <ComposerBanner.Root
            variant="warning"
            onKeyDown={(event) => {
              if (event.key === "Escape") stopAndFocusComposer();
            }}
          >
            <ComposerBanner.Row>
              <ComposerBanner.Content>
                {gt`Automatic read-aloud was blocked by the browser. Allow audio to continue from where it stopped.`}
              </ComposerBanner.Content>
              <ComposerBanner.Actions>
                <Button size="sm" variant="outline" onClick={allowAutoReadAloudAudio}>
                  {gt`Allow audio`}
                </Button>
                <Button size="sm" variant="ghost" onClick={stopAndFocusComposer}>
                  {gt`Stop`}
                </Button>
              </ComposerBanner.Actions>
            </ComposerBanner.Row>
          </ComposerBanner.Root>
        </ComposerBanner.Attachment>
      ) : null}
    </>
  );
}
