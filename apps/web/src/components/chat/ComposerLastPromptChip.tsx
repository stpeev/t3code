import { useGT } from "gt-react";
import { QuoteIcon } from "lucide-react";

import { ComposerControl, ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const PREVIEW_MAX_CHARS = 40;

/** One line, short enough that the footer's width measurement reads the chip as a normal block. */
function previewText(text: string): string {
  const single = text.trim().replace(/\s+/g, " ");
  if (single.length <= PREVIEW_MAX_CHARS) return single;
  const cut = single.slice(0, PREVIEW_MAX_CHARS - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > PREVIEW_MAX_CHARS / 2 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/**
 * Names the newest prompt in the thread and takes the timeline back to it. Rendered as a footer
 * block, so a narrow composer drops it before the permissions chip.
 */
export function ComposerLastPromptChip(props: {
  message: { readonly id: string; readonly text: string };
  size: ComposerControlSize;
  onReveal: () => void;
}) {
  const gt = useGT();
  const preview = previewText(props.message.text);
  return (
    <SharedTooltipTrigger
      render={
        <ComposerControl
          size={props.size}
          aria-label={gt`Scroll to your last prompt`}
          onClick={props.onReveal}
        />
      }
      label={
        <span className="line-clamp-2 max-w-80 whitespace-pre-wrap text-left">
          {props.message.text}
        </span>
      }
    >
      <ComposerControlIcon icon={QuoteIcon} size={props.size} />
      <span data-composer-control-label className="truncate">
        {preview}
      </span>
    </SharedTooltipTrigger>
  );
}
