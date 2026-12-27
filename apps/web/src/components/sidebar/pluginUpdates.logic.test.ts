import { EnvironmentId, type PluginShopEntryState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { collectPluginUpdates, pluginUpdateOutcome } from "./pluginUpdates.logic";

type Input = Parameters<typeof collectPluginUpdates>[0];
type PluginRecord = Input["installed"]["installations"][number];
type Source = PluginRecord["versions"][number]["source"];

const sha256 = "a".repeat(64);
const catalog = (id: string): Source => ({ kind: "catalog", id });

function record(
  id: string,
  source: Source,
  { staged = null, onDisk = [] }: { staged?: string | null; onDisk?: string[] } = {},
): PluginRecord {
  return {
    id,
    activeVersion: "1.0.0",
    previousVersion: null,
    stagedVersion: staged,
    removedDataAt: null,
    versions: ["1.0.0", ...onDisk].map((version) => ({
      version,
      source,
      installedAt: "2026-12-01T00:00:00.000Z",
      bundleSha256: sha256,
      consentedCapabilities: ["usage:read"],
      consented: true,
    })),
  };
}

function entry(id: string): PluginShopEntryState {
  const release = {
    version: "1.1.0",
    bundleUrl: "https://example.com/plugin.zip",
    sha256,
    capabilities: ["usage:read", "data:backup"] as const,
    sizeBytes: 1,
    publishedAt: "2026-12-02T00:00:00.000Z",
  };
  return {
    entry: {
      id,
      name: id,
      description: id,
      author: { name: "Author" },
      repoUrl: "https://github.com/owner/repo",
      license: "MIT",
      categories: [],
      tags: [],
      screenshotUrls: [],
      latestVersion: release.version,
      versions: [release],
      source: "community",
      verified: false,
    },
    selectedVersion: release,
    installedVersion: "1.0.0",
    installed: true,
    active: false,
    updateAvailable: true,
    compatible: true,
  };
}

function collect(installations: ReadonlyArray<PluginRecord>, change: Partial<Input> = {}) {
  return collectPluginUpdates({
    environmentId: EnvironmentId.make("one"),
    machineLabel: "One",
    installed: { snapshot: { plugins: [] }, installations, stagedManifests: [] },
    shop: {
      entries: installations.map(({ id }) => entry(id)),
      categories: [],
      fetchedAt: null,
      stale: false,
      error: null,
      skippedEntries: 0,
    },
    updatesDenial: undefined,
    ...change,
  });
}

describe("collectPluginUpdates", () => {
  it("offers only active shop installs, even when the shop lists another source's id", () => {
    const { targets, skipped } = collect([
      record("shop", catalog("shop")),
      record("github", { kind: "github", url: "owner/repo" }),
      record("local", { kind: "local", path: "/plugin" }),
      record("staged", catalog("staged"), { staged: "1.0.5" }),
      record("rolled-back", catalog("rolled-back"), { onDisk: ["1.1.0"] }),
      { ...record("removed", catalog("removed")), activeVersion: null, versions: [] },
    ]);
    expect(targets).toMatchObject([
      {
        id: "shop",
        installedVersion: "1.0.0",
        version: "1.1.0",
        sha256,
        newCapabilities: ["data:backup"],
      },
    ]);
    expect(skipped.map(({ label }) => label)).toEqual([
      "One · github",
      "One · local",
      "One · staged",
    ]);
  });

  it("does not mix a newer installation with results from the previous check", () => {
    const active = record("shop", catalog("shop"));
    const changed = {
      ...active,
      activeVersion: "1.0.1",
      versions: active.versions.map((item) => ({ ...item, version: "1.0.1" })),
    };
    expect(collect([changed]).targets).toEqual([]);
    expect(collect([record("shop", catalog("other"))]).targets).toEqual([]);
  });

  it("only counts the release reviewed by the user", () => {
    const target = { version: "1.1.0" };
    const active = record("shop", catalog("shop"));
    expect(pluginUpdateOutcome(target, { record: { ...active, stagedVersion: "1.2.0" } })).toBe(
      "unexpected",
    );
    expect(
      pluginUpdateOutcome(target, { record: { ...active, stagedVersion: target.version } }),
    ).toBe("review");
    expect(
      pluginUpdateOutcome(target, { record: { ...active, activeVersion: target.version } }),
    ).toBe("updated");
  });

  it("offers nothing from a stale catalog or against the machine's update policy", () => {
    const installed = [record("shop", catalog("shop"))];
    const fresh = {
      entries: [entry("shop")],
      categories: [],
      fetchedAt: null,
      stale: false,
      error: null,
      skippedEntries: 0,
    };
    expect(collect(installed, { shop: { ...fresh, stale: true } }).targets).toEqual([]);
    expect(collect(installed, { shop: { ...fresh, error: "offline" } }).targets).toEqual([]);
    expect(collect(installed, { updatesDenial: "Managed" })).toMatchObject({
      targets: [],
      skipped: [{ reason: "Managed" }],
    });
  });
});
