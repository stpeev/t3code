import { createContext, type ReactNode } from "react";

import type { FileBrowserPanelProps } from "./FileBrowserPanel";

/**
 * Optional host renderer for the workspace tree. The default remains the full file browser; a
 * host that only coordinates the selected-file refresh can supply its own tree surface.
 */
export const FileBrowserPanelOverrideContext = createContext<
  ((props: FileBrowserPanelProps) => ReactNode) | null
>(null);
