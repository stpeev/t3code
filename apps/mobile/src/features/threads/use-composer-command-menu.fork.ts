import type { ServerProvider } from "@t3tools/contracts/server";
import { rankComposerModelMentions } from "@t3tools/client-runtime/composer-model-mentions";
import { foldSearchText } from "@t3tools/shared/path";
import { USAGE_LIMITS_COMMAND } from "@t3tools/shared/usageLimits";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import type { ModelOption } from "../../lib/modelOptions";
import type { ComposerCommandItem } from "./ComposerCommandPopover";

export const CONTEXT_USAGE_COMMAND = {
  name: "context-usage",
} as const;

export function isContextUsageCommand(prompt: string): boolean {
  return prompt.trim().toLowerCase() === `/${CONTEXT_USAGE_COMMAND.name}`;
}

export function buildComposerSlashCommandItems(
  input: {
    readonly query: string;
    readonly atMessageStart: boolean;
    readonly hasThread: boolean;
    readonly hasCompactableConversation?: boolean;
    readonly offersUsageLimits?: boolean;
    /** T3's `/clear` replaces the provider's, which would clear a session T3 still treats as live. */
    readonly offersFreshSession?: boolean;
    readonly offersFork?: boolean;
    readonly offersSideChat?: boolean;
    readonly offersSecret?: boolean;
    readonly offersWrapped?: boolean;
    /** Whether the composer can show /context-usage; only threads have usage to report. */
    readonly offersContextUsage?: boolean;
    readonly selectedProviderStatus: Pick<ServerProvider, "driver" | "slashCommands"> | null;
  },
  resolve: MessageResolver = mSource,
): ComposerCommandItem[] {
  const query = foldSearchText(input.query);
  const builtIn = [
    {
      id: "cmd:model",
      type: "slash-command",
      command: "model",
      label: "/model",
      description: resolve(msg("Switch model")),
    },
    {
      id: "cmd:context-usage",
      type: "slash-command",
      command: CONTEXT_USAGE_COMMAND.name,
      label: `/${CONTEXT_USAGE_COMMAND.name}`,
      description: resolve(msg("Show context usage")),
    },
  ] satisfies ComposerCommandItem[];
  const items: ComposerCommandItem[] = builtIn.filter((item) => {
    if (item.command === CONTEXT_USAGE_COMMAND.name) {
      return input.offersContextUsage === true && foldSearchText(item.command).includes(query);
    }
    return "model".includes(query);
  });

  if (input.offersWrapped && "wrapped".includes(query)) {
    items.push({
      id: "cmd:wrapped",
      type: "slash-command",
      command: "wrapped",
      label: "/wrapped",
      description: resolve(msg("Open your T3 Code Wrapped 2026")),
    });
  }

  if (input.offersSecret && "secret".includes(query)) {
    items.push({
      id: "cmd:secret",
      type: "slash-command",
      command: "secret",
      label: "/secret",
      description: resolve(msg("Add a key or password, kept out of chat")),
    });
  }

  // Only the model picker, /wrapped, /secret, and /context-usage work inside a message.
  if (!input.atMessageStart) return items;
  if (input.offersSideChat) {
    for (const [command, description] of [
      ["side", resolve(msg("Ask a side question in a new side chat"))],
      ["btw", resolve(msg("Same as /side"))],
    ] as const) {
      if (!command.includes(query)) continue;
      items.push({
        id: `cmd:${command}`,
        type: "slash-command",
        command,
        label: `/${command}`,
        description,
      });
    }
  }
  if (input.offersFork && "fork".includes(query)) {
    items.push({
      id: "cmd:fork",
      type: "slash-command",
      command: "fork",
      label: "/fork",
      description: resolve(msg("Fork from the last response")),
    });
  }
  if (input.offersFreshSession && "clear".includes(query)) {
    items.push({
      id: "cmd:clear",
      type: "slash-command",
      command: "clear",
      label: "/clear",
      description: resolve(msg("Start a fresh session")),
    });
  }
  for (const command of input.selectedProviderStatus?.slashCommands ?? []) {
    if (!foldSearchText(command.name).includes(query)) continue;
    if (command.name.toLowerCase() === "fork") continue;
    if (command.name === "clear" && input.offersFreshSession) continue;
    if (command.name === "compact" && !input.hasCompactableConversation) continue;
    if (command.name === USAGE_LIMITS_COMMAND.name && input.offersUsageLimits && !input.hasThread) {
      continue;
    }
    if (
      !input.hasThread &&
      input.selectedProviderStatus?.driver === "codex" &&
      command.name === "feedback"
    ) {
      continue;
    }
    items.push({
      id: `pcmd:${command.name}`,
      type: "provider-slash-command",
      command,
      label: `/${command.name}`,
      description: command.description ?? "",
    });
  }
  return items;
}

export function buildComposerModelItems(
  modelOptions: ReadonlyArray<ModelOption>,
  query: string,
  providers: ReadonlyArray<ServerProvider>,
): ComposerCommandItem[] {
  // The picker retains saved selections even when their provider is no longer usable.
  const readyProviderIds = new Set(
    providers
      .filter(
        (provider) =>
          provider.installed &&
          provider.status === "ready" &&
          provider.auth.status !== "unauthenticated" &&
          provider.availability !== "unavailable",
      )
      .map((provider) => provider.instanceId),
  );
  return rankComposerModelMentions(
    modelOptions.filter(
      (option) =>
        readyProviderIds.has(option.selection.instanceId) &&
        !option.isUnavailable &&
        !option.isHidden &&
        !option.isLegacy,
    ),
    query,
    (option) => ({
      name: option.label,
      slug: option.slug,
      ...(option.subtitle ? { subProvider: option.subtitle } : {}),
      driverKind: option.providerDriver,
      providerDisplayName: option.providerLabel,
    }),
  ).map(({ candidate: option, searchText }) => ({
    id: `model:${option.key}`,
    type: "model",
    option,
    label: option.label,
    description: option.subtitle
      ? `${option.providerLabel} · ${option.subtitle}`
      : option.providerLabel,
    modelSearchText: searchText,
  }));
}
