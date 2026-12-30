import { useGT } from "gt-react";
import { SearchIcon, XIcon } from "lucide-react";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";

export function DiffFileSearch({
  query,
  onQueryChange,
  onNavigate,
}: {
  query: string;
  onQueryChange: (query: string) => void;
  onNavigate?: ((key: "Enter" | "ArrowUp" | "ArrowDown") => void) | undefined;
}) {
  const gt = useGT();
  return (
    <InputGroup variant="ghost" className="h-7 min-w-0 flex-1">
      <InputGroupAddon>
        <SearchIcon aria-hidden />
      </InputGroupAddon>
      <InputGroupInput
        type="text"
        role="searchbox"
        aria-keyshortcuts={onNavigate ? "ArrowDown ArrowUp Enter Escape" : undefined}
        size="sm"
        aria-label={gt`Search files`}
        placeholder={gt`Search files`}
        autoComplete="off"
        spellCheck={false}
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape" && (query || event.repeat)) {
            event.preventDefault();
            event.stopPropagation();
            onQueryChange("");
            return;
          }
          if (!query || !onNavigate) return;
          const modified = event.metaKey || event.ctrlKey || event.altKey || event.shiftKey;
          if (
            event.key === "Enter" ||
            (!modified && (event.key === "ArrowDown" || event.key === "ArrowUp"))
          ) {
            event.preventDefault();
            event.stopPropagation();
            onNavigate(event.key);
          }
        }}
      />
      {query ? (
        <InputGroupAddon align="inline-end">
          <Button
            type="button"
            size="icon-micro"
            variant="ghost"
            aria-label={gt`Clear search`}
            onClick={() => onQueryChange("")}
          >
            <XIcon aria-hidden />
          </Button>
        </InputGroupAddon>
      ) : null}
    </InputGroup>
  );
}
