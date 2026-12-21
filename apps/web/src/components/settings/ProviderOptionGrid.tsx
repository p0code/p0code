import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { CheckIcon } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { Badge } from "../ui/badge";
import { RadioGroup } from "../ui/radio-group";

interface ProviderOption {
  readonly id: string;
  readonly label: string;
  readonly icon: ReactNode;
  readonly section?: string;
  readonly badgeLabel?: string | undefined;
  /** A second line, e.g. why a provider cannot be used yet. */
  readonly hint?: string | undefined;
  readonly disabled?: boolean | undefined;
}

export function ProviderOptionGrid({
  options,
  value,
  disabled,
  onValueChange,
  ...labelProps
}: {
  readonly options: ReadonlyArray<ProviderOption>;
  readonly value: string;
  readonly disabled: boolean;
  readonly onValueChange: (value: string) => void;
  readonly "aria-label"?: string;
  readonly "aria-labelledby"?: string;
}) {
  return (
    <RadioGroup
      {...labelProps}
      disabled={disabled}
      value={value}
      onValueChange={onValueChange}
      className="grid grid-cols-1 sm:grid-cols-2"
    >
      {options.map((option, index) => (
        <Fragment key={option.id}>
          {option.section && options[index - 1]?.section !== option.section ? (
            <h3 className="col-span-full mt-2 first:mt-0 text-xs font-medium text-muted-foreground">
              {option.section}
            </h3>
          ) : null}
          <RadioPrimitive.Root
            value={option.id}
            aria-label={option.section ? option.label : undefined}
            aria-description={option.section ? option.hint : undefined}
            disabled={option.disabled}
            className="relative flex cursor-pointer items-center data-disabled:cursor-default data-disabled:opacity-50 gap-3 rounded-lg bg-card px-3 py-3 text-left text-muted-foreground outline-none ring-1 ring-black/5 hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-checked:bg-primary/8 data-checked:text-foreground data-checked:ring-2 data-checked:ring-inset data-checked:ring-primary data-checked:hover:bg-primary/8 dark:bg-white/3 dark:ring-white/5 dark:hover:bg-white/5 dark:data-checked:bg-primary/15 dark:data-checked:ring-primary dark:data-checked:hover:bg-primary/15"
          >
            {option.icon}
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-sm font-medium text-foreground">{option.label}</span>
              {option.hint ? (
                <span className="line-clamp-2 text-xs leading-snug text-muted-foreground">
                  {option.hint}
                </span>
              ) : null}
            </span>
            <RadioPrimitive.Indicator
              className="grid size-5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
              aria-hidden
            >
              <CheckIcon className="size-3.5 shrink-0" />
            </RadioPrimitive.Indicator>
            {option.badgeLabel ? (
              <Badge variant="warning" size="sm">
                {option.badgeLabel}
              </Badge>
            ) : null}
          </RadioPrimitive.Root>
        </Fragment>
      ))}
    </RadioGroup>
  );
}
