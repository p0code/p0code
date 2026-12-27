import { describe, expect, it } from "vite-plus/test";

import {
  appNameProblem,
  buildDuration,
  databaseNameProblem,
  databaseUrlProblem,
  envKeyProblem,
  envValueProblem,
  formatEnv,
  imageLabel,
  imageProblem,
  normalizePairCode,
  parseEnv,
  portProblem,
  publicPortProblem,
  splitLogLine,
  storagePathProblem,
  subdomainProblem,
} from "./format";

describe("format validation helpers", () => {
  it("validates public and container ports matching backend rules", () => {
    for (const port of ["1024", "1883", "65535"]) expect(publicPortProblem(port)).toBeUndefined();
    for (const port of ["", "80", "1023", "65536", "1e4", "-1883", "1883.5", "1883:80"]) {
      expect(publicPortProblem(port)).toBeDefined();
    }
    expect(portProblem("80")).toBeUndefined();
    expect(portProblem("0")).toBeDefined();
  });

  it("validates app names matching backend rules", () => {
    expect(appNameProblem("my-app-1")).toBeUndefined();
    expect(appNameProblem("a")).toBeUndefined();
    expect(appNameProblem("")).toContain("Enter an app name");
    expect(appNameProblem("-bad")).toBeDefined();
    expect(appNameProblem("BadName")).toBeDefined();
    expect(appNameProblem("has space")).toBeDefined();
    expect(appNameProblem("a".repeat(49))).toContain("48");
  });

  it("validates database names matching backend rules", () => {
    expect(databaseNameProblem("main-1")).toBeUndefined();
    expect(databaseNameProblem("a".repeat(32))).toBeUndefined();
    expect(databaseNameProblem("a".repeat(33))).toContain("32");
    expect(databaseNameProblem("main-")).toBeDefined();
    expect(databaseNameProblem("")).toBeDefined();
  });

  it("checks connection strings without repeating their password", () => {
    expect(
      databaseUrlProblem("postgresql://u:p%40ss@ep-x.neon.tech/main?sslmode=require"),
    ).toBeUndefined();
    expect(databaseUrlProblem("mysql://u:p@db.example.com:3306/shop", "mysql")).toBeUndefined();
    for (const problem of [
      databaseUrlProblem("https://u:hunter2@example.com"),
      databaseUrlProblem("mysql://u:hunter2@example.com/shop", "postgres"),
      databaseUrlProblem("postgres://u:hunter2@example.com/a b"),
      databaseUrlProblem("postgres://u:hunter2@/main"),
      databaseUrlProblem("postgres://u:hunter2/@example.com/main"),
    ]) {
      expect(problem).toBeDefined();
      expect(problem).not.toContain("hunter2");
    }
  });

  it("validates one- or two-level subdomains", () => {
    expect(subdomainProblem("")).toBeUndefined();
    expect(subdomainProblem("web")).toBeUndefined();
    expect(subdomainProblem("api.shop")).toBeUndefined();
    expect(subdomainProblem("a.b.c")).toBeDefined();
    expect(subdomainProblem("-bad")).toBeDefined();
    expect(subdomainProblem("bad-")).toBeDefined();
    expect(subdomainProblem("UPPER")).toBeDefined();
  });

  it("validates storage folders matching backend rules", () => {
    expect(storagePathProblem("/var/lib/postgresql/data", ["/data"])).toBeUndefined();
    expect(storagePathProblem("/data-2", ["/data"])).toBeUndefined();
    for (const bad of ["", "/", "data", "/data/", "/a/../b", "/a,b", "/a b", "/proc", "/dev/shm"]) {
      expect(storagePathProblem(bad, [])).toBeDefined();
    }
    expect(storagePathProblem("/data", ["/data"])).toBe("Already listed.");
    expect(storagePathProblem("/data/db", ["/data"])).toContain("Overlaps");
    expect(storagePathProblem("/data", ["/data/db"])).toContain("Overlaps");
    const ten = Array.from({ length: 10 }, (_, index) => `/a${index}`);
    expect(storagePathProblem("/data", ten)).toContain("10");
  });

  it("validates image references", () => {
    expect(imageProblem("traefik/whoami:latest")).toBeUndefined();
    expect(imageProblem("ghcr.io/org/app@sha256:abcdef0123456789")).toBeUndefined();
    expect(imageProblem("")).toBeDefined();
    expect(imageProblem("nginx:latest --privileged")).toBeDefined();
  });

  it("validates env keys and values and round-trips formatEnv -> parseEnv", () => {
    expect(envKeyProblem("DATABASE_URL")).toBeUndefined();
    expect(envKeyProblem("1BAD")).toBeDefined();
    expect(envValueProblem("plain value")).toBeUndefined();
    expect(envValueProblem("line1\nline2")).toBeDefined();
    expect(envValueProblem("bad\0nul")).toBeDefined();

    const env = {
      DATABASE_URL: "postgres://user:pass@host/db?sslmode=require",
      GREETING: "hello world",
      EMPTY: "",
      WITH_HASH: "abc#123",
      WITH_QUOTES: 'say "hi"',
    };
    const serialized = formatEnv(env);
    expect(parseEnv(serialized)).toEqual(env);
  });

  it("rejects env lines containing NUL bytes", () => {
    expect(() => parseEnv("SECRET=abc\0def")).toThrow("control characters");
  });

  it("extracts and normalizes pair codes from pasted terminal output", () => {
    expect(normalizePairCode("abcd2345efgh")).toBe("ABCD-2345-EFGH");
    expect(
      normalizePairCode(
        "Admin sign-in code (secret, single use).\n  ab23-cd45-ef67 \nhttps://deploy.example.com/login",
      ),
    ).toBe("AB23-CD45-EF67");
    expect(normalizePairCode("not-a-code")).toBe("NOT-A-CODE");
  });

  it("formats build durations for finished and running builds", () => {
    const at = "2026-12-20T10:00:00.000Z";
    expect(buildDuration({ at, updatedAt: "2026-12-20T10:01:25.000Z", state: "ready" })).toBe(
      "1m 25s",
    );
    expect(buildDuration({ at, updatedAt: "2026-12-20T10:00:42.000Z", state: "failed" })).toBe(
      "42s",
    );
    expect(buildDuration({ at, state: "building" }, false)).toBeNull();
    expect(
      buildDuration({ at, state: "building" }, true, Date.parse("2026-12-20T10:02:00.000Z")),
    ).toBe("2m");
  });

  it("parses image labels and docker log timestamps", () => {
    expect(imageLabel("p0s-build/demo:1734700000000000000").built).toBe(true);
    expect(imageLabel("nginx:1.27")).toEqual({ text: "nginx:1.27", built: false });
    expect(splitLogLine("2026-12-20T10:00:00.123456Z server listening")).toEqual({
      at: "2026-12-20T10:00:00Z",
      text: "server listening",
    });
    expect(splitLogLine("plain line")).toEqual({ at: null, text: "plain line" });
  });
});
