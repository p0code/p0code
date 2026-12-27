import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, MoonIcon, RotateCcwIcon, SearchIcon, StoreIcon, SunIcon } from "lucide-react";
import { useLayoutEffect, useState } from "react";

import { useCustomThemes } from "../../hooks/useCustomThemes";
import { useEnvironmentThemeDefinitions } from "../../hooks/useEnvironmentTheme";
import { readThemeHalvesRaw, refreshTheme, useTheme } from "../../hooks/useTheme";
import { cn, normalizeSearchText } from "../../lib/utils";
import {
  applyThemeColorPreview,
  getThemeColorsForMode,
  installCustomTheme,
  type ThemeAppearance,
  type ThemeHalves,
} from "../../themePalette";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { createThemeCatalog, resolveStoreTheme } from "./themeStoreCatalog";
import { ThemeWireframe } from "./ThemeWireframe";

type PreviousSelection = { appliedId: string; theme: string; halves: ThemeHalves };

export function ThemeStore() {
  const [previous, setPrevious] = useState<PreviousSelection | null>(null);
  return (
    <Dialog>
      <DialogTrigger render={<Button size="xs" variant="outline" />}>
        <StoreIcon />
        <T>Theme store</T>
      </DialogTrigger>
      <DialogPopup className="max-w-3xl overflow-hidden">
        <StoreBrowser previous={previous} setPrevious={setPrevious} />
      </DialogPopup>
    </Dialog>
  );
}

function StoreBrowser({
  previous,
  setPrevious,
}: {
  previous: PreviousSelection | null;
  setPrevious: (selection: PreviousSelection | null) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { theme, themeHalves, resolvedTheme, setTheme } = useTheme();
  const customThemes = useCustomThemes();
  const environmentThemes = useEnvironmentThemeDefinitions();
  const [catalog] = useState(createThemeCatalog);
  const [appearance, setAppearance] = useState<ThemeAppearance>(resolvedTheme);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedLabel, setSavedLabel] = useState<string | null>(null);
  const terms = normalizeSearchText(query).split(" ");
  const results = catalog.flatMap((entry) => {
    const item = resolveStoreTheme(entry.theme, customThemes, environmentThemes);
    const description = messages(entry.description);
    const text = normalizeSearchText(`${item.theme.label} ${description}`);
    if (!terms.every((term) => text.includes(term))) return [];
    return [
      {
        ...item,
        id: entry.theme.id,
        description,
        colors: getThemeColorsForMode(entry.theme, appearance) ?? entry.theme.colors,
        active: item.saved && item.theme.id === theme && themeHalves === null,
      },
    ];
  });
  const selected = results.find((item) => item.id === selectedId);
  const preview = selected?.colors;
  const canRevert = previous?.appliedId === theme && themeHalves === null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The preview owns the document palette only while its card is selected.
  useLayoutEffect(() => {
    if (!preview) return;
    applyThemeColorPreview(preview, appearance, undefined);
    return () => refreshTheme();
  }, [preview, appearance]);

  const select = (id: string | null) => {
    setError(null);
    setSavedLabel(null);
    setSelectedId(id);
  };

  const save = (apply: boolean) => {
    if (!selected) return;
    try {
      if (!selected.saved) installCustomTheme(selected.theme);
    } catch {
      setError(gt`Couldn’t save the theme. Check your local storage and try again.`);
      return;
    }
    if (apply) {
      const halves = readThemeHalvesRaw();
      if (!setTheme(selected.theme.id)) {
        setError(gt`Saved to your library, but couldn’t apply the theme. Try again.`);
        return;
      }
      setPrevious({ appliedId: selected.theme.id, theme, halves });
    }
    select(null);
    if (!apply) setSavedLabel(selected.theme.label);
  };

  const revert = () => {
    if (!selected && canRevert && previous) {
      if (!setTheme(previous.theme, previous.halves)) {
        setError(gt`Couldn’t restore your previous theme. Try again.`);
        return;
      }
      setPrevious(null);
    }
    select(null);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Theme store</T>
        </DialogTitle>
        <DialogDescription>
          <T>Each theme has light and dark versions. Applying one keeps your current mode.</T>
        </DialogDescription>
        <div className="flex flex-wrap items-center gap-2 pt-2">
          <div className="min-w-0 flex-[1_1_12rem]">
            <InputGroup>
              <InputGroupAddon>
                <SearchIcon />
              </InputGroupAddon>
              <InputGroupInput
                aria-label={gt`Search themes`}
                placeholder={gt`Search by name or color`}
                type="search"
                value={query}
                onChange={(event) => {
                  setQuery(event.currentTarget.value);
                  select(null);
                }}
              />
            </InputGroup>
          </div>
          <ToggleGroup
            aria-label={gt`Preview appearance`}
            value={[appearance]}
            onValueChange={([value]) => {
              if (value === "light" || value === "dark") setAppearance(value);
            }}
          >
            <Toggle value="light">
              <SunIcon />
              <T>Light</T>
            </Toggle>
            <Toggle value="dark">
              <MoonIcon />
              <T>Dark</T>
            </Toggle>
          </ToggleGroup>
        </div>
      </DialogHeader>
      <DialogPanel>
        {results.length === 0 ? (
          <div
            className="flex flex-col items-center gap-3 py-12 text-sm text-muted-foreground"
            role="status"
          >
            <T>No matching themes</T>
            <Button size="sm" variant="outline" onClick={() => setQuery("")}>
              <T>Clear search</T>
            </Button>
          </div>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,11rem),1fr))] gap-3">
            {results.map((item) => (
              <button
                type="button"
                key={item.id}
                aria-pressed={selectedId === item.id}
                onClick={() => select(selectedId === item.id ? null : item.id)}
                className={cn(
                  "flex min-w-0 cursor-pointer flex-col gap-2 rounded-xl border p-2 text-start outline-none motion-safe:transition-colors focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-foreground",
                  selectedId === item.id
                    ? "border-transparent bg-accent/30 ring-2 ring-inset ring-ring"
                    : "border-border/70 bg-card/60 hover:border-ring/60 hover:bg-accent/20",
                )}
              >
                <ThemeWireframe className="h-24" panes={[{ colors: item.colors }]} />
                <span className="flex w-full items-center justify-between gap-1 px-1">
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium">{item.theme.label}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {item.description}
                    </span>
                  </span>
                  {item.saved ? (
                    <span className="flex items-center gap-1 text-xs text-muted-foreground">
                      <CheckIcon className="size-3.5" />
                      {item.active ? gt`Active` : gt`Saved`}
                    </span>
                  ) : (
                    <span aria-hidden className="flex -space-x-1">
                      {(["sidebar", "accent", "messageAction"] as const).map((role) => (
                        <span
                          key={role}
                          className="size-4 rounded-full border border-card"
                          style={{ backgroundColor: item.colors[role] }}
                        />
                      ))}
                    </span>
                  )}
                </span>
              </button>
            ))}
          </div>
        )}
      </DialogPanel>
      <DialogFooter>
        <div className="flex min-h-8 w-full flex-wrap items-center justify-between gap-2">
          {error && (
            <div className="w-full">
              <Alert variant="error" size="compact">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            </div>
          )}
          <span className="text-sm text-muted-foreground" role="status">
            {selected
              ? gt`Previewing ${{ label: selected.theme.label }}`
              : savedLabel
                ? gt`${{ label: savedLabel }} saved to your library`
                : canRevert
                  ? gt`Theme applied`
                  : gt`Select a theme to preview it.`}
          </span>
          <div className="ms-auto flex flex-wrap items-center justify-end gap-2">
            {(selected || canRevert) && (
              <Button variant="ghost" onClick={revert}>
                {!selected && <RotateCcwIcon />}
                {selected ? gt`Cancel` : gt`Revert`}
              </Button>
            )}
            {selected && !selected.saved && (
              <Button variant="outline" onClick={() => save(false)}>
                <T>Save</T>
              </Button>
            )}
            {selected && !selected.active && (
              <Button onClick={() => save(true)}>
                <T>Apply theme</T>
              </Button>
            )}
          </div>
        </div>
      </DialogFooter>
    </>
  );
}
