// @effect-diagnostics nodeBuiltinImport:off -- This native boundary asks TCC from a fresh process.
import * as NodeChildProcess from "node:child_process";

export type AccessibilityDenial = "denied" | "stale" | "unverified";

/**
 * Compare Electron's denial with a fresh, non-prompting macOS check. A helper can
 * get a different answer, so use this only to suggest recovery, never as a grant.
 */
export function explainAccessibilityDenial(): Promise<AccessibilityDenial> {
  return new Promise((resolve) => {
    try {
      NodeChildProcess.execFile(
        "/usr/bin/osascript",
        [
          "-l",
          "JavaScript",
          "-e",
          'ObjC.import("ApplicationServices"); String($.AXIsProcessTrusted())',
        ],
        { encoding: "utf8", timeout: 3_000 },
        (error, stdout) => {
          const trusted = error ? undefined : stdout.trim();
          resolve(trusted === "true" ? "stale" : trusted === "false" ? "denied" : "unverified");
        },
      );
    } catch {
      resolve("unverified");
    }
  });
}
