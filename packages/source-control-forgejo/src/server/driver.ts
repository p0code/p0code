import {
  defineSourceControlDriver,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as GitNetworkCredentials from "@t3tools/source-control-core/server/GitNetworkCredentials";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { definition } from "../shared/definition.ts";

import * as ForgejoCli from "./ForgejoCli.ts";
import * as ForgejoIssueTracker from "./ForgejoIssueTracker.ts";
import * as ForgejoPullRequestProvider from "./ForgejoPullRequestProvider.ts";
import * as ForgejoSourceControlProvider from "./ForgejoSourceControlProvider.ts";

const services = ForgejoCli.layer;

const makeInstance = Effect.gen(function* () {
  const network = yield* Effect.serviceOption(GitNetworkCredentials.GitNetworkCredentials);
  return yield* withOwnServices(
    Effect.gen(function* () {
      const { gitAuthorization } = yield* ForgejoCli.ForgejoCli;
      if (Option.isSome(network) && gitAuthorization)
        yield* network.value.register(definition.kind, (url) =>
          gitAuthorization(url).pipe(
            Effect.mapError(
              (cause) => new GitNetworkCredentials.GitNetworkCredentialError({ cause }),
            ),
          ),
        );
      return yield* Effect.all({
        sourceControl: ForgejoSourceControlProvider.make,
        discovery: ForgejoSourceControlProvider.makeDiscovery,
        pullRequests: ForgejoPullRequestProvider.make,
        issues: ForgejoIssueTracker.make,
      });
    }),
    services,
  );
});

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: makeInstance,
});
