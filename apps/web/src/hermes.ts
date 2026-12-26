import hermesLogo from "./components/mcp/logos/hermes.png";

export const HERMES_ACP = {
  id: "hermes",
  // oxlint-disable-next-line t3code/no-untranslated-copy -- provider name
  label: "Hermes Agent",
  logo: hermesLogo,
  config: { source: "local", commandPath: "hermes", commandArgs: ["acp"] },
} as const;

// Only for presentation. The server still checks the executable and negotiates ACP.
export function isHermesCommand(config: unknown): boolean {
  if (typeof config !== "object" || !config) return false;
  return (
    "source" in config &&
    config.source === "local" &&
    "commandPath" in config &&
    typeof config.commandPath === "string" &&
    /(?:^|[/\\])hermes(?:\.exe)?$/i.test(config.commandPath.trim()) &&
    "commandArgs" in config &&
    Array.isArray(config.commandArgs) &&
    config.commandArgs.includes("acp")
  );
}
