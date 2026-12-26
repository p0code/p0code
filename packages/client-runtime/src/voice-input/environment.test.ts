import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  EnvironmentId,
  type EnvironmentSpeechModel,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import { createEnvironmentReadAloud } from "../readAloud.ts";
import * as RpcHttp from "../rpc/http.ts";
import {
  finishOpenRouterSignIn,
  installEnvironmentSpeechModel,
  startSpeechSynthesis,
} from "./environment.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const PREPARED: PreparedConnection = {
  environmentId: ENVIRONMENT_ID,
  label: "Remote environment",
  httpBaseUrl: "https://remote.example.test",
  socketUrl: "wss://remote.example.test/ws",
  httpAuthorization: { _tag: "Bearer", token: "token" },
  target: new BearerConnectionTarget({
    environmentId: ENVIRONMENT_ID,
    label: "Remote environment",
    connectionId: "connection-1",
  }),
};

const model = (
  state: EnvironmentSpeechModel["state"],
  active: boolean,
): EnvironmentSpeechModel => ({
  id: "voxtral-mini",
  name: "Voxtral Mini",
  description: "",
  size: 1,
  languages: ["en"],
  accuracy: 1,
  speed: 1,
  recommended: false,
  supportsStreaming: false,
  supportsLanguageDetection: false,
  supportsTranslation: false,
  active,
  state,
});

describe("installEnvironmentSpeechModel", () => {
  it.effect.each([
    {
      name: "selects the model once its download finishes",
      downloaded: model("installed", false),
      selects: true,
    },
  ])("$name", ({ downloaded, selects }) =>
    Effect.gen(function* () {
      const paths: string[] = [];
      const client = HttpClient.make((request) => {
        const path = new URL(request.url).pathname;
        paths.push(path);
        const answer = path.endsWith("/select") ? model("installed", true) : downloaded;
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ models: [answer] })),
        );
      });

      const { models } = yield* installEnvironmentSpeechModel(PREPARED, downloaded.id).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );

      expect(paths).toEqual([
        "/api/voice/models/download",
        ...(selects ? ["/api/voice/models/select"] : []),
      ]);
      expect(models[0]?.active).toBe(selects || downloaded.active);
    }),
  );
});

const SPEECH_TARGET = new PrimaryConnectionTarget({
  environmentId: "environment-speech" as never,
  label: "Speech",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const SPEECH_PREPARED: PreparedConnection = {
  environmentId: SPEECH_TARGET.environmentId,
  label: SPEECH_TARGET.label,
  httpBaseUrl: SPEECH_TARGET.httpBaseUrl,
  socketUrl: SPEECH_TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: SPEECH_TARGET,
};

const start = (response: Response) =>
  startSpeechSynthesis(SPEECH_PREPARED, "local", {
    text: "Hello",
    model: "",
    voice: "",
    speed: 1,
    language: "en",
  }).pipe(Effect.provide(RpcHttp.layerRemoteHttpClient(() => Promise.resolve(response))));

function playback(fetch: typeof globalThis.fetch, now?: () => number) {
  const layer = RpcHttp.layerRemoteHttpClient(fetch);
  return createEnvironmentReadAloud({
    connection: () => SPEECH_PREPARED,
    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The playback adapter needs a Promise runner that interrupts the HTTP effect on AbortSignal.
    run: (effect, signal) => Effect.runPromise(effect.pipe(Effect.provide(layer)), { signal }),
    ...(now ? { now } : {}),
  });
}

const hosted = {
  ...DEFAULT_READ_ALOUD_SETTINGS,
  environmentId: SPEECH_PREPARED.environmentId,
  provider: "openrouter" as const,
};

it("skips private and explicitly selected model catalogs and applies speed once", async () => {
  const paths: string[] = [];
  const speech = playback(async (url) => {
    paths.push(new URL(String(url)).pathname);
    return Response.json({ token: "stream" });
  });
  for (const provider of ["xai", "elevenlabs", "openrouter", "mistral"] as const) {
    const settings = {
      ...hosted,
      provider,
      model: provider === "openrouter" ? "selected" : "",
      speed: 1.25,
    };
    speech.warm(settings);
    const audio = await speech.start("Hello", settings, new AbortController().signal, undefined);
    expect(audio.rate(1.25)).toBe(provider === "xai" ? 1 : 1.25);
  }
  expect(paths).toEqual([
    "/api/voice/synthesis/xai/stream",
    "/api/voice/synthesis/elevenlabs/stream",
    "/api/voice/synthesis/openrouter/stream",
    "/api/voice/synthesis/mistral/stream",
  ]);
});

it("shares a public catalog across warmup and reads, then evicts expired and failed entries", async () => {
  let now = 0;
  let catalogs = 0;
  const first = Promise.withResolvers<Response>();
  const models = { ...EMPTY_SPEECH_SYNTHESIS_CATALOG, defaultModel: "default" };
  const speech = playback(
    async (url, init) => {
      if (String(url).endsWith("/models")) {
        catalogs++;
        if (catalogs === 1) return first.promise;
        if (catalogs === 2) return Response.json({ ...models, error: "Unavailable" });
        return Response.json(models);
      }
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: "default" });
      return Response.json({ token: "stream" });
    },
    () => now,
  );
  const read = () => speech.start("Hello", hosted, new AbortController().signal, undefined);
  speech.warm(hosted);
  const started = read();
  first.resolve(Response.json(models));
  await started;
  await read();
  expect(catalogs).toBe(1);
  now += 10 * 60_000;
  await expect(read()).rejects.toThrow("Unavailable");
  await read();
  expect(catalogs).toBe(3);
});

it("aborts a stalled catalog shared with warmup and lets the next read start immediately", async () => {
  const entered = Promise.withResolvers<void>();
  let catalogs = 0;
  const speech = playback(async (url, init) => {
    if (!String(url).endsWith("/models")) return Response.json({ token: "stream" });
    if (++catalogs > 1)
      return Response.json({ ...EMPTY_SPEECH_SYNTHESIS_CATALOG, defaultModel: "next" });
    entered.resolve();
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  });
  speech.warm(hosted);
  const controller = new AbortController();
  const stopped = speech.start("Old", hosted, controller.signal, undefined);
  await entered.promise;
  controller.abort();
  const next = speech.start("New", hosted, new AbortController().signal, undefined);
  await expect(stopped).rejects.toBeDefined();
  await next;
  expect(catalogs).toBe(2);
});

describe("startSpeechSynthesis", () => {
  it.effect("returns the environment's stream URL and token for the started synthesis", () =>
    Effect.gen(function* () {
      expect(yield* start(Response.json({ token: "stream-token" }))).toEqual({
        url: "https://environment.example.test/api/voice/synthesis/audio?token=stream-token",
        token: "stream-token",
      });
    }),
  );

  it.effect("fails with the environment's speech error instead of a fetch failure", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        start(
          Response.json(
            { _tag: "SpeechSynthesisError", provider: "local", reason: "missing-model" },
            { status: 422 },
          ),
        ),
      );
      expect(error._tag).toBe("SpeechSynthesisError");
      expect(error.message).toBe("Download a local speech model in Settings → Voice.");
    }),
  );
});

describe("finishOpenRouterSignIn", () => {
  it.effect("fails with the environment's sign-in error instead of a fetch failure", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        finishOpenRouterSignIn(SPEECH_PREPARED, "state", "code").pipe(
          Effect.provide(
            RpcHttp.layerRemoteHttpClient(() =>
              Promise.resolve(
                Response.json(
                  { _tag: "OpenRouterSignInError", reason: "rejected" },
                  { status: 422 },
                ),
              ),
            ),
          ),
        ),
      );
      expect(error._tag).toBe("OpenRouterSignInError");
      expect(error.message).toBe("OpenRouter didn’t accept this sign-in. Sign in again.");
    }),
  );
});
