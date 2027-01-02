import { BotIcon, CompassIcon } from "lucide-react";

export function BotAvatar({
  avatar,
  captain = false,
  compact = false,
}: {
  avatar: string;
  captain?: boolean | undefined;
  compact?: boolean;
}) {
  if (captain)
    return (
      <span
        aria-hidden
        className={
          compact
            ? "grid size-6 place-items-center text-primary"
            : "grid size-9 place-items-center rounded-full bg-primary/10 text-primary"
        }
      >
        <CompassIcon className={compact ? "size-4" : "size-5"} />
      </span>
    );
  return (
    <span
      aria-hidden
      className={
        compact
          ? "relative inline-grid size-6 shrink-0 place-items-center rounded-full bg-primary/10 text-base leading-none"
          : "relative inline-grid size-9 shrink-0 place-items-center rounded-full bg-primary/10 text-2xl leading-none ring-1 ring-inset ring-primary/15"
      }
    >
      {avatar}
      <span
        className={
          compact
            ? "absolute -end-0.5 -bottom-0.5 grid size-3 place-items-center rounded-full bg-primary text-primary-foreground"
            : "absolute -end-0.5 -bottom-0.5 grid size-4 place-items-center rounded-full bg-primary text-primary-foreground"
        }
      >
        <BotIcon className={compact ? "size-2.5" : "size-3"} />
      </span>
    </span>
  );
}
