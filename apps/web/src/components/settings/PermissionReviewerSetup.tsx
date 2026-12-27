import { T, useGT } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";

const modelExample = `P0CODE_PERMISSION_REVIEWER=opencode-model
P0CODE_PERMISSION_REVIEWER_URL=http://127.0.0.1:11434/v1/chat/completions
P0CODE_PERMISSION_REVIEWER_MODEL=your-model-id`;

const executableExample = "P0CODE_PERMISSION_REVIEWER=/opt/p0code/review.mjs";

function ReviewerExample({ title, example }: { title: string; example: string }) {
  const gt = useGT();
  const [error, setError] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onCopy: () => setError(null),
    onError: (error) => setError(error.message),
  });
  return (
    <section className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium">{title}</h3>
        <Button
          variant="ghost"
          size="xs"
          aria-label={gt`Copy ${{ title }}`}
          onClick={() => copyToClipboard(example)}
        >
          {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
          <span aria-live="polite">{isCopied ? gt`Copied` : gt`Copy`}</span>
        </Button>
      </div>
      <pre className="rounded-md bg-muted p-3 font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere select-text">
        {example}
      </pre>
      {error ? (
        <p role="alert" className="text-destructive-foreground">
          {error}
        </p>
      ) : null}
    </section>
  );
}

export function PermissionReviewerSetup({ description }: { description: string }) {
  const gt = useGT();
  return (
    <Dialog>
      <DialogTrigger
        render={<Button size="sm" variant="outline" />}
        aria-label={gt`Set up custom permission reviewer`}
      >
        <T>Set up</T>
      </DialogTrigger>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <span className="block pe-6">{gt`Custom permission reviewer`}</span>
          </DialogTitle>
          <DialogDescription className="wrap-anywhere">{description}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4 text-sm">
            <p>
              <T>
                Choose one example for the server’s startup environment. Replace the model ID and
                URL or the executable path. Only use a reviewer you trust with private commands and
                paths.
              </T>
            </p>
            <ReviewerExample title={gt`Local model for OpenCode`} example={modelExample} />
            <ReviewerExample title={gt`Trusted executable`} example={executableExample} />
            <p>
              <T>
                For a background service, add the settings to <code>~/.p0code/service.env</code> and
                run <code>p0 service restart</code>. Otherwise, restart p0code with the variables
                set. Reconnect and turn on the switch for Auto threads.
              </T>
            </p>
            <a
              className="inline-flex items-center gap-1.5 text-primary underline-offset-4 hover:underline"
              href="https://p0code.github.io/docs/permission-modes/#use-a-model-to-review-opencode-commands"
              target="_blank"
              rel="noopener noreferrer"
            >
              <T>Open guide</T>
              <ExternalLinkIcon aria-hidden className="size-3.5" />
            </a>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
