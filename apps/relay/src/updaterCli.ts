#!/usr/bin/env node
// Entry point of p0code-relay-update.service. Every path and argument here is fixed.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { applyRelayUpdate, finishRelayUpdate, INSTALLED_PATHS } from "./updater.ts";

function install(version: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      "/bin/bash",
      [NodePath.join(INSTALLED_PATHS.appDir, "install-debian.sh")],
      {
        cwd: "/",
        // The unit hides /root, and npm needs a home for its cache.
        env: {
          PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
          HOME: "/tmp",
          P0CODE_REF: `v${version}`,
          RELAY_APP_UPDATES: "1",
        },
        stdio: ["ignore", "inherit", "inherit"],
      },
    );
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`Installer exited with ${code}`)),
    );
  });
}

if (process.getuid?.() !== 0) throw new Error("Run by p0code-relay-update.service as root.");
if (process.argv[2] === "apply") await applyRelayUpdate(INSTALLED_PATHS, install);
else if (process.argv[2] === "finish")
  finishRelayUpdate(INSTALLED_PATHS, process.env.SERVICE_RESULT);
else throw new Error("Usage: updaterCli.ts apply|finish");
