import type { ServerProvider } from "@t3tools/contracts";

export function isThreadMcpCommand(text: string) {
  return text.trim().toLowerCase() === "/mcp";
}

export function withThreadMcpCommand(
  commands: ServerProvider["slashCommands"],
  description: string,
): ServerProvider["slashCommands"] {
  return [
    { name: "mcp", description },
    ...commands.filter((command) => command.name.toLowerCase() !== "mcp"),
  ];
}
