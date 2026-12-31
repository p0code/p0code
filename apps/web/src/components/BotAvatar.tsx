import { BotIcon } from "lucide-react";

export function BotAvatar({ avatar, compact = false }: { avatar: string; compact?: boolean }) {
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
