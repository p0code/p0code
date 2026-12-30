import type { EnvironmentSpeechModel } from "@t3tools/contracts";
import catalog from "./catalog.json" with { type: "json" };

import { TINY_ASR_MODELS } from "./tinyAsr.ts";

export type SpeechModel = {
  readonly engine?: "tinyasr";
  readonly repository?: string;
  readonly id: string;
  readonly revision: string;
  readonly name: string;
  readonly description: string;
  readonly filename: string;
  readonly size: number;
  readonly sha256: string;
  readonly languages: readonly string[];
  readonly accuracy: number;
  readonly speed: number;
  readonly benchmark?: NonNullable<EnvironmentSpeechModel["benchmark"]>;
  readonly recommended: boolean;
  readonly supportsStreaming: boolean;
  readonly supportsLanguageDetection: boolean;
  readonly supportsTranslation: boolean;
  readonly compatibleFiles?: ReadonlyArray<Pick<SpeechModel, "size" | "sha256">>;
};

const compatibleFiles: Readonly<
  Partial<Record<string, NonNullable<SpeechModel["compatibleFiles"]>>>
> = {
  // Hex pins revision d222c9f6, whose metadata incorrectly advertises translation.
  "handy-computer/whisper-large-v3-turbo-gguf": [
    {
      size: 886381824,
      sha256: "d5e65f2b0828802ae2c231673d31982cebe3a778c95d9494a9f3efee6bd17448",
    },
  ],
};

// Scores remain required by the wire schema but are not displayed.
export const SPEECH_MODELS: readonly SpeechModel[] = [
  ...catalog.models.map((model) => ({
    ...model,
    ...(compatibleFiles[model.id] ? { compatibleFiles: compatibleFiles[model.id] } : {}),
    accuracy: 0,
    speed: 0,
  })),
  ...TINY_ASR_MODELS,
];

export const DEFAULT_SPEECH_MODEL_ID = "handy-computer/parakeet-unified-en-0.6b-gguf";
export const getSpeechModel = (modelId: string): SpeechModel | undefined =>
  SPEECH_MODELS.find((model) => model.id === modelId);

export { effectiveSpeechLanguage } from "@t3tools/shared/speech";
