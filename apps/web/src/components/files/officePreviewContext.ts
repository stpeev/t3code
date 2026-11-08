import { createContext, type ReactNode } from "react";

import type { OfficeFilePreviewProps } from "./OfficeFilePreview";

/**
 * Optional renderer for hosts that provide their own Office document surface. The default lazy
 * viewer remains unchanged; this keeps document decoding out of hosts that only coordinate URL
 * lifetime and revision behavior.
 */
export const OfficeFilePreviewOverrideContext = createContext<
  ((props: OfficeFilePreviewProps) => ReactNode) | null
>(null);
