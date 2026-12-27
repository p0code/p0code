import { EnvironmentAuthorizationError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);

/** An update that found nothing newer: a result to tell the user about, not a failure. */
export function isPluginAlreadyUpToDate(error: unknown) {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  // A source build quotes tool output, and pnpm and git both print "Already up to date".
  return !/Source build failed/i.test(text) && /already up to date/i.test(text);
}

export function pluginInstallError(error: unknown) {
  if (isEnvironmentAuthorizationError(error)) {
    return msg("Managing plugins requires owner access on this environment.");
  }
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (/missing required scope|requires plugins:manage|EnvironmentAuthorizationError/i.test(text)) {
    return msg("Managing plugins requires owner access on this environment.");
  }
  if (text.startsWith("Check plugins/test-vms/config.json"))
    return msg(
      "Set up plugins/test-vms/config.json on the selected machine. Check the Hetzner token and approve paid VM creation before enabling this plugin.",
    );
  if (text.startsWith("Cannot read plugins/multi-region/config.json"))
    return msg(
      "Create plugins/multi-region/config.json in the selected machine’s p0code data folder and grant the server read access.",
    );
  if (text.startsWith("Invalid multi-region server list."))
    return msg(
      "Check the 2 to 8 regional HTTPS addresses, deployment tokens and unique pool IDs in config.json.",
    );
  if (text.startsWith("Invalid multi-region routing."))
    return msg("Check the Cloudflare hostname, zone ID, balancer ID and token in config.json.");
  if (text.startsWith("Invalid multi-region relayUrl."))
    return msg("Set relayUrl to an HTTPS origin without a path or trailing slash.");
  if (/^Invalid multi-region (app|repository|port)\./.test(text))
    return msg("Check the app name, image repository and port in config.json.");
  if (
    text.startsWith("Invalid multi-region configuration.") ||
    text.startsWith("Check plugins/multi-region/config.json")
  )
    return msg(
      "Check plugins/multi-region/config.json in the selected machine’s p0code data folder.",
    );
  // First: a build error quotes tool output, which can mention anything matched below.
  if (/Source build failed|No plugin bundle or source/i.test(text))
    return msg(
      "Could not build this plugin from source. The server needs git, Node, and pnpm; the server log has the details.",
    );
  if (/shop could not be reached|plugin shop returned a catalog|plugin shop answered/i.test(text))
    return msg(
      "The plugin shop is unavailable. Check the server's internet connection, then Refresh.",
    );
  // Before the version checks below: this one names a release without anything being wrong with it.
  if (/Plugin update failed to start.*restored/i.test(text))
    return msg("The new plugin failed to start. The previous version is running again.");
  if (/Plugin update failed to start/i.test(text))
    return msg("The plugin failed to start. Check its status in Settings → Plugins.");
  if (/reviewed plugin/i.test(text))
    return msg("This plugin or its release changed since you reviewed it. Review updates again.");
  if (/already up to date/i.test(text)) return msg("This plugin is already up to date.");
  if (/shop entry/i.test(text))
    return msg(
      "The shop entry does not match the manifest it downloads. Nothing was activated; ask the author to refresh the entry.",
    );
  if (/checksum/i.test(text))
    return msg(
      "Checksum mismatch. Retry the download or contact the plugin author. Nothing was activated.",
    );
  if (/No release of this plugin|different plugin API/i.test(text))
    return msg(
      "No release of this plugin works with this p0code version. Update p0code or ask the author for a compatible release.",
    );
  // Before the API check: the missing package is usually `@t3tools/plugin-api`.
  if (/Cannot find package/i.test(text))
    return msg(
      "This plugin imports a package p0code does not provide. Ask the author for a self-contained bundle.",
    );
  if (/plugin API|API version|incompatible/i.test(text))
    return msg(
      "This plugin needs a different API version. Update p0code or choose a compatible plugin release.",
    );
  if (/built into|bundled/i.test(text))
    return msg("This plugin is bundled with p0code. Update the app to update it.");
  // Before the checks below: these name the bundle or a URL without either being at fault.
  if (/bundle download failed|Network failure/i.test(text))
    return msg(
      "Download failed. Check the server's internet connection and the release URL, then retry.",
    );
  if (/manifest|bundle|archive/i.test(text))
    return msg(
      "No valid plugin bundle. Choose a .zip or .tgz containing manifest.json and plugin.mjs.",
    );
  if (/URL|catalog plugin/i.test(text))
    return msg(
      "Invalid plugin URL. Use a GitHub repository, release asset URL, or owner/repo@tag.",
    );
  if (/already installed/i.test(text))
    return msg(
      "This version is already installed. Choose a newer release or review the staged version below.",
    );
  if (/catalog.*date/i.test(text))
    return msg(
      "The catalog does not match this release. Ask the plugin author to update the shop entry.",
    );
  if (/Network|Download|fetch/i.test(text))
    return msg(
      "Download failed. Check the server's internet connection and the release URL, then retry.",
    );
  return msg("The plugin action failed. Check the bundle and server connection, then try again.");
}

export function validGithubInput(value: string): boolean {
  if (/^[\w.-]+\/[\w.-]+(?:@[^\s]+)?$/.test(value)) return true;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.hostname === "github.com" &&
      !url.username &&
      !url.password &&
      !url.search &&
      /^\/[\w.-]+\/[\w.-]+\/?(?:releases\/(?:tag\/[^/]+|download\/[^/]+\/[^/]+))?$/.test(
        url.pathname,
      )
    );
  } catch {
    return false;
  }
}

export async function pluginUpload(files: FileList | readonly File[]) {
  const selected = Array.from(files);
  if (selected.length === 1 && /\.(zip|tgz|tar\.gz)$/i.test(selected[0]!.name)) {
    const file = selected[0]!;
    if (file.size > 32 * 1024 * 1024) throw new Error("Plugin archive exceeds 32 MiB.");
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]!);
      reader.onerror = () => reject(new Error("Cannot read plugin archive."));
      reader.readAsDataURL(file);
    });
    return { source: file.name, upload: { name: file.name, data } };
  }
  const manifest = selected.find((file) => file.name === "manifest.json");
  const code = selected.find((file) => file.name === "plugin.mjs");
  if (!manifest || !code || manifest.size + code.size > 32 * 1024 * 1024)
    throw new Error("No valid manifest.json + plugin.mjs bundle.");
  const { default: JSZip } = await import("jszip");
  const zip = new JSZip();
  zip.file("manifest.json", await manifest.arrayBuffer());
  zip.file("plugin.mjs", await code.arrayBuffer());
  return {
    source: "plugin.zip",
    upload: { name: "plugin.zip", data: await zip.generateAsync({ type: "base64" }) },
  };
}
