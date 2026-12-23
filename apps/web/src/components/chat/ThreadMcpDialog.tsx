import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { T } from "gt-react";
import { ToolsSections } from "../settings/ToolsSettingsPanel";
import { Dialog, DialogHeader, DialogPopup, DialogTitle, DialogDescription } from "../ui/dialog";

export default function ThreadMcpDialog({
  environmentId,
  label,
  driver,
  instanceId,
  onClose,
}: {
  environmentId: EnvironmentId;
  label: string;
  driver: string;
  instanceId: ProviderInstanceId | undefined;
  onClose: () => void;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-5xl">
        <DialogHeader>
          <DialogTitle>
            <T>MCP servers</T> · {label}
          </DialogTitle>
          <DialogDescription>
            <T>Shared server changes apply to all projects on this machine.</T>
          </DialogDescription>
        </DialogHeader>
        <div className="flex max-h-[70dvh] min-h-0 flex-col overflow-y-auto">
          <ToolsSections
            environmentId={environmentId}
            initialDriver={driver}
            initialInstanceId={instanceId}
            projectScoped={false}
          />
        </div>
      </DialogPopup>
    </Dialog>
  );
}
