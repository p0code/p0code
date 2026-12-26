import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { PluginHost } from "../../../plugins/PluginHost.ts";
import { testVmActions, testVmInputs } from "../../../plugins/testVm.ts";
import { assertFullAccess, assertLiveCaller, loadCaller } from "../../threadAccess.ts";
import { method, P0ApiError } from "./api.ts";

const action = <I extends Schema.Codec<unknown, unknown>, O extends Schema.Codec<unknown, unknown>>(
  name: keyof typeof testVmActions,
  input: I,
  output: O,
  doc: string,
) =>
  method("testVm", {
    name,
    doc,
    access: name === "create" || name === "destroy" ? "write" : "read",
    input,
    output,
    run: Effect.fn("p0.testVm")(function* (args) {
      const caller = yield* loadCaller().pipe(
        Effect.tap(assertLiveCaller),
        Effect.tap((c) => assertFullAccess(c, "Test VMs require Full access and Default mode.")),
        Effect.mapError((e) => new P0ApiError({ detail: e.message })),
      );
      if (
        !caller.caller ||
        caller.scope.client ||
        caller.caller.linkOrigin ||
        (caller.scope.runtimeModeCeiling ?? "full-access") !== "full-access"
      )
        return yield* new P0ApiError({
          detail: "Test VMs require a local thread permitted Full access.",
        });
      const host = yield* PluginHost;
      const result = yield* host
        .invoke({
          pluginId: "test-vms",
          action: name,
          input: Object.assign({}, args, { threadId: caller.caller.id }),
        })
        .pipe(Effect.mapError((e) => new P0ApiError({ detail: e.message })));
      return yield* Schema.decodeUnknownEffect(output)(result).pipe(
        Effect.mapError(() => new P0ApiError({ detail: "Invalid test VM response." })),
      );
    }),
  });

const empty = Schema.Struct({});
export const testVmNamespace = {
  name: "testVm",
  doc: "Disposable remote test VMs on Hetzner Cloud. One paid Linux server at a time. Local Full access threads only.",
  methods: [
    action(
      "options",
      empty,
      testVmActions.options.output,
      "Read the configured image, size, region, lifetime and daily limit.",
    ),
    action(
      "create",
      testVmInputs.create,
      testVmActions.create.output,
      "Create only with explicit user approval of charges. Check status after errors. Never retry blindly.",
    ),
    action(
      "status",
      empty,
      testVmActions.status.output,
      "Check your thread's VM. Once running, verify its SSH host key with the owner before connecting as root with the configured key.",
    ),
    action(
      "destroy",
      testVmInputs.destroy,
      testVmActions.destroy.output,
      "Permanently delete your disposable VM when finished. Save results first and check status until absent.",
    ),
  ],
};
