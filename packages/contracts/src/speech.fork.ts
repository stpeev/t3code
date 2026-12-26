/** Fork-added cloud speech providers, spread into the upstream literals and labels. */
export const FORK_CLOUD_SPEECH_PROVIDERS = ["mistral"] as const;

export const FORK_CLOUD_SPEECH_LABELS = {
  mistral: "Mistral Voice Transcribe",
} as const;

export const FORK_CLOUD_SPEECH_PROVIDER_NAMES = {
  mistral: "Mistral AI",
} as const;
