import type { SidebarRowLayout, SidebarRowToken } from "@t3tools/client-runtime/thread-row-layout";

export * from "@t3tools/client-runtime/thread-row-layout";

const SHARED_TEXT_CLASS_NAME = "min-w-0 max-w-max basis-0 grow-[100]";

/**
 * Text items split a crowded line evenly and give back what they don't need, so a short branch
 * keeps its full width beside a long project name. Spacers get only what the text leaves over.
 */
export function sidebarRowItemFlexClassName(token: SidebarRowToken, titleStretches: boolean) {
  switch (token.id) {
    case "spacer":
      return "min-w-0 flex-1";
    case "title":
      // A crowded line still leaves the title a few characters.
      return titleStretches
        ? "min-w-12 basis-0 grow-[100]"
        : "min-w-12 max-w-max basis-0 grow-[100]";
    case "projectName":
      return SHARED_TEXT_CLASS_NAME;
    case "branch":
    case "environment":
      return token.form === "compact" ? "shrink-0" : SHARED_TEXT_CLASS_NAME;
    default:
      return "shrink-0";
  }
}

// Bots lead with identity and availability. Keep visible work badges in the user's order.
export function botCardLayout(layout: SidebarRowLayout): SidebarRowLayout {
  const items = [...layout.top, ...layout.middle, ...layout.bottom];
  return {
    top: items.filter((item) => item.id === "title"),
    middle: [
      { id: "time", key: "time", form: null },
      ...items.filter((item) => item.id === "environment"),
    ],
    bottom: items.filter((item) =>
      ["branch", "terminals", "subagents", "pullRequest", "issues"].includes(item.id),
    ),
    hidden: layout.hidden.filter((item) => item.id !== "time"),
    keepLines: layout.keepLines,
  };
}
