import type { DomainCheck, DatabaseEngine } from "./api";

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
const APP_NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;
const SUBDOMAIN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)?$/;
const IMAGE_REF = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,254}$/;
const PAIR_CODE_PATTERN =
  /[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-?[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-?[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}/i;

/** Why an app name would be refused, or undefined when it is fine. */
export function appNameProblem(name: string): string | undefined {
  if (!name) return "Enter an app name.";
  if (name.length > 48) return "Keep the name under 48 characters.";
  if (!APP_NAME.test(name)) {
    return "Use lowercase letters, digits and dashes, starting with a letter or digit.";
  }
  return undefined;
}

/** Why a database name would be refused, or undefined when it is fine. */
export function databaseNameProblem(name: string): string | undefined {
  if (!name) return "Enter a database name.";
  if (name.length > 32) return "Keep the name to 32 characters or fewer.";
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(name)) {
    return "Use lowercase letters, digits and dashes, starting and ending with a letter or digit.";
  }
  return undefined;
}

const DATABASE_SCHEMES: Record<string, DatabaseEngine> = {
  "postgres:": "postgres",
  "postgresql:": "postgres",
  "mysql:": "mysql",
};

/**
 * Why a connection string would be refused, or undefined when it is fine. The messages never
 * repeat the string, because it holds a password.
 */
export function databaseUrlProblem(url: string, engine?: DatabaseEngine): string | undefined {
  const scheme = DATABASE_SCHEMES[/^[a-z]+:(?=\/\/)/i.exec(url)?.[0].toLowerCase() ?? ""];
  if (!scheme) return "Start with postgres://, postgresql:// or mysql://.";
  if (engine && scheme !== engine) {
    return engine === "postgres"
      ? "This database is Postgres, so use a postgres:// connection string."
      : "This database is MySQL, so use a mysql:// connection string.";
  }
  if (/\s/.test(url)) return "Remove the spaces or line breaks.";
  if (!URL.canParse(url) || !new URL(url).hostname) {
    return "This isn't a complete connection string. Percent-encode special characters in the password.";
  }
  return undefined;
}

/** Why a subdomain would be refused, or undefined when it is fine. */
export function subdomainProblem(subdomain: string): string | undefined {
  if (!subdomain) return undefined;
  if (!SUBDOMAIN.test(subdomain)) {
    return "Use one or two lowercase DNS labels, such as web or api.shop.";
  }
  return undefined;
}

/** Why a Docker image reference would be refused, or undefined when it is fine. */
export function imageProblem(image: string): string | undefined {
  if (!image) return "Enter an image name, such as traefik/whoami:latest.";
  if (!IMAGE_REF.test(image)) {
    return "Image names can't contain spaces or special shell characters.";
  }
  return undefined;
}

/** Why a variable name would be refused, or undefined when it is fine. */
export function envKeyProblem(key: string): string | undefined {
  if (!key) return "Enter a name.";
  if (!ENV_KEY.test(key)) return "Use letters, digits and _ only, not starting with a digit.";
  return undefined;
}

/** Why a variable value would be refused, or undefined when it is fine. */
export function envValueProblem(value: string): string | undefined {
  if (/[\r\n\0]/.test(value)) return "Values must be a single line without line breaks.";
  return undefined;
}

const portBetween = (port: string, first: number): string | undefined =>
  /^\d{1,5}$/.test(port) && Number(port) >= first && Number(port) <= 65535
    ? undefined
    : `Enter a whole number between ${first} and 65535.`;

/** Why a container port would be refused, or undefined when it is fine. */
export const portProblem = (port: string) => portBetween(port, 1);

/** Why a public port would be refused, or undefined. The server also checks for conflicts. */
export const publicPortProblem = (port: string) => portBetween(port, 1024);

/** Why a storage folder would be refused next to `others`, or undefined when it is fine. */
export function storagePathProblem(path: string, others: readonly string[]): string | undefined {
  if (
    path.length > 255 ||
    !/^(?:\/[A-Za-z0-9._-]+)+$/.test(path) ||
    path.split("/").some((part) => part === "." || part === "..")
  ) {
    return "Enter an absolute folder, such as /data, using letters, digits, dots, dashes and underscores.";
  }
  if (/^\/(?:proc|sys|dev)(?:\/|$)/.test(path)) return "This folder belongs to the system.";
  const overlap = others.find(
    (other) => `${path}/`.startsWith(`${other}/`) || `${other}/`.startsWith(`${path}/`),
  );
  if (overlap) return overlap === path ? "Already listed." : `Overlaps with ${overlap}.`;
  if (others.length >= 10) return "An app can have at most 10 storage folders.";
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
    if (envValueProblem(value)) {
      throw new Error(`Value for ${key} contains unsupported control characters.`);
    }
    env.set(key, value);
  }
  return Object.fromEntries(env);
}

/** Serializes environment variables to KEY=value lines that round-trip through `parseEnv`. */
export function formatEnv(env: Record<string, string>): string {
  return Object.entries(env)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => {
      const needsQuote = /[\s#"']/.test(value) || value === "";
      if (!needsQuote) return `${key}=${value}`;
      const quote = value.includes('"') && !value.includes("'") ? "'" : '"';
      return `${key}=${quote}${value}${quote}`;
    })
    .join("\n");
}

/** Extracts and formats a 12-character pair code even if pasted with extra text or spaces. */
export function normalizePairCode(raw: string): string {
  const match = PAIR_CODE_PATTERN.exec(raw.toUpperCase());
  if (!match) return raw.toUpperCase();
  const compact = match[0].replace(/-/g, "");
  return `${compact.slice(0, 4)}-${compact.slice(4, 8)}-${compact.slice(8, 12)}`;
}

/** How long a build took (or has been running, when `includeElapsed` is true). */
export function buildDuration(
  build: { at: string; updatedAt?: string; state: string },
  includeElapsed = false,
  now = Date.now(),
): string | null {
  const running =
    build.state === "queued" || build.state === "building" || build.state === "deploying";
  const start = Date.parse(build.at);
  const end = running ? (includeElapsed ? now : Number.NaN) : Date.parse(build.updatedAt ?? "");
  const seconds = Math.round((end - start) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return rem ? `${minutes}m ${rem}s` : `${minutes}m`;
}

/** The badge for one custom domain; the server's message says what to do about it. */
export function domainState(
  check: DomainCheck | undefined,
  checking: boolean,
): { tone: "good" | "warn" | "bad" | "idle"; text: string } {
  if (!check) return { tone: "idle", text: checking ? "Checking…" : "Not checked" };
  switch (check.status) {
    case "ready":
      return { tone: "good", text: check.proxied ? "Working through Cloudflare" : "Working" };
    case "dns-missing":
      return { tone: "warn", text: "Waiting for DNS" };
    case "certificate-pending":
      return { tone: "warn", text: "Waiting for HTTPS certificate" };
    case "dns-elsewhere":
      return { tone: "bad", text: "DNS points somewhere else" };
    case "not-proxied":
      return { tone: "bad", text: "Not going through Cloudflare" };
    case "cloudflare-error":
      return { tone: "bad", text: "Cloudflare can't open it" };
    default:
      return { tone: "warn", text: "Check failed" };
  }
}
