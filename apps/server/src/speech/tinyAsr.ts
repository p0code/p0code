import type { ModelFile } from "./SpeechModelStore.ts";
import type { SpeechModel } from "./model.ts";
import packs from "./tinyAsrPacks.json" with { type: "json" };

// Downloads are opt-in. Keep the engine and weights pinned independently.
const repository = "TelegramMessenger/TinyASR";
const revision = "fd84d0d9d53869464859e521b7e783ddae89f056";
const engine = "8bdecc4d2bdd3eb53f3c7961372f8b102ea86dd0";
export const TINY_ASR_RUNTIME = {
  id: "dkaraush/tinyasr",
  revision: engine,
  filename: "tinyasr-v10.wasm",
  url: `https://raw.githubusercontent.com/dkaraush/tinyasr/${engine}/web/tinyasr.wasm`,
  size: 885977,
  sha256: "feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7",
} satisfies ModelFile;

export const TINY_ASR_VAD = {
  id: repository,
  revision,
  filename: "models/silero_vad.onnx.gz",
  size: 1936861,
  sha256: "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13",
} satisfies ModelFile;

export const TINY_ASR_MODELS: readonly SpeechModel[] = packs.map((pack) => ({
  engine: "tinyasr",
  id: `${repository}/${pack.pack}`,
  repository,
  revision,
  name: `TinyASR · ${pack.name}`,
  description: "Telegram · CPU · GPL-3.0-or-later",
  filename: `models/${pack.pack}.tzf.gz`,
  size: pack.size,
  sha256: pack.sha256,
  languages: pack.languages,
  accuracy: 0,
  speed: 0,
  recommended: false,
  supportsStreaming: true,
  supportsLanguageDetection: false,
  supportsTranslation: false,
}));
