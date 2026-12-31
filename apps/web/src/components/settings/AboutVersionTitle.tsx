import { releaseChannelOf } from "@t3tools/shared/releaseResource";
import { msg, T, useGT } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";

import { APP_VERSION as version } from "../../branding";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { getDesktopUpdateReleaseUrl } from "../desktopUpdate.logic";
import { Button, InlineButton } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function AboutVersionTitle() {
  const gt = useGT();
  // Dev and unversioned builds have no release, and preview releases stay drafts that 404 for users.
  const releaseUrl =
    import.meta.env.DEV ||
    import.meta.env.VITE_RELEASE_CHANNEL === "dev" ||
    import.meta.env.VITE_RELEASE_CHANNEL === "preview" ||
    releaseChannelOf(version) === "preview" ||
    version === "0.0.0"
      ? null
      : getDesktopUpdateReleaseUrl(version);
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    target: {
      target: "version",
      unavailableMessage: msg("Clipboard API is unavailable while copying version."),
      failureMessage: msg("Failed to copy version to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy version`,
          description: error.message,
        }),
      );
    },
  });

  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-2">
      <span>
        <T>Version</T>
      </span>
      <code className="inline-flex items-center gap-2 text-2xs font-medium">
        {releaseUrl ? (
          <>
            <SharedTooltipTrigger
              render={
                <InlineButton
                  tone="muted"
                  aria-label={`${version}, ${gt`View release on GitHub`}`}
                  render={<a href={releaseUrl} target="_blank" rel="noreferrer noopener" />}
                >
                  {version}
                </InlineButton>
              }
              label={gt`View release on GitHub`}
            />
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-micro"
                  variant="ghost-muted"
                  className="-mt-1 pointer-coarse:after:-start-1.5"
                  aria-label={isCopied ? gt`Copied` : gt`Copy version ${{ version }}`}
                  onClick={() => copyToClipboard(version, undefined)}
                />
              }
              label={isCopied ? gt`Copied` : <T>Copy version</T>}
            >
              {isCopied ? (
                <CheckIcon className="size-3 text-success" />
              ) : (
                <CopyIcon className="size-3" />
              )}
            </SharedTooltipTrigger>
          </>
        ) : (
          <SharedTooltipTrigger
            render={
              <InlineButton
                tone="muted"
                aria-label={gt`Copy version ${{ version }}`}
                onClick={() => copyToClipboard(version, undefined)}
              >
                {version}
              </InlineButton>
            }
            label={<T>Copy version</T>}
          />
        )}
      </code>
    </span>
  );
}
