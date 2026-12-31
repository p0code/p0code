import { collectComposerContextReferences } from "./composerContextReferences.ts";
import { composerFileLinkPath } from "./composerTrigger.ts";
import { SCRIPT_PUNCTUATION } from "./markdownLinks.ts";
import { fileBasename } from "./path.ts";

/** The formulas a Markdown parser finds in text, as source offsets. */
export type FindMathRanges = (
  text: string,
) => ReadonlyArray<{ readonly start: number; readonly end: number }>;

export type ComposerInlineToken =
  | {
      readonly type: "mention";
      readonly value: string;
      readonly source: string;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly type: "skill";
      readonly value: string;
      readonly source: string;
      readonly start: number;
      readonly end: number;
    };

export interface CollectComposerInlineTokensOptions {
  readonly preserveTrailingFrom?: ReadonlyArray<ComposerInlineToken>;
  /** Formulas keep their literal tokens; without it, nothing is read as math. */
  readonly findMath?: FindMathRanges;
}

export const SKILL_TRAILING_PUNCTUATION = `.,;:!?…)]}"'’”»`;
const SKILL_TRAILING_END = String.raw`\s|$|${SCRIPT_PUNCTUATION.source}`;
export const SKILL_TRAILING_BOUNDARY = String.raw`(?=${SKILL_TRAILING_END}|[${SKILL_TRAILING_PUNCTUATION.replace("]", "\\]")}]+(?=${SKILL_TRAILING_END}))`;
const SKILL_MENTION_SOURCE = String.raw`(^|\s|${SCRIPT_PUNCTUATION.source})\p{Sc}(?![0-9][0-9_]*(?:[kKmMbBtT]|[eE][0-9]+)?(?![a-zA-Z0-9_-]|:[a-zA-Z0-9_-]))(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9_-]*(?::[a-zA-Z0-9_-]+)*)`;
// Keep bare `$name` and `$name:` unchipped at end-of-input while typing.
const SKILL_TOKEN_REGEX = new RegExp(
  `${SKILL_MENTION_SOURCE}(?!(?::)?$)${SKILL_TRAILING_BOUNDARY}`,
  "gu",
);
export const SKILL_MENTION_PATTERN = new RegExp(
  `${SKILL_MENTION_SOURCE}${SKILL_TRAILING_BOUNDARY}`,
  "gu",
);
const MENTION_TOKEN_REGEX = /(^|\s)@(?:"((?:\\.|[^"\\])*)"|([^\s@"]+))(?=\s)/g;
// Bound unmatched-bracket rescans to avoid quadratic work; only basenames survive, and common filesystems cap them at 255.
const MAX_FILE_LINK_LABEL_LENGTH = 512;
// Sentence punctuation typed after a chip, as in `[a.md](a.md). Thanks`, is not part of the link, nor are bold, italic or strikethrough markers (`**[a.md](a.md)**`) or wrapping parentheses (`([a.md](a.md))`) or guillemets, single guillemets and German or Danish quotes (`«[a.md](a.md)»`, `‹[a.md](a.md)›`, `„[a.md](a.md)“`).
// Full-width punctuation bounds the link without a space, as CJK text writes `（[a.md](a.md)）。谢谢`.
const MENTION_TRAILING_CHARS = ".,!?;:…’”»›";
const FILE_LINK_TRAILING_CHARS = `*~)"'«“‘‹${MENTION_TRAILING_CHARS}`;
const FILE_LINK_WRAPPERS = `[(*~"'“‘«»„‚‹›]*`;
const FILE_LINK_OPEN_SOURCE = `${FILE_LINK_WRAPPERS})\\[((?:\\\\.|&#9[13];|&(?!#9[13];)|[^[\\]\\\\&]){0,${MAX_FILE_LINK_LABEL_LENGTH}})\\]\\(`;
const FILE_LINK_OPEN_REGEX = new RegExp(
  `((?:^|\\s|${SCRIPT_PUNCTUATION.source})${FILE_LINK_OPEN_SOURCE}`,
  "gu",
);
// A link that opens inside another's destination, where an ASCII comma separates them too.
const NESTED_FILE_LINK_OPEN_REGEX = new RegExp(
  `((?:,|${SCRIPT_PUNCTUATION.source})${FILE_LINK_OPEN_SOURCE}`,
  "gu",
);
// The second group is set only when the destination holds a `](`, which may open a nested link.
const FILE_LINK_DESTINATION_REGEX = new RegExp(
  `(?=[^)\\s])((?:[^)\\s\\]]|\\](?!\\())*)(\\]\\([^)\\s]*)?\\)(?=[${FILE_LINK_TRAILING_CHARS}]*(?:\\s|${SCRIPT_PUNCTUATION.source}))`,
  "uy",
);
// Stops at the end of an unfinished destination, or before a comma in it that may open a link.
const UNFINISHED_DESTINATION_REGEX = new RegExp(`(?:[^)\\s,]|,(?!${FILE_LINK_WRAPPERS}\\[))*`, "y");
const COMMA_FILE_LINK_OPEN_REGEX = new RegExp(`(,${FILE_LINK_OPEN_SOURCE}`, "uy");
// One class, disjoint from SCRIPT_PUNCTUATION, so the repetition cannot backtrack exponentially.
const TRAILING_TOKEN_DELIMITER_REGEX = new RegExp(
  `^(?:[${FILE_LINK_TRAILING_CHARS}]|${SCRIPT_PUNCTUATION.source})*$`,
  "u",
);
const URI_SCHEME_REGEX = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WINDOWS_DRIVE_PATH_REGEX = /^[A-Za-z]:[\\/]/;
const SCOPED_PACKAGE_REFERENCE_REGEX =
  /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*(?:\/[^\s@"]+)*$/;
const DECORATOR_CALL_REFERENCE_REGEX = /^[\p{ID_Start}_$][\p{ID_Continue}.$\u200c\u200d]*\(/u;
const MENTION_TRAILING_PUNCTUATION_REGEX = new RegExp(
  `[${MENTION_TRAILING_CHARS}]|${SCRIPT_PUNCTUATION.source}`,
  "u",
);

function stripTrailingMentionPunctuation(path: string): string {
  let end = path.length;
  const extraCloseParens = { ")": 0, "）": 0 };
  for (const char of path) {
    if (char === ")" || char === "）") extraCloseParens[char] += 1;
    else if (char === "(") extraCloseParens[")"] -= 1;
    else if (char === "（") extraCloseParens["）"] -= 1;
  }
  while (end > 0) {
    const char = path[end - 1] ?? "";
    if (char === ")" || char === "）") {
      if (extraCloseParens[char] <= 0) break;
      extraCloseParens[char] -= 1;
    } else if (char === "（" || !MENTION_TRAILING_PUNCTUATION_REGEX.test(char)) break;
    end -= 1;
  }
  return path.slice(0, end);
}

interface FileLinkMatch {
  readonly index: number;
  readonly prefix: string;
  readonly label: string;
  readonly encodedPath: string;
  readonly end: number;
}

// Full-width punctuation starts a link without a space, so unclosed links in CJK text would rescan
// to the same `)` or whitespace from every mark. A destination that failed there fails the same
// way for each later link whose destination starts before it, so those are skipped.
function* fileLinkMatches(text: string) {
  const open = new RegExp(FILE_LINK_OPEN_REGEX);
  let failedThrough = -1;
  let match = open.exec(text);
  while (match) {
    const destinationStart = match.index + match[0].length;
    FILE_LINK_DESTINATION_REGEX.lastIndex = destinationStart;
    const destination =
      destinationStart > failedThrough ? FILE_LINK_DESTINATION_REGEX.exec(text) : null;
    if (!destination) {
      // After a comma in the unfinished destination, a link whose label runs past its end (it has a
      // space or `)`) is still open. Every other link in there fails where this one did.
      let afterComma: RegExpExecArray | null = null;
      if (destinationStart > failedThrough) {
        failedThrough = destinationStart;
        for (;;) {
          UNFINISHED_DESTINATION_REGEX.lastIndex = failedThrough;
          UNFINISHED_DESTINATION_REGEX.exec(text);
          failedThrough = UNFINISHED_DESTINATION_REGEX.lastIndex;
          if (text[failedThrough] !== ",") break;
          COMMA_FILE_LINK_OPEN_REGEX.lastIndex = failedThrough;
          afterComma = COMMA_FILE_LINK_OPEN_REGEX.exec(text) ?? afterComma;
          failedThrough += 1;
        }
        if (afterComma && afterComma.index + afterComma[0].length <= failedThrough) {
          afterComma = null;
        }
      }
      open.lastIndex = match.index + 1;
      match = afterComma ?? open.exec(text);
      continue;
    }
    open.lastIndex = FILE_LINK_DESTINATION_REGEX.lastIndex;
    const link: FileLinkMatch = {
      index: match.index,
      prefix: match[1] ?? "",
      label: match[2] ?? "",
      encodedPath: (destination[1] ?? "") + (destination[2] ?? ""),
      end: open.lastIndex,
    };
    yield { link, nested: destination[2] ? innermostFileLink(link, destinationStart) : null };
    match = open.exec(text);
  }
}

// `（[note](一）[b.md](src/b.md)）` closes the unfinished `[note](` with the `)` of `[b.md](`.
// The last link opening inside the destination closes there too, and is the one that was meant.
function innermostFileLink(outer: FileLinkMatch, destinationStart: number): FileLinkMatch | null {
  const open = new RegExp(NESTED_FILE_LINK_OPEN_REGEX);
  let innermost: FileLinkMatch | null = null;
  for (let match = open.exec(outer.encodedPath); match; match = open.exec(outer.encodedPath)) {
    if (open.lastIndex === outer.encodedPath.length) break;
    innermost = {
      index: destinationStart + match.index,
      prefix: match[1] ?? "",
      label: match[2] ?? "",
      encodedPath: outer.encodedPath.slice(open.lastIndex),
      end: outer.end,
    };
  }
  return innermost;
}

function fileLinkMention(text: string, match: FileLinkMatch): ComposerInlineToken | null {
  const { prefix, encodedPath, end } = match;
  const label = match.label.replace(
    /\\(.)|&#9(1|3);/g,
    (_match, escaped?: string, code?: string) => escaped ?? (code === "1" ? "[" : "]"),
  );
  if (encodedPath.startsWith("//")) return null;
  let path = encodedPath;
  try {
    path = decodeURIComponent(encodedPath);
  } catch {}
  const hasExternalScheme = URI_SCHEME_REGEX.test(path) && !WINDOWS_DRIVE_PATH_REGEX.test(path);
  path = composerFileLinkPath(encodedPath, path);
  const separatorIndex = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const basename = separatorIndex >= 0 ? path.slice(separatorIndex + 1) : path;
  if (!path || hasExternalScheme || label !== basename) return null;
  const start = match.index + prefix.length;
  return { type: "mention", value: path, source: text.slice(start, end), start, end };
}

function collectMentionTokens(text: string): ComposerInlineToken[] {
  const matches: ComposerInlineToken[] = [];

  for (const { link, nested } of fileLinkMatches(text)) {
    // A path may hold a literal `](`, so the whole link stands when the nested one is no file link.
    const mention = (nested && fileLinkMention(text, nested)) ?? fileLinkMention(text, link);
    if (mention) matches.push(mention);
  }

  for (const match of text.matchAll(MENTION_TOKEN_REGEX)) {
    const fullMatch = match[0];
    const prefix = match[1] ?? "";
    const quotedPath = match[2];
    const rawPath = match[3] ?? "";
    const path =
      quotedPath !== undefined
        ? quotedPath.replace(/\\(["\\])/g, "$1")
        : stripTrailingMentionPunctuation(rawPath);
    if (
      !path ||
      (quotedPath === undefined &&
        (SCOPED_PACKAGE_REFERENCE_REGEX.test(path) || DECORATOR_CALL_REFERENCE_REGEX.test(path)))
    ) {
      continue;
    }
    const start = (match.index ?? 0) + prefix.length;
    const trimmed = quotedPath === undefined ? rawPath.length - path.length : 0;
    const end = start + fullMatch.length - prefix.length - trimmed;
    matches.push({
      type: "mention",
      value: path,
      source: text.slice(start, end),
      start,
      end,
    });
  }

  return matches;
}

/**
 * Formulas in composer text, ignoring `$` and `\[` inside file links such as `posts.$postId.tsx`
 * and `t3-context://` references. Links are masked with letters, not spaces, so a leading link
 * cannot become an indented code block. Bare `@path` mentions stay unmasked so `@README.md$` can
 * still close a formula.
 */
export function composerMathRanges(
  text: string,
  findMath: FindMathRanges,
  mentions: ReadonlyArray<ComposerInlineToken> = collectMentionTokens(text),
) {
  const links = [
    ...mentions.filter((mention) => mention.type === "mention" && mention.source.startsWith("[")),
    ...collectComposerContextReferences(text),
  ].sort((a, b) => a.start - b.start);
  let masked = "";
  let from = 0;
  for (const link of links) {
    if (link.end <= from) continue;
    const start = Math.max(link.start, from);
    masked += text.slice(from, start) + "x".repeat(link.end - start);
    from = link.end;
  }
  masked += text.slice(from);
  return findMath(masked).map(({ start, end }) => ({
    start,
    end,
    source: text.slice(start, end),
  }));
}

export function collectComposerInlineTokens(
  text: string,
  options: CollectComposerInlineTokensOptions = {},
): ReadonlyArray<ComposerInlineToken> {
  const matches = collectMentionTokens(text);

  for (const match of text.matchAll(SKILL_TOKEN_REGEX)) {
    const fullMatch = match[0];
    const prefix = match[1] ?? "";
    const value = match[2] ?? "";
    if (!value) {
      continue;
    }
    const start = (match.index ?? 0) + prefix.length;
    const end = start + fullMatch.length - prefix.length;
    matches.push({
      type: "skill",
      value,
      source: text.slice(start, end),
      start,
      end,
    });
  }

  for (const token of options.preserveTrailingFrom ?? []) {
    if (
      token.end === text.length &&
      text.slice(token.start, token.end) === token.source &&
      !matches.some(
        (match) =>
          match.type === token.type && match.start === token.start && match.end === token.end,
      )
    ) {
      matches.push(token);
    }
  }

  // TeX can contain literal skill and file tokens, especially inside \text{}.
  // They remain formula source rather than becoming composer context chips.
  // Confirmed trailing file links are masked too, so a kept chip is not read as TeX.
  const math =
    matches.length > 0 && options.findMath
      ? composerMathRanges(text, options.findMath, matches)
      : [];
  const sorted = matches
    .filter(
      (match) => !math.some((formula) => match.start < formula.end && match.end > formula.start),
    )
    .sort((left, right) => left.start - right.start || right.end - left.end);
  const resolved: ComposerInlineToken[] = [];
  let cursor = 0;
  for (const token of sorted) {
    if (token.start < cursor) {
      continue;
    }
    resolved.push(token);
    cursor = token.end;
  }
  return resolved;
}

/**
 * Sending trims the space that confirms a trailing chip, so a sent prompt reopened for editing
 * gets it back. `collect` is the composer's own token reader, which waits for that space.
 */
export function restoreTrailingTokenSpace(
  text: string,
  collect: (text: string) => ReadonlyArray<{ readonly end: number }>,
): string {
  const endsInToken = (value: string) =>
    collect(value).some((token) => TRAILING_TOKEN_DELIMITER_REGEX.test(text.slice(token.end)));
  return !endsInToken(text) && endsInToken(`${text} `) ? `${text} ` : text;
}

/** Shows each `@`-file link by its file name, as its composer chip does, for one-line previews. */
export function composerFileLinksToPlainText(text: string): string {
  let result = "";
  let cursor = 0;
  // The composer reads a link as a mention only before whitespace, so one may end the text.
  for (const token of collectMentionTokens(`${text} `)) {
    if (!token.source.startsWith("[")) continue;
    result += text.slice(cursor, token.start) + fileBasename(token.value);
    cursor = token.end;
  }
  return result + text.slice(cursor);
}
