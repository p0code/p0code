import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { PluginHost } from "../../../plugins/PluginHost.ts";
import { lxcActions } from "../../../plugins/proxmox.ts";
import { boxInputs } from "../../../plugins/proxmoxBoxes.ts";
import { assertFullAccess, assertLiveCaller, loadCaller } from "../../threadAccess.ts";
import { method, P0ApiError } from "./api.ts";

const action = <I extends Schema.Codec<unknown, unknown>, O extends Schema.Codec<unknown, unknown>>(
  name: keyof typeof lxcActions,
  schemas: { input: I; output: O },
  doc: string,
) => {
  const decode = Schema.decodeUnknownEffect(schemas.output);
  return method("proxmox", {
    name,
    doc,
    access: name === "create" || name in boxInputs ? "write" : "read",
    ...schemas,
    run: Effect.fn("p0.proxmox")(function* (input) {
      const caller = yield* loadCaller().pipe(
        Effect.tap(assertLiveCaller),
        Effect.tap((c) => assertFullAccess(c, "Proxmox requires Full access and Default mode.")),
        Effect.mapError((e) => new P0ApiError({ detail: e.message })),
      );
      if (
        !caller.caller ||
        caller.scope.client ||
        caller.caller.linkOrigin ||
        (caller.scope.runtimeModeCeiling ?? "full-access") !== "full-access"
      )
        return yield* new P0ApiError({
          detail: "Proxmox requires a local thread permitted Full access.",
        });
      const host = yield* PluginHost;
      const result = yield* host
        .invoke({
          pluginId: "proxmox-lxc",
          action: name,
          input:
            name in boxInputs ? Object.assign({}, input, { threadId: caller.caller.id }) : input,
        })
        .pipe(Effect.mapError((e) => new P0ApiError({ detail: e.message })));
      return yield* decode(result).pipe(
        Effect.mapError(() => new P0ApiError({ detail: "Invalid Proxmox plugin response." })),
      );
    }),
  });
};
export const proxmoxNamespace = {
  name: "proxmox",
  doc: "Proxmox LXC and test VM plugin. Full-access local threads only.",
  methods: [
    action(
      "options",
      lxcActions.options,
      "Configured deployment IDs, fixed limits and optional disposable test box capacity and lifetime.",
    ),
    action(
      "create",
      lxcActions.create,
      "Create and boot an unprivileged Debian or Alpine LXC in an unused slot. Returns a task. Never retry blindly.",
    ),
    action(
      "progress",
      lxcActions.progress,
      "Check the creation task. Wait for stopped with exit OK.",
    ),
    action("status", lxcActions.status, "Read the container state and DHCP IPv4 addresses."),
    action(
      "createBox",
      { ...lxcActions.createBox, input: boxInputs.createBox },
      'Lease one temporary test LXC per thread or pass kind: "vm" with os: "debian" for a configured test VM. Check boxStatus after timeouts. Never retry blindly.',
    ),
    action(
      "boxStatus",
      { ...lxcActions.boxStatus, input: boxInputs.boxStatus },
      "Check your test box. Poll until ready, verify the SSH host key and use the configured test key. After deletion, poll until absent.",
    ),
    action(
      "destroyBox",
      { ...lxcActions.destroyBox, input: boxInputs.destroyBox },
      "Permanently delete only this thread's temporary test box. Save results first. Pass the leaseId from boxStatus.",
    ),
  ],
};
