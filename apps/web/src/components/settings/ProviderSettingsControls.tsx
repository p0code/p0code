import { useGT } from "gt-react";
import { PlusIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function AddProviderButton({
  label,
  onClick,
}: {
  readonly label: string;
  readonly onClick: () => void;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Button size="icon-xs" variant="ghost-muted" onClick={onClick} aria-label={label}>
          <PlusIcon />
        </Button>
      }
      label={label}
    />
  );
}

export function ProviderAccountRow(props: Omit<ComponentProps<typeof SettingsRow>, "title">) {
  const gt = useGT();
  return <SettingsRow {...props} title={gt("Account")} />;
}

export function ProviderInstanceSettingsCard({
  children,
  status,
  ...props
}: ComponentProps<typeof SettingsSection> & {
  readonly status: ReactNode;
}) {
  const gt = useGT();
  return (
    <SettingsSection {...props}>
      <SettingsRow title={gt("Status")} status={status} />
      {children}
    </SettingsSection>
  );
}
