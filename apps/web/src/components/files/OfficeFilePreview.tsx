import type { OfficePreviewKind } from "@t3tools/shared/filePreview";
import { lazy, Suspense, useState } from "react";

import { FileSurfaceLoading } from "./fileSurfaceChrome";

const OfficeViewer = lazy(() => import("./OfficeViewer"));

export interface OfficeFilePreviewProps {
  readonly src: string;
  readonly name: string;
  readonly kind: OfficePreviewKind;
  readonly sizeBytes?: number;
  readonly isLocalFile?: boolean;
}

export function OfficeFilePreview(props: OfficeFilePreviewProps) {
  const [loadAnyway, setLoadAnyway] = useState(false);
  const allowLargeFile = props.isLocalFile === true || loadAnyway;
  return (
    <Suspense fallback={<FileSurfaceLoading />}>
      <OfficeViewer
        key={JSON.stringify([props.src, props.kind, props.sizeBytes, allowLargeFile])}
        {...props}
        allowLargeFile={allowLargeFile}
        onLoadAnyway={() => setLoadAnyway(true)}
      />
    </Suspense>
  );
}
