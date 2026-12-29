import {
  autoConsentMatches,
  requiresHostedConsent,
  type AutoConsentKey,
} from "@t3tools/client-runtime/read-aloud-auto";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentScope } from "../../state/session";
import {
  useAutoConsent,
  useAutoPreference,
  writeAutoConsent,
} from "../../speech/readAloudAutoStorage.fork";
import { useSpeechReadAloudSettings } from "../../speech/readAloudSettings.fork";
import { Switch } from "../ui/switch";
import { Button } from "../ui/button";
import { ReadAloudAutoConsentDialog } from "./ReadAloudAutoConsentDialog.fork";
import { SettingsInertControl, SettingsRow, SettingsSearchTarget } from "./settingsLayout";

/**
 * Fork settings section for automatic read-aloud (decisions 1, 18-21): default-off switch,
 * provider+environment+mode consent flow, SettingsInertControl disabled reasons, Cancel-first
 * dialog. Consent mismatch surfaces a Review consent action (review code-major 5).
 */
export function ReadAloudAutoSettings() {
  const gt = useGT();
  const settings = useSpeechReadAloudSettings();
  const [enabled, setEnabled] = useAutoPreference();
  const storedConsent = useAutoConsent();
  const [consentOpen, setConsentOpen] = useState(false);
  const canManage = useEnvironmentScope(settings.environmentId, AuthSettingsWriteScope);

  const consentKey: AutoConsentKey = {
    provider: settings.provider,
    environmentId: settings.environmentId,
    mode: "auto",
  };
  const consented = autoConsentMatches(storedConsent, consentKey);
  const hosted = requiresHostedConsent(settings.provider);
  const providerOff = settings.provider === "off";
  const consentMismatch = enabled && hosted && !consented;

  const disabledReason = !canManage
    ? gt`Read-only mode cannot change this device preference.`
    : providerOff
      ? gt`Choose a speech provider above to enable automatic read-aloud.`
      : null;

  const toggle = (next: boolean) => {
    if (!next) {
      setEnabled(false);
      return;
    }
    if (hosted && !consented) {
      // Hosted providers need fresh provider+environment+mode consent before enabling (decision 18).
      setConsentOpen(true);
      return;
    }
    setEnabled(true);
  };

  const control = consentMismatch ? (
    <Button size="sm" variant="outline" onClick={() => setConsentOpen(true)}>
      {gt`Review consent`}
    </Button>
  ) : disabledReason ? (
    <SettingsInertControl reason={disabledReason}>
      <Switch checked={enabled} onCheckedChange={toggle} disabled />
    </SettingsInertControl>
  ) : (
    <Switch checked={enabled} onCheckedChange={toggle} aria-label={gt`Automatic read-aloud`} />
  );

  return (
    <SettingsSearchTarget id="read-aloud-auto">
      <SettingsRow
        title={gt`Automatic read-aloud`}
        description={
          consentMismatch
            ? gt`Consent is needed for this provider and environment before automatic read-aloud can run.`
            : gt`Read fresh answers aloud while they stream, using stable text blocks. Hosted providers require consent and may incur additional request costs.`
        }
        control={control}
      />
      <ReadAloudAutoConsentDialog
        open={consentOpen}
        providerName={settings.provider}
        onCancel={() => setConsentOpen(false)}
        onConfirm={() => {
          writeAutoConsent(consentKey);
          setEnabled(true);
          setConsentOpen(false);
        }}
      />
    </SettingsSearchTarget>
  );
}
