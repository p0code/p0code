import { useGT } from "gt-react";
import { SearchIcon, XIcon } from "lucide-react";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";

export function DiffFileSearch({
  query,
  onQueryChange,
  onEnter,
}: {
  query: string;
  onQueryChange: (query: string) => void;
  onEnter?: (() => void) | undefined;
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
          } else if (event.key === "Enter" && query && onEnter) {
            event.preventDefault();
            event.stopPropagation();
            onEnter();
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
