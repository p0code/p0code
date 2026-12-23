import { expect, it } from "vite-plus/test";
import { isThreadMcpCommand, withThreadMcpCommand } from "./threadMcpCommand";

it("offers one local /mcp with or without a native provider entry", () => {
  const local = { name: "mcp", description: "Manage servers" };
  expect(withThreadMcpCommand([], local.description)).toEqual([local]);
  const commands = [{ name: "mcp", description: "Text only" }, { name: "help" }];
  expect(withThreadMcpCommand(commands, local.description)).toEqual([local, commands[1]]);
  expect(commands[0]?.description).toBe("Text only");
});
it("only opens the panel for a standalone command", () => {
  expect(isThreadMcpCommand("  /MCP\n")).toBe(true);
  for (const text of ["/mcp status", "use /mcp", "/mcp-example"])
    expect(isThreadMcpCommand(text)).toBe(false);
});
