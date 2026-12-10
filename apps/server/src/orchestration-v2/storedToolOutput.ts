import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

/**
 * Longest command or tool output text a turn item stores: as much as the terminal view shows of a
 * finished command. Longer output keeps a short start (the command line) and a long end (errors and
 * results); a few outputs of up to a megabyte each made up a sixth of a heavy user's database.
 */
export const STORED_TOOL_OUTPUT_LIMIT = 64 * 1024;

/** Marks where stored output was cut; readers use it to say the output is incomplete. */
export const STORED_OUTPUT_TRIM_MARKER = "\n\n[… output trimmed to save space …]\n\n";
const KEEP_START = 4 * 1024;
const KEEP_END = STORED_TOOL_OUTPUT_LIMIT - KEEP_START - STORED_OUTPUT_TRIM_MARKER.length;

// Cut on code points, so an emoji or other surrogate pair is never split in half.
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** `text` cut to the limit, keeping its start and end; already-trimmed text stays as it is. */
export function trimStoredOutputText(text: string): string {
  if (text.length <= STORED_TOOL_OUTPUT_LIMIT) return text;
  let startEnd = KEEP_START;
  if (isLowSurrogate(text.charCodeAt(startEnd))) startEnd -= 1;
  let endStart = text.length - KEEP_END;
  if (isLowSurrogate(text.charCodeAt(endStart))) endStart += 1;
  return `${text.slice(0, startEnd)}${STORED_OUTPUT_TRIM_MARKER}${text.slice(endStart)}`;
}

// Tool results are untyped; only `text` strings shrink, so image data and structure stay valid.
function trimToolResult(value: unknown): unknown {
  if (typeof value === "string") return trimStoredOutputText(value);
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((entry) => {
      const trimmed = trimToolResultEntry(entry);
      if (trimmed !== entry) changed = true;
      return trimmed;
    });
    return changed ? next : value;
  }
  return trimToolResultEntry(value);
}

function trimToolResultEntry(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  let next: Record<string, unknown> | null = null;
  for (const [key, entry] of Object.entries(value)) {
    const trimmed =
      key === "text" && typeof entry === "string"
        ? trimStoredOutputText(entry)
        : key === "content" || key === "output"
          ? trimToolResult(entry)
          : entry;
    if (trimmed !== entry) {
      next ??= { ...value };
      next[key] = trimmed;
    }
  }
  return next ?? value;
}

/**
 * The item as stored: command and tool output past the limit trimmed. Returns `item` itself when
 * nothing changes. Callers leave out tool output the thread shows inline (HTML renders, MCP apps).
 */
export function capStoredToolOutput(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type === "command_execution" && item.output !== undefined) {
    const output = trimStoredOutputText(item.output);
    return output === item.output ? item : { ...item, output };
  }
  if (item.type === "dynamic_tool" && item.output !== undefined) {
    const output = trimToolResult(item.output);
    return output === item.output ? item : { ...item, output };
  }
  return item;
}
