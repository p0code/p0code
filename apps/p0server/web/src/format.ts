export function bytes(value: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let unit = 0;
  let n = value;
  while (n >= 1024 && unit < units.length - 1) {
    n /= 1024;
    unit += 1;
  }
  return `${n >= 100 || unit === 0 ? Math.round(n) : n.toFixed(1)} ${units[unit]}`;
}

export const percent = (value: number) => `${value < 10 ? value.toFixed(1) : Math.round(value)}%`;

export function duration(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

export function ago(iso: string): string {
  const seconds = (Date.now() - new Date(iso).getTime()) / 1000;
  if (!Number.isFinite(seconds)) return "–";
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
  if (seconds < 7 * 86400) {
    const days = Math.floor(seconds / 86400);
    return days === 1 ? "yesterday" : `${days} days ago`;
  }
  return new Date(iso).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

export const dateTime = (iso: string) =>
  new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

export const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const BUILT = /^p0s-build\/[^:]+:(\d+)$/;

/** What an app runs, in words: images p0server built from an upload carry only a timestamp. */
export function imageLabel(image: string): { text: string; built: boolean } {
  const match = BUILT.exec(image);
  if (match) {
    const at = new Date(Number(BigInt(match[1]!) / 1_000_000n));
    return { text: `Build from ${dateTime(at.toISOString())}`, built: true };
  }
  // Containers made from an image ID show the ID; its start is enough to tell them apart.
  if (/^sha256:[a-f0-9]{64}$/.test(image)) return { text: image.slice(0, 19), built: false };
  return { text: image, built: false };
}

/** Splits a `docker logs --timestamps` line into its time and message. */
export function splitLogLine(line: string): { at: string | null; text: string } {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?Z (.*)$/s.exec(line);
  if (!match) return { at: null, text: line };
  return { at: `${match[1]}Z`, text: match[3]! };
}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** Why a variable name would be refused, or undefined when it is fine. */
export function envKeyProblem(key: string): string | undefined {
  if (!key) return "Enter a name.";
  if (!ENV_KEY.test(key)) return "Use letters, digits and _ only, not starting with a digit.";
  return undefined;
}

/** KEY=value lines, as in an env file. Comments, blank lines and `export ` prefixes are skipped. */
export function parseEnv(text: string): Record<string, string> {
  const env = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s*export\s+/, "");
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const separator = line.indexOf("=");
    const key = line.slice(0, Math.max(separator, 0)).trim();
    if (separator < 1 || envKeyProblem(key)) {
      throw new Error(`Line "${raw.slice(0, 40)}" is not KEY=value.`);
    }
    let value = line.slice(separator + 1);
    const quoted = /^\s*(["'])(.*)\1\s*$/.exec(value);
    if (quoted) value = quoted[2]!;
    env.set(key, value);
  }
  return Object.fromEntries(env);
}
