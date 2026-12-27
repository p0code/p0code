import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { mFallback } from "gt-react-native";
import { describe, expect, it } from "vite-plus/test";

import { customModelDraft, settleCustomModel, withCustomModels } from "./customModelEditor";
import {
  hideModelsPatch,
  listProviderModels,
  moveProviderModel,
  outstandingModelWrites,
  providerInstanceOf,
  providerModelLists,
  settleModelWrite,
} from "./providerModels";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const model = (slug: string): ServerProviderModel => ({
  slug,
  name: slug.toUpperCase(),
  isCustom: false,
  capabilities: null,
});
const provider: ServerProvider = {
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [model("a"), model("b"), model("c"), model("d")],
  slashCommands: [],
  skills: [],
};
const slugs = (listing: ReturnType<typeof listProviderModels>) =>
  listing.shown.map((row) => `${row.group}:${row.model.slug}`);

describe("provider models", () => {
  it("groups by favorite and hidden in the saved order, and moves only within a group", () => {
    const lists = {
      models: provider.models,
      hiddenModels: ["a"],
      favoriteModels: ["d", "gone"],
      modelOrder: ["c"],
    };
    const listing = listProviderModels(lists, new Map(), "");
    expect(slugs(listing)).toEqual([
      "favorite:d",
      "favorite:gone",
      "visible:c",
      "visible:b",
      "hidden:a",
    ]);
    expect(moveProviderModel(listing.rows, "b", 0)).toEqual(["d", "gone", "b", "c", "a"]);
    expect(moveProviderModel(listing.rows, "b", 2)).toBeNull();
    // A model hidden just now keeps its place.
    expect(slugs(listProviderModels(lists, new Map([["a", false]]), "A"))).toEqual(["visible:a"]);
  });

  it("shows a change at once, until the settings move on or the save fails", () => {
    const settings = DEFAULT_SERVER_SETTINGS;
    const patch = hideModelsPatch(instanceId, ["a"], true);
    const writes = [{ patch, saved: null }];
    const input = { provider, providers: [provider], settings };
    expect(providerModelLists({ ...input, writes }).hiddenModels).toEqual(["a"]);
    expect(settleModelWrite(writes, patch, null)).toEqual([]);
    const saved = settleModelWrite(writes, patch, settings);
    expect(outstandingModelWrites(saved, settings)).toBe(saved);
    expect(outstandingModelWrites(saved, { ...settings, favorites: [] })).toEqual([]);
  });

  it("adds a custom model without dropping the rest of the instance", () => {
    const mode = { kind: "add" } as const;
    const settle = (slug: string) =>
      settleCustomModel(
        mode,
        { ...customModelDraft(mode), slug },
        provider.models,
        [],
        null,
        mFallback,
      );
    expect(settle("a")).toMatchObject({ kind: "problem", field: "slug" });
    const added = settle(" mine ");
    if (added.kind !== "write") throw new Error("Expected a write");
    const saved = providerInstanceOf(
      { providerInstances: { [instanceId]: { driver, config: { homePath: "~/w" } } } },
      provider,
    );
    expect(withCustomModels(saved, added.customModels)).toEqual({
      driver,
      config: { homePath: "~/w", customModels: ["mine"] },
    });
    expect(providerInstanceOf({ providerInstances: {} }, provider)).toEqual({ driver });
  });
});
