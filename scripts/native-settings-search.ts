#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot generator; synchronous Node APIs keep it small.
// Generates the native client's settings search table
// (`native/apps/p0-gpui/src/settings/search_index.rs`) from the web app's
// `SETTINGS_SEARCH_ITEMS`, so searching Settings finds individual settings and not just pages.
// `--check` fails when the checked-in file is stale.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const root = NodePath.resolve(import.meta.dirname, "..");
const SOURCE = "apps/web/src/components/settings/settingsSearch.ts";
export const OUTPUT = "native/apps/p0-gpui/src/settings/search_index.rs";

type Item = { id: string; title: string; to: string; terms: string[]; platform: string };

/** The text between the `[` after `marker` and its matching `]`. */
function arrayBody(source: string, marker: string): string {
  const start = source.indexOf("[", source.indexOf(marker));
  let depth = 0;
  let quote = "";
  for (let i = start; i < source.length; i++) {
    const c = source[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "[") depth++;
    else if (c === "]" && --depth === 0) return source.slice(start + 1, i);
  }
  throw new Error(`no array after ${marker}`);
}

/** Top-level `{ ... }` blocks of an array body. */
function objects(body: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let begin = -1;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{") {
      if (depth++ === 0) begin = i;
    } else if (c === "}" && --depth === 0) out.push(body.slice(begin, i + 1));
  }
  return out;
}

const STRING = /"((?:[^"\\]|\\.)*)"/g;
const strings = (text: string) => [...text.matchAll(STRING)].map((m) => JSON.parse(`"${m[1]}"`));

function field(block: string, name: string): string | undefined {
  const at = block.search(new RegExp(`(^|[\\s,{])${name}:`));
  if (at < 0) return undefined;
  const rest = block.slice(block.indexOf(":", at) + 1);
  // A value runs to the next top-level comma.
  let depth = 0;
  let quote = "";
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) {
      if (depth-- === 0) return rest.slice(0, i);
    } else if (c === "," && depth === 0) return rest.slice(0, i);
  }
  return rest;
}

export function extract(source: string): Item[] {
  const items: Item[] = [];
  // The scanners track quotes, so an apostrophe in a comment ("can't") would derail them.
  const code = source.replace(/^\s*\/\/.*$/gm, "");
  for (const block of objects(arrayBody(code, "const SETTINGS_SEARCH_ITEMS = "))) {
    const id = strings(field(block, "id") ?? "")[0];
    const title = strings(field(block, "title") ?? "")[0];
    const to = strings(field(block, "to") ?? "")[0];
    if (!id || !title || !to?.startsWith("/settings/")) continue;
    const flag = (name: string) => /true/.test(field(block, name) ?? "");
    const platform = flag("windowsOnly") ? "windows" : flag("macOnly") ? "macos" : "";
    items.push({ id, title, to, terms: strings(field(block, "searchTerms") ?? ""), platform });
  }
  return items;
}

const rustString = (text: string) => JSON.stringify(text);

export function render(items: Item[]): string {
  const rows = items.map(
    (item) =>
      `    SettingEntry { title: ${rustString(item.title)}, path: ${rustString(item.to)}, terms: &[${item.terms
        .map(rustString)
        .join(", ")}], platform: ${rustString(item.platform)} },`,
  );
  return [
    "// Generated from the web app's settings search; do not edit.",
    "// Run `vp run native-settings-search:generate`; `vp run native-settings-search:check` fails when stale.",
    "",
    "use super::search::SettingEntry;",
    "",
    "#[rustfmt::skip]",
    "pub(super) const ENTRIES: &[SettingEntry] = &[",
    ...rows,
    "];",
    "",
  ].join("\n");
}

if (import.meta.main) {
  const output = render(extract(NodeFS.readFileSync(NodePath.join(root, SOURCE), "utf8")));
  const target = NodePath.join(root, OUTPUT);
  if (process.argv.includes("--check")) {
    if (!NodeFS.existsSync(target) || NodeFS.readFileSync(target, "utf8") !== output) {
      console.error(`${OUTPUT} is stale; run \`vp run native-settings-search:generate\`.`);
      process.exit(1);
    }
  } else {
    NodeFS.writeFileSync(target, output);
    console.log(`wrote ${OUTPUT}`);
  }
}
