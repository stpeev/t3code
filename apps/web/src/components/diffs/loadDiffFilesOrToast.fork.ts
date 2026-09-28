import type { FileDiffContentsLoader, FileDiffMetadata } from "@pierre/diffs";
import { msg, type M } from "gt-react";

import { toastManager } from "../ui/toast";

// Outside the component: React Compiler can't compile a throw inside try.
export async function loadDiffFilesOrToast(
  load: FileDiffContentsLoader | undefined,
  fileDiff: FileDiffMetadata,
  messages: M,
) {
  // The diff library only logs a failed load, so without this the expand click does nothing.
  try {
    if (!load) throw new Error("Diff file contents are unavailable for this selection.");
    return await load(fileDiff);
  } catch (error) {
    toastManager.add({
      type: "error",
      title: messages(msg("Couldn't expand unchanged lines")),
      description:
        error instanceof Error && "detail" in error && typeof error.detail === "string"
          ? error.detail
          : error instanceof Error
            ? error.message
            : messages(msg("An error occurred.")),
    });
    throw error;
  }
}
