import { msg } from "gt-react";

import {
  createVividThemeColors,
  THEME_COLOR_ROLES,
  themeIdFromName,
  type ThemeDefinition,
} from "../../themePalette";

type PaletteSeed = readonly [canvas: string, accent: string];

function pair(label: string, description: string, light: PaletteSeed, dark: PaletteSeed) {
  const theme = {
    id: themeIdFromName(label),
    label,
    appearance: "light",
    colors: createVividThemeColors("light", ...light),
    variants: { dark: createVividThemeColors("dark", ...dark) },
    managed: true,
  } satisfies ThemeDefinition;
  return { theme, description };
}

export function createThemeCatalog() {
  return [
    pair("Fjord", msg("Glacier blue"), ["#f2f8fc", "#175b93"], ["#101e30", "#81caff"]),
    pair("Persimmon", msg("Warm orange"), ["#fff7ed", "#a53e12"], ["#251917", "#ffad75"]),
    pair("Night Garden", msg("Jade green"), ["#f1faf5", "#00694f"], ["#0d211f", "#66dfb3"]),
    pair("Wisteria", msg("Soft violet"), ["#f8f5ff", "#6645a8"], ["#211b31", "#c7abff"]),
    pair("Graphite", msg("Neutral gray"), ["#f8f9fa", "#495361"], ["#111315", "#bec7d2"]),
    pair("Hibiscus", msg("Rose pink"), ["#fff4f7", "#a7265b"], ["#2b1522", "#ff92bc"]),
  ];
}

type StoreTheme = ReturnType<typeof pair>["theme"];

export function resolveStoreTheme(
  theme: StoreTheme,
  customThemes: readonly ThemeDefinition[],
  environmentThemes: readonly ThemeDefinition[],
) {
  // A theme edited in the library can keep its id, even after adding CSS.
  const saved = customThemes.find(
    (item) =>
      (item.id === theme.id || item.id.startsWith(`${theme.id}-`)) &&
      !item.css &&
      !item.syntax &&
      THEME_COLOR_ROLES.every(
        (role) =>
          item.colors[role] === theme.colors[role] &&
          item.variants?.dark?.[role] === theme.variants.dark[role],
      ),
  );
  if (saved) return { theme: saved, saved: true };

  const taken = [...customThemes, ...environmentThemes];
  let candidate = theme;
  for (
    let suffix = 2;
    taken.some((item) => item.id === candidate.id || item.label === candidate.label);
    suffix++
  ) {
    const label = `${theme.label} ${suffix}`;
    candidate = { ...theme, id: themeIdFromName(label), label };
  }
  return { theme: candidate, saved: false };
}
