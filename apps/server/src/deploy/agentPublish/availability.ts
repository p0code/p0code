/**
 * The two AI-hosted page providers. They publish a project's static output by starting an agent
 * on the matching provider in a thread of its own and asking it for the public URL, so there is
 * nothing to sign in to here: the provider instance is the credential.
 */
import { ProviderDriverKind, type ServerProvider, isProviderAvailable } from "@t3tools/contracts";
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
    icon: "sparkles",
    description: "Publishes a static site through a Claude agent and records its URL.",
    linkHint: "Uses your configured Claude account; static sites only.",
    driver: ProviderDriverKind.make("claudeAgent"),
    providerName: "Claude",
    publish: "publish it with your Artifacts publishing tool",
  },
  {
    id: "chatgpt-sites",
    label: "ChatGPT sites",
    icon: "sparkles",
    description: "Publishes a static site through a Codex agent and records its URL.",
    linkHint: "Uses your configured Codex (ChatGPT) account; static sites only.",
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
  | { readonly ok: false; readonly reason: string };

/**
 * Picks the account a publish would run on: the first configured instance of `spec.driver` whose
 * usage windows are not exhausted. The reason names the next step, not just the failure.
 */
export const pickPublishAgent = (input: {
  readonly spec: AgentPublishSpec;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly now: number;
}): PublishAgentChoice => {
  const { spec, providers, now } = input;
  const candidates = providers.filter((provider) => provider.driver === spec.driver);
  if (candidates.length === 0) {
    return {
      ok: false,
      reason: `No ${spec.providerName} provider is set up. Add one in Settings → Providers.`,
    };
  }
  const enabled = candidates.filter((provider) => provider.enabled);
  if (enabled.length === 0) {
    return {
      ok: false,
      reason: `Turn on ${spec.providerName} in Settings → Providers.`,
    };
  }
  const installed = enabled.filter((provider) => provider.installed);
  if (installed.length === 0) {
    return {
      ok: false,
      reason: `Install ${spec.providerName} in Settings → Providers.`,
    };
  }
  let exhausted: string | null = null;
  for (const provider of installed) {
    if (!isProviderAvailable(provider)) {
      continue;
    }
    if (provider.auth.status !== "authenticated") {
      continue;
    }
    const window = exhaustedUsageWindow(provider, now);
    if (window !== undefined) {
      // Another instance may still have room; remember why this one cannot take the publish.
      const reset = window.resetsAt;
      exhausted ??= reset
        ? `${spec.providerName} has reached its usage limit. It refills at ${reset}.`
        : `${spec.providerName} has reached its usage limit.`;
      continue;
    }
    const model = provider.models.find((candidate) => candidate.isDefault) ?? provider.models[0];
    if (model === undefined) {
      continue;
    }
    return { ok: true, agent: { provider, model: model.slug } };
  }
  return {
    ok: false,
    reason:
      exhausted ??
      `${spec.providerName} is set up but not signed in. Sign in under Settings → Providers.`,
  };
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
