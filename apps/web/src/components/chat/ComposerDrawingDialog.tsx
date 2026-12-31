import { T, useGT } from "gt-react";
import { useState } from "react";
import { useOwnerWindow } from "~/lib/ownerWindow";
import {
  AlertDialog,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { composerFloatingLayerProps } from "./composerEventScope";
import { ImageAnnotationOverlay } from "./ImageAnnotationOverlay";
import { ZoomableImageNaturalSize } from "./ZoomableImage";

const landscape = { width: 1440, height: 960 };
const portrait = { width: 960, height: 1280 };

export function ComposerDrawingDialog({
  onAttach,
  onClose,
}: {
  readonly onAttach: (file: File) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const owner = useOwnerWindow();
  // Keep the same coordinate system through window resizes and phone rotations.
  const [paper] = useState(() => (owner.innerHeight > owner.innerWidth ? portrait : landscape));
  const [status, setStatus] = useState({ dirty: false, saving: false });
  const [discarding, setDiscarding] = useState(false);

  return (
    <Dialog
      open
      disablePointerDismissal={status.dirty}
      onOpenChange={(open, details) => {
        if (open) return;
        if (status.dirty || status.saving) {
          details.cancel();
          if (!status.saving) setDiscarding(true);
          return;
        }
        onClose();
      }}
    >
      <DialogPopup
        {...composerFloatingLayerProps}
        bottomStickOnMobile={false}
        className={`overflow-y-auto ${paper === portrait ? "max-w-[min(38rem,max(17rem,calc(75dvh-11rem)))]" : "max-w-[min(64rem,max(20rem,calc(150dvh-14rem)))]"}`}
      >
        <DialogTitle className="sr-only">
          {gt({ context: "drawing tool, freehand pen" })`Draw`}
        </DialogTitle>
        <div className="flex flex-col gap-2 p-2">
          <ZoomableImageNaturalSize value={paper}>
            <ImageAnnotationOverlay
              target={null}
              onSave={onAttach}
              onExit={onClose}
              suspended={discarding}
              onStatusChange={setStatus}
            />
          </ZoomableImageNaturalSize>
        </div>
        <AlertDialog open={discarding} onOpenChange={setDiscarding}>
          <AlertDialogPopup {...composerFloatingLayerProps}>
            <AlertDialogHeader>
              <AlertDialogTitle>
                <T>Discard drawing?</T>
              </AlertDialogTitle>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <Button variant="outline" onClick={() => setDiscarding(false)}>
                <T>Keep editing</T>
              </Button>
              <Button variant="destructive" onClick={onClose}>
                <T>Discard</T>
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      </DialogPopup>
    </Dialog>
  );
}
