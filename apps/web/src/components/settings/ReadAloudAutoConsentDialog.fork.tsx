import { useGT } from "gt-react";
import { useFormattingLocale } from "~/i18n/I18nProvider";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";

type ReadAloudAutoConsentDialogProps = {
  readonly open: boolean;
  readonly providerName: string;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
};

/**
 * Fork-owned hosted-consent dialog (decisions 18-19). Cancel-first focus is set explicitly via
 * autoFocus because ui/dialog defaults to the primary action (ui/dialog.tsx:78-85). Copy discloses
 * unfinished text and additional request costs (decision 2). Existing ReadAloudKeyDialog unchanged.
 */
export function ReadAloudAutoConsentDialog({
  open,
  providerName,
  onCancel,
  onConfirm,
}: ReadAloudAutoConsentDialogProps) {
  const gt = useGT();
  const formattedCount = new Intl.NumberFormat(useFormattingLocale()).format(1000);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{gt`Read replies aloud automatically with ${{ name: providerName }}?`}</DialogTitle>
          <DialogDescription>
            {gt`Automatic read-aloud sends unfinished reply text to ${{ name: providerName }} while answers stream. Each restart makes additional requests (one catalog fetch plus roughly one synthesis request per ${{ count: formattedCount }} spoken characters) that may incur costs.`}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" autoFocus onClick={onCancel}>
            {gt`Cancel`}
          </Button>
          <Button onClick={onConfirm}>{gt`Enable automatic read-aloud`}</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
