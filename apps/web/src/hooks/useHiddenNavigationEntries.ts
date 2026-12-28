import { OPTIONAL_NAVIGATION_ENTRIES } from "@t3tools/client-runtime/navigation-entries";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { useLocalStorage } from "./useLocalStorage";

export const SIDEBAR_NAVIGATION_ENTRIES = [
  "settings",
  "devices",
  ...OPTIONAL_NAVIGATION_ENTRIES,
  "wrapped",
] as const;
const HiddenNavigationEntries = Schema.Array(Schema.Literals(SIDEBAR_NAVIGATION_ENTRIES));
const StoredHiddenNavigationEntries = Schema.Array(
  Schema.Literals([...SIDEBAR_NAVIGATION_ENTRIES, "board"]),
).pipe(
  Schema.decodeTo(
    HiddenNavigationEntries,
    SchemaTransformation.transform({
      decode: (entries): typeof HiddenNavigationEntries.Type =>
        entries.filter((entry) => entry !== "board"),
      encode: (entries) => entries,
    }),
  ),
);
const DEFAULT_HIDDEN_ENTRIES: typeof HiddenNavigationEntries.Type = [];

export function useHiddenNavigationEntries() {
  return useLocalStorage(
    "t3code.hiddenNavigationEntries",
    DEFAULT_HIDDEN_ENTRIES,
    StoredHiddenNavigationEntries,
  );
}
