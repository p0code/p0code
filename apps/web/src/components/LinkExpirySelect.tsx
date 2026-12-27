import { msg, useGT, useMessages } from "gt-react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";

const EXPIRY_LABELS = {
  300: msg("5 minutes"),
  3600: msg("1 hour"),
  86400: msg("1 day"),
  604800: msg("7 days"),
};
export type LinkExpirySeconds = keyof typeof EXPIRY_LABELS;

const EXPIRY_OPTIONS: ReadonlyArray<LinkExpirySeconds> = [300, 3600, 86400, 604800];

export function LinkExpirySelect({
  value,
  onChange,
  disabled = false,
}: {
  readonly value: LinkExpirySeconds;
  readonly onChange: (value: LinkExpirySeconds) => void;
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const label = gt`Expires after`;
  return (
    <div className="space-y-1.5">
      <span className="block text-xs font-medium text-foreground">{label}</span>
      <Select
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if (next !== null) onChange(next);
        }}
      >
        <SelectTrigger aria-label={label}>
          <SelectValue>{m(EXPIRY_LABELS[value])}</SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {EXPIRY_OPTIONS.map((seconds) => (
            <SelectItem key={seconds} value={seconds}>
              {m(EXPIRY_LABELS[seconds])}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}
