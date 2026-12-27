import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

const KICAD_PLUGIN_ID = "kicad";

const KicadDrcResult = Schema.Struct({
  violations: Schema.Array(Schema.Struct({ severity: Schema.String, description: Schema.String })),
  total: Schema.Number,
});
export type KicadDrcResult = typeof KicadDrcResult.Type;
const decodeDrcResult = Schema.decodeUnknownOption(KicadDrcResult);

/** Reading plugins and invoking one need the same scope, so "enabled" also means DRC may run. */
export function useKicadPlugin(
  environmentId: EnvironmentId,
  needed: boolean,
): "enabled" | "disabled" | "pending" {
  const canManage = useAtomValue(serverEnvironment.pluginsInvoke.permissionAtom(environmentId));
  const plugins = useEnvironmentQuery(
    needed && canManage ? serverEnvironment.plugins({ environmentId, input: {} }) : null,
  );
  if (plugins.data === null) return plugins.isPending ? "pending" : "disabled";
  return plugins.data.plugins.some(
    (plugin) => plugin.manifest.id === KICAD_PLUGIN_ID && plugin.enabled,
  )
    ? "enabled"
    : "disabled";
}

export type KicadDrcState =
  | { readonly status: "idle" | "running" }
  | { readonly status: "failed"; readonly message: string | null }
  | { readonly status: "done"; readonly source: string; readonly result: KicadDrcResult };

export function useKicadDrc(environmentId: EnvironmentId) {
  const messages = useMessages();
  const invoke = useAtomCommand(serverEnvironment.pluginsInvoke, { reportFailure: false });
  const [state, setState] = useState<KicadDrcState>({ status: "idle" });

  const run = async (source: string) => {
    setState({ status: "running" });
    const response = await invoke({
      environmentId,
      input: { pluginId: KICAD_PLUGIN_ID, action: "drc", input: { board: source } },
    });
    if (response._tag !== "Success") {
      setState(
        isAtomCommandInterrupted(response)
          ? { status: "idle" }
          : {
              status: "failed",
              message: thrownErrorMessage(squashAtomCommandFailure(response), messages) ?? null,
            },
      );
      return;
    }
    const result = decodeDrcResult(response.value);
    setState(
      Option.isSome(result)
        ? { status: "done", source, result: result.value }
        : { status: "failed", message: null },
    );
  };

  return { state, run, dismiss: () => setState({ status: "idle" }) };
}
