// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";

// Every thread's attachments share one folder. An agent may open a file it was given by name,
// but listing or searching the folder would show it other threads' files.
// This catches browsing, not a determined shell command (`cd` and relative paths get through).

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
// A whole stored filename, with no wildcard after it.
const ONE_FILE = new RegExp(
  `^/[a-z0-9_-]*${UUID}(?:-[a-z0-9]{1,10})?\\.[a-z0-9]{1,10}(?![a-z0-9_*?\\[{-])`,
  "i",
);

export function browsesAttachments(
  attachmentsDir: string,
  toolName: string,
  toolInput: unknown,
): boolean {
  const input = (toolInput ?? {}) as Record<string, unknown>;
  const directory = NodePath.resolve(attachmentsDir);
  const text = (key: string) => (typeof input[key] === "string" ? input[key] : "");
  const inside = (value: string) => {
    if (!value) return false;
    const resolved = NodePath.resolve(value);
    return resolved === directory || resolved.startsWith(directory + NodePath.sep);
  };
  switch (toolName) {
    case "Read":
      return text("file_path") !== "" && NodePath.resolve(text("file_path")) === directory;
    case "Glob":
      return inside(text("path")) || inside(text("pattern"));
    case "Grep": {
      const target = text("path");
      if (!inside(target)) return false;
      return !ONE_FILE.test(`/${NodePath.relative(directory, target)}`);
    }
    case "Bash": {
      // The last three segments also match `~/…` and `$HOME/…` spellings.
      const tail = directory.split(NodePath.sep).slice(-3).join("/");
      return text("command")
        .split(tail)
        .slice(1)
        .some((rest) => !ONE_FILE.test(rest));
    }
    default:
      return false;
  }
}

export function attachmentGuardHook(attachmentsDir: string): HookCallback {
  return async (event) =>
    event.hook_event_name === "PreToolUse" &&
    browsesAttachments(attachmentsDir, event.tool_name, event.tool_input)
      ? {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              "The attachments folder holds other threads' files, so it can't be listed or searched. Open only a file whose full path you were given.",
          },
        }
      : {};
}
