/**
 * The two AI-hosted page providers. They publish a project's static output by starting an agent
 * on the matching provider in a thread of its own and asking it for the public URL, so there is
 * nothing to sign in to here: the provider instance is the credential. A linked account names its
 * instance in `teamId`; accounts linked before that use the first instance that can take it.
 */
import {
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  defaultInstanceIdForDriver,
  type ServerProvider,
  isProviderAvailable,
} from "@t3tools/contracts";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

export type AgentPublishId = "claude-artifacts" | "chatgpt-sites";

export interface AgentPublishSpec {
  readonly id: AgentPublishId;
  readonly label: string;
  readonly icon: string;
  readonly description: string;
  readonly linkHint: string;
  readonly driver: ProviderDriverKind;
  readonly providerName: string;
  /** What the agent is asked to do, in one sentence that names the publishing tool. */
  readonly publish: string;
}

export const AGENT_PUBLISH_PROVIDERS: ReadonlyArray<AgentPublishSpec> = [
  {
    id: "claude-artifacts",
    label: "Claude Artifacts",
    icon: "claude",
    description: "Publishes a static site through a Claude agent and records its URL.",
    linkHint:
      "Pick the Claude account that publishes. It hosts plain web pages only, such as a built React or Vite site: no server code or database.",
    driver: ProviderDriverKind.make("claudeAgent"),
    providerName: "Claude",
    publish: "publish it with your Artifacts publishing tool",
  },
  {
    id: "chatgpt-sites",
    label: "ChatGPT sites",
    icon: "openai",
    description: "Publishes a static site through a Codex agent and records its URL.",
    linkHint:
      "Pick the Codex (ChatGPT) account that publishes. It hosts plain web pages only, such as a built React or Vite site: no server code or database.",
    driver: ProviderDriverKind.make("codex"),
    providerName: "Codex",
    publish: "publish it as a ChatGPT site with your publishing tool",
  },
];

export interface PublishAgent {
  readonly provider: ServerProvider;
  readonly model: string;
}

export type PublishAgentChoice =
  | { readonly ok: true; readonly agent: PublishAgent }
  | { readonly ok: false; readonly reason: string; readonly kind?: "usage-limit" };

const humanizeSlug = (slug: string): string =>
  slug
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());

/**
 * The name a publish account shows. Mirrors the client's provider-instance display names, so an
 * unnamed extra account reads as its humanized instance id ("Claude Denny") instead of colliding
 * with the default account's "Claude".
 */
const baseInstanceName = (spec: AgentPublishSpec, provider: ServerProvider): string => {
  const kindLabel = PROVIDER_DISPLAY_NAMES[provider.driver] ?? spec.providerName;
  const trimmed = provider.displayName?.trim();
  if (trimmed !== undefined && trimmed.length > 0 && trimmed !== kindLabel) return trimmed;
  if (provider.instanceId !== defaultInstanceIdForDriver(provider.driver)) {
    const humanized = humanizeSlug(provider.instanceId);
    if (humanized.length > 0) return humanized;
  }
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : kindLabel;
};

/**
 * With siblings, two instances the person gave the same name still read apart: the stored label
 * gains the humanized instance id, as the picker badge does.
 */
export const publishInstanceName = (
  spec: AgentPublishSpec,
  provider: ServerProvider,
  siblings?: ReadonlyArray<ServerProvider>,
): string => {
  const base = baseInstanceName(spec, provider);
  if (siblings === undefined) return base;
  const collisions = siblings.filter(
    (candidate) =>
      candidate.driver === provider.driver && baseInstanceName(spec, candidate) === base,
  );
  if (collisions.length <= 1) return base;
  const suffix = humanizeSlug(provider.instanceId);
  return `${base} (${suffix.length > 0 && suffix !== base ? suffix : provider.instanceId})`;
};

const instanceName = publishInstanceName;

/** Why this instance cannot take a publish now, or the agent it would run. */
const checkInstance = (
  spec: AgentPublishSpec,
  provider: ServerProvider,
  now: number,
  siblings?: ReadonlyArray<ServerProvider>,
): PublishAgentChoice => {
  const name = instanceName(spec, provider, siblings);
  if (!provider.enabled) {
    return { ok: false, reason: `Turn on ${name} in Settings → Providers.` };
  }
  if (!provider.installed) {
    return { ok: false, reason: `Install ${name} in Settings → Providers.` };
  }
  if (!isProviderAvailable(provider)) {
    return {
      ok: false,
      reason: provider.unavailableReason
        ? `${name}: ${provider.unavailableReason}`
        : `${name} is unavailable. Check Settings → Providers.`,
    };
  }
  if (provider.auth.status !== "authenticated") {
    return {
      ok: false,
      reason: `${name} is set up but not signed in. Sign in under Settings → Providers.`,
    };
  }
  const window = exhaustedUsageWindow(provider, now);
  if (window !== undefined) {
    const reset = window.resetsAt;
    return {
      ok: false,
      kind: "usage-limit",
      reason: reset
        ? `${name} has reached its usage limit. It refills at ${reset}.`
        : `${name} has reached its usage limit.`,
    };
  }
  const model = provider.models.find((candidate) => candidate.isDefault) ?? provider.models[0];
  if (model === undefined) {
    return { ok: false, reason: `${name} has no model to publish with.` };
  }
  return { ok: true, agent: { provider, model: model.slug } };
};

/**
 * Picks the account a publish runs on: `instanceId` when the linked account names one, otherwise
 * the first configured instance of `spec.driver` that can take it. The reason names the next
 * step, not just the failure.
 */
export const pickPublishAgent = (input: {
  readonly spec: AgentPublishSpec;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly now: number;
  readonly instanceId?: string | undefined;
}): PublishAgentChoice => {
  const { spec, providers, now, instanceId } = input;
  const candidates = providers.filter((provider) => provider.driver === spec.driver);
  if (instanceId !== undefined) {
    const pinned = candidates.find((provider) => provider.instanceId === instanceId);
    return pinned === undefined
      ? {
          ok: false,
          reason: `The ${spec.providerName} account this was linked with is no longer set up. Reconnect this deploy account in Deploy settings with another publishing account.`,
        }
      : checkInstance(spec, pinned, now, candidates);
  }
  if (candidates.length === 0) {
    return {
      ok: false,
      reason: `No ${spec.providerName} provider is set up. Add one in Settings → Providers.`,
    };
  }
  if (!candidates.some((provider) => provider.enabled)) {
    return { ok: false, reason: `Turn on ${spec.providerName} in Settings → Providers.` };
  }
  if (!candidates.some((provider) => provider.enabled && provider.installed)) {
    return { ok: false, reason: `Install ${spec.providerName} in Settings → Providers.` };
  }
  let unavailable: PublishAgentChoice | undefined;
  for (const provider of candidates) {
    if (!provider.enabled || !provider.installed) continue;
    const choice = checkInstance(spec, provider, now, candidates);
    if (choice.ok) return choice;
    // Another instance may still have room; remember why this one cannot take the publish.
    if (unavailable === undefined || choice.kind === "usage-limit") unavailable = choice;
  }
  return unavailable ?? { ok: false, reason: `${spec.providerName} is unavailable.` };
};

/** The availability line shown on the provider card; null means it can be used now. */
export const publishAvailability = (input: {
  readonly spec: AgentPublishSpec;
  readonly providers: ReadonlyArray<ServerProvider>;
}): Effect.Effect<string | null> =>
  DateTime.now.pipe(
    Effect.map((now) => {
      const choice = pickPublishAgent({
        spec: input.spec,
        providers: input.providers,
        now: DateTime.toEpochMillis(now),
      });
      return choice.ok ? null : choice.reason;
    }),
  );
