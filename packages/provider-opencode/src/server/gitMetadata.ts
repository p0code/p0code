const caseVariants = (text: string): ReadonlyArray<string> =>
  [...text].reduce<ReadonlyArray<string>>(
    (made, letter) => made.flatMap((head) => [head + letter, head + letter.toUpperCase()]),
    [""],
  );

/**
 * OpenCode permission patterns for Git's own files. Git runs commands named in them, so changing
 * them is more than a file edit. Patterns are case-sensitive where the file system may not be.
 */
export const GIT_METADATA_PATTERNS: ReadonlyArray<string> = caseVariants("git").flatMap((git) => [
  `.${git}`,
  `.${git}/*`,
  `*/.${git}`,
  `*/.${git}/*`,
]);
