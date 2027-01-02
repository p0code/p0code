import { instaboxNamespace } from "./instabox.ts";
import { sandboxNamespace } from "./codeSandbox.ts";
import { kicadNamespace } from "./kicad.ts";
import { regionsNamespace } from "./regions.ts";
import { testVmNamespace } from "./testVm.ts";
import { proxmoxNamespace } from "./proxmox.ts";
import type { PluginHost } from "../../../plugins/PluginHost.ts";
import type { P0Namespace } from "./api.ts";
import { pluginsNamespace, type PluginsServices } from "./plugins.ts";
import { tunnelsNamespace, type TunnelsServices } from "./tunnels.ts";
import { usageNamespace, type UsageServices } from "./usage.ts";

/** Add a namespace here to give agents more of p0code through `p0_code`. */
export const P0_NAMESPACES: ReadonlyArray<P0Namespace<P0Services>> = [
  usageNamespace,
  tunnelsNamespace,
  pluginsNamespace,
  proxmoxNamespace,
  testVmNamespace,
  regionsNamespace,
  kicadNamespace,
  sandboxNamespace,
  instaboxNamespace,
];

/** The services the namespaces' methods use; `p0_code` declares them as its dependencies. */
export type P0Services = UsageServices | TunnelsServices | PluginsServices | PluginHost;
