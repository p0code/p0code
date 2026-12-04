import type { PluginCapability } from "@t3tools/contracts";
import { msg } from "gt-react";

export const pluginCapabilityCopy = {
  "usage:read": msg(
    "Can read your token and cost totals for every agent, one row per day, provider and model. Never prompts, paths or titles.",
  ),
  "data:backup": msg(
    "Can read a copy of all your chats, attachments and settings, and propose replacing them with a backup.",
  ),
  "orchestration:read-activity": msg(
    "Can read which agents are active, their thread and project titles, and when they need your attention.",
  ),
  "auth:issue-device-credentials": msg(
    "Can pair devices that stay signed in until you disable the plugin.",
  ),
  "process:spawn": msg(
    "Can run helper programs on the server with access to its files and credentials.",
  ),
  "network:outbound": msg("Can connect to external services and send data from the server."),
  "http:routes": msg(
    "Can expose declared web endpoints without requiring a signed-in session while enabled.",
  ),
  "agent:instructions": msg("Can add instructions to every agent turn while enabled."),
  "deploy:provider": msg(
    "Can deploy your projects to its service when you or an approved thread ask, using an account you link in Settings → Deploy.",
  ),
  "usage:limit-source": msg("Can show quota and balance readings beside your usage limits."),
} satisfies Record<PluginCapability, string>;

/** A few words per capability, for lists that show the sentence above underneath. */
export const pluginCapabilityLabel = {
  "usage:read": msg("Read usage totals"),
  "data:backup": msg("Back up and restore your data"),
  "orchestration:read-activity": msg("See agent activity"),
  "auth:issue-device-credentials": msg("Pair devices"),
  "process:spawn": msg("Run programs on the server"),
  "network:outbound": msg("Connect to external services"),
  "http:routes": msg("Expose web endpoints"),
  "agent:instructions": msg("Add agent instructions"),
  "deploy:provider": msg("Deploy your projects"),
  "usage:limit-source": msg("Show usage limits"),
} satisfies Record<PluginCapability, string>;
