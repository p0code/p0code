import { AGENT_AUDIO_MAX_BYTES } from "@t3tools/contracts";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { T, useGT, useMessages } from "gt-react";
import { MicIcon, SquareIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { chooseRecordingMicrophone } from "../../speech/browserMicrophones";
import { requestMicrophone } from "../../speech/requestMicrophone";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { composerFloatingLayerProps } from "./composerEventScope";

export function AgentAudioDialog({
  maxBytes,
  onAttach,
  onClose,
}: {
  readonly maxBytes: number;
  readonly onAttach: (file: File) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const limit = Math.min(maxBytes, AGENT_AUDIO_MAX_BYTES);
  const picker = useRef<HTMLInputElement>(null);
  const capture = useRef<AbortController | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const [phase, setPhase] = useState<"idle" | "requesting" | "recording">("idle");
  const [clip, setClip] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const canRecord = typeof MediaRecorder !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
  const recordingFailed = gt`Could not record audio. Check microphone access or choose a file.`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release the mic even when the thread changes while permission is pending
  useLayoutEffect(() => () => capture.current?.abort(), []);

  function select(file: File) {
    setClip(null);
    if (!/^audio\/[a-z0-9.+-]+$/i.test(file.type) || !file.size) {
      setError(gt`Choose a non-empty audio file.`);
    } else if (file.size > limit) {
      setError(gt`Choose a clip up to ${{ size: formatAttachmentSize(limit, messages, locale) }}.`);
    } else {
      setError(null);
      setClip(file);
    }
  }

  async function record() {
    const controller = new AbortController();
    capture.current = controller;
    setPhase("requesting");
    setError(null);
    setClip(null);
    try {
      const microphoneId = await chooseRecordingMicrophone();
      if (controller.signal.aborted) return;
      const stream = await requestMicrophone(microphoneId, controller.signal);
      const release = () => stream.getTracks().forEach((track) => track.stop());
      if (controller.signal.aborted) return release();
      controller.signal.addEventListener("abort", release, { once: true });
      const input = new MediaRecorder(stream);
      recorder.current = input;
      const chunks: Blob[] = [];
      input.ondataavailable = ({ data }) => chunks.push(data);
      input.onerror = () => {
        if (controller.signal.aborted) return;
        controller.abort();
        setPhase("idle");
        setError(recordingFailed);
      };
      input.onstop = () => {
        if (controller.signal.aborted) return;
        controller.abort();
        setPhase("idle");
        const type = (chunks[0]?.type || input.mimeType).split(";")[0]!.trim().toLowerCase();
        const extension = type === "audio/mp4" ? "m4a" : type.split("/")[1];
        select(new File(chunks, `voice-${Date.now()}.${extension}`, { type }));
      };
      input.start();
      const timer = setTimeout(() => {
        if (input.state === "recording") input.stop();
      }, 60_000);
      controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
      setPhase("recording");
    } catch {
      if (controller.signal.aborted) return;
      controller.abort();
      setPhase("idle");
      setError(recordingFailed);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup {...composerFloatingLayerProps}>
        <DialogHeader>
          <DialogTitle>
            <T>Audio prompt</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Attaching uploads this clip to your server. Sending shares the audio with this agent
              and may use extra quota or incur charges. Use dictation to send text instead.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <input
            hidden
            type="file"
            accept="audio/*"
            ref={picker}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              if (file) select(file);
              event.currentTarget.value = "";
            }}
          />
          <div className="flex flex-wrap items-center gap-2">
            {phase === "recording" ? (
              <Button
                type="button"
                onClick={() => {
                  if (recorder.current?.state === "recording") recorder.current.stop();
                }}
              >
                <SquareIcon />
                <T>Stop recording</T>
              </Button>
            ) : (
              <>
                {canRecord && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={phase !== "idle"}
                    onClick={() => void record()}
                  >
                    <MicIcon />
                    {phase === "requesting"
                      ? gt`Waiting for microphone…`
                      : gt`Record up to 1 minute`}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  disabled={phase !== "idle"}
                  onClick={() => picker.current?.click()}
                >
                  <T>Choose audio file…</T>
                </Button>
              </>
            )}
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          {clip && (
            <>
              <p className="truncate text-sm">{clip.name}</p>
              <audio
                controls
                className="w-full"
                ref={(player) => {
                  if (!player) return;
                  const url = URL.createObjectURL(clip);
                  player.src = url;
                  return () => URL.revokeObjectURL(url);
                }}
              />
            </>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            type="button"
            disabled={!clip || clip.size > limit}
            onClick={() => {
              if (clip) onAttach(clip);
              onClose();
            }}
          >
            <T>Attach audio prompt</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
