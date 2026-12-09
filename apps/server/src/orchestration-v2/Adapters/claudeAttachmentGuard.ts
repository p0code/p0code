// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";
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
  // The folders that hold the attachments folder, which a search can reach it through.
  const userData = NodePath.dirname(directory);
  const dataRoot = NodePath.dirname(userData);
  const text = (key: string) => (typeof input[key] === "string" ? input[key] : "");
  const resolve = (value: string) =>
    NodePath.resolve(value.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, NodeOS.homedir()));
  const inside = (value: string) => {
    if (!value) return false;
    const resolved = resolve(value);
    return resolved === directory || resolved.startsWith(directory + NodePath.sep);
  };
  const reachesAttachments = (value: string) => {
    if (!value) return false;
    const resolved = resolve(value);
    return (
      resolved === dataRoot ||
      resolved === userData ||
      resolved.startsWith(userData + NodePath.sep + NodePath.basename(directory).slice(0, 1))
    );
  };
  switch (toolName) {
    case "Read":
      return text("file_path") !== "" && resolve(text("file_path")) === directory;
    case "Glob": {
      // A relative pattern is matched inside `path`, so check the two joined.
      const pattern = text("pattern");
      const joined =
        text("path") !== "" && !NodePath.isAbsolute(pattern) && !/^(?:~|\$)/.test(pattern)
          ? NodePath.join(text("path"), pattern)
          : pattern;
      return [text("path"), joined].some((value) => inside(value) || reachesAttachments(value));
    }
    case "Grep": {
      const target = text("path");
      if (reachesAttachments(target) && !inside(target)) return true;
      if (!inside(target)) return false;
      return !ONE_FILE.test(`/${NodePath.relative(directory, resolve(target))}`);
    }
    case "Bash": {
      // The last segments, cut after one letter, also match `~/…`, `$HOME/…` and `attach*` spellings.
      const name = NodePath.basename(directory);
      const marker = `${NodePath.basename(dataRoot)}/${NodePath.basename(userData)}/${name.slice(0, 1)}`;
      const command = text("command");
      // Searching the folders above it reaches every attachment too.
      const above = new RegExp(
        `(?:${escapeRegExp(NodePath.basename(dataRoot))}(?:/${escapeRegExp(NodePath.basename(userData))})?)/?(?=["'\\s;|&)]|$)`,
      );
      if (above.test(command)) return true;
      return command
        .split(marker)
        .slice(1)
        .some((rest) => {
          const after = name.slice(1);
          return !rest.startsWith(after) || !ONE_FILE.test(rest.slice(after.length));
        });
    }
    default:
      return false;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
