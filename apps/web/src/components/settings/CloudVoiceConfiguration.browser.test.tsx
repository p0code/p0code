import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "~/index.css";
import { chooseAudioDestination } from "../../speech/voiceConsent";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { getClientSettings, updateClientSettings } from "../../hooks/useSettings";
import { VoiceSettingsPanel } from "./VoiceSettingsPanel";
import { SettingsScopeProvider } from "./SettingsScopeContext";

vi.mock(import("../../state/session"), { spy: true });
vi.mock("../../state/environments", async (importOriginal) => {
  const presentationById = new Map();
  return {
    ...(await importOriginal<typeof import("../../state/environments")>()),
    useEnvironments: () => ({
      presentationById,
      environments: [
        {
          environmentId: "voice-host",
          label: "Laptop",
          connection: { phase: "available" },
          serverConfig: {
            featureFlags: { secretProviders: true },
            secretReferences: true,
            settings: {
              secretProviders: {
                work: { kind: "one_password", label: "Work vault", config: { account: "work" } },
              },
            },
            environment: {
              platform: { os: "linux", arch: "x64" },
              capabilities: { voiceTranscription: true, cloudVoiceTranscription: true },
            },
          },
        },
        {
          environmentId: "voice-desktop",
          label: "Desktop",
          connection: { phase: "available" },
          serverConfig: {
            environment: {
              platform: { os: "linux", arch: "x64" },
              capabilities: { voiceTranscription: true, cloudVoiceTranscription: true },
            },
          },
        },
      ],
    }),
  };
});

const id = EnvironmentId.make("voice-host");

async function withVoicePanel(
  route: (url: URL, request: RequestInfo | URL, init?: RequestInit) => Promise<Response> | null,
  body: (screen: Awaited<ReturnType<typeof render>>) => Promise<void>,
  httpBaseUrl = window.location.origin,
) {
  const target = new PrimaryConnectionTarget({
    environmentId: id,
    label: "Laptop",
    httpBaseUrl,
    wsBaseUrl: "ws://localhost",
  });
  const prepared = Option.some({
    environmentId: id,
    httpBaseUrl,
    label: target.label,
    target,
    socketUrl: target.wsBaseUrl,
    httpAuthorization: null,
  });
  using cleanup = new DisposableStack();
  cleanup.defer(() => chooseAudioDestination(null));
  const fetch = globalThis.fetch;
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation((request, init) => {
    const url = new URL(request instanceof Request ? request.url : request, window.location.href);
    return route(url, request, init) ?? fetch(request, init);
  });
  await vi.mocked(useEnvironmentScope).withImplementation(
    () => true,
    async () => {
      await vi.mocked(usePreparedConnection).withImplementation(
        () => prepared,
        async () => {
          await using screen = await render(
            <SettingsScopeProvider search={{}} onChange={() => {}}>
              <VoiceSettingsPanel />
            </SettingsScopeProvider>,
          );
          await body(screen);
        },
      );
    },
  );
}

async function chooseCloudProvider(name: string) {
  await page.getByRole("option", { name: "Cloud dictation" }).click();
  const picker = page.getByRole("dialog", { name: "Cloud dictation" });
  await expect
    .element(picker.getByRole("combobox", { name: "Environment" }))
    .toHaveTextContent("Laptop");
  await picker.getByRole("button", { name, exact: true }).click();
}

it("requires a machine before opening cloud setup and keeps dictation off on cancel", async () => {
  chooseAudioDestination(null);
  const requests: string[] = [];
  await withVoicePanel(
    (url) => {
      if (!url.pathname.startsWith("/api/voice/cloud/")) return null;
      requests.push(url.pathname);
      return Promise.resolve(new Response(null, { status: 403 }));
    },
    async (screen) => {
      const destination = screen.getByRole("combobox", { name: "Transcribe with" });
      await expect.element(destination).toHaveTextContent("Off");
      await destination.click();
      await page.getByRole("option", { name: "Cloud dictation" }).click();
      const picker = page.getByRole("dialog", { name: "Cloud dictation" });
      const provider = picker.getByRole("button", { name: "OpenAI", exact: true });
      await expect.element(provider).toBeDisabled();
      await picker.getByRole("combobox", { name: "Environment" }).click();
      await page.getByRole("option", { name: "Desktop" }).click();
      await expect.element(provider).toBeEnabled();
      await userEvent.keyboard("{Escape}");
      await expect.element(picker).not.toBeInTheDocument();
      await expect.element(destination).toHaveTextContent("Off");
      expect(requests).toEqual([]);
    },
  );
});

it("cancelling a provider's setup keeps the current destination and writes nothing", async () => {
  chooseAudioDestination({ kind: "environment", environmentId: id });
  const writes: unknown[] = [];
  await withVoicePanel(
    (url, request, init) => {
      if (url.pathname === "/api/voice/cloud/keys")
        return Promise.resolve(Response.json({ openai: false, xai: true }));
      if (url.pathname !== "/api/voice/cloud/openai/key") return null;
      return new Request(request, init).json().then((body) => {
        writes.push(body);
        return new Response(null, { status: 204 });
      });
    },
    async (screen) => {
      const destination = screen.getByRole("combobox", { name: "Transcribe with" });
      await expect.element(destination).toHaveTextContent("Laptop");
      await destination.click();
      await expect.element(page.getByRole("option", { name: "Cloud dictation" })).toBeVisible();
      await chooseCloudProvider("OpenAI");
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect.element(dialog).not.toBeInTheDocument();
      await expect.element(destination).toHaveTextContent("Laptop");
      expect(writes).toEqual([]);
    },
  );
});

it("enables the chosen provider only after a successful setup", async () => {
  chooseAudioDestination({ kind: "environment", environmentId: id });
  const writes: unknown[] = [];
  let rejectNextWrite = true;
  await withVoicePanel(
    (url, request, init) => {
      if (url.pathname === "/api/voice/cloud/keys")
        return Promise.resolve(Response.json({ openai: writes.length > 0, xai: true }));
      if (url.pathname !== "/api/voice/cloud/openai/key") return null;
      if (rejectNextWrite) {
        rejectNextWrite = false;
        return Promise.resolve(new Response(null, { status: 403 }));
      }
      return new Request(request, init).json().then((body) => {
        writes.push(body);
        return new Response(null, { status: 204 });
      });
    },
    async (screen) => {
      const destination = screen.getByRole("combobox", { name: "Transcribe with" });
      await destination.click();
      await chooseCloudProvider("OpenAI");
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("combobox", { name: "OpenAI API key source" }).click();
      await page.getByRole("option", { name: "Work vault" }).click();
      await dialog.getByLabelText("OpenAI API key reference").fill("op://Work/Voice/key");
      await userEvent.keyboard("{Enter}");
      await expect.element(dialog.getByRole("alert")).toBeVisible();
      expect(writes).toEqual([]);
      await expect.element(dialog.getByRole("button", { name: "Save and enable" })).toBeEnabled();
      await dialog.getByLabelText("OpenAI API key reference").click();
      await userEvent.keyboard("{Enter}");
      await expect.element(dialog).not.toBeInTheDocument();
      await expect.element(destination).toHaveTextContent("OpenAI via Laptop");
      expect(writes).toEqual([{ key: { provider: "work", reference: "op://Work/Voice/key" } }]);
    },
  );
});

it("uses a provider's saved key without writing it, and turns dictation off", async () => {
  chooseAudioDestination({ kind: "environment", environmentId: id });
  await withVoicePanel(
    (url) =>
      url.pathname === "/api/voice/cloud/keys"
        ? Promise.resolve(Response.json({ openai: false, xai: true }))
        : null,
    async (screen) => {
      const destination = screen.getByRole("combobox", { name: "Transcribe with" });
      await destination.click();
      await chooseCloudProvider("Grok Voice Transcribe");
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "Use Grok Voice Transcribe" })
        .click();
      await expect.element(destination).toHaveTextContent("Grok Voice Transcribe via Laptop");
      await destination.click();
      await page.getByRole("option", { name: "Cloud dictation" }).click();
      await expect.element(page.getByRole("dialog", { name: "Cloud dictation" })).toBeVisible();
      await userEvent.keyboard("{Escape}");
      await expect.element(destination).toHaveTextContent("Grok Voice Transcribe via Laptop");
      await destination.click();
      await page.getByRole("option", { name: "Off", exact: true }).click();
      await expect.element(destination).toHaveTextContent("Off");
    },
  );
});

it("finishes an OpenRouter sign-in with a pasted code", async () => {
  chooseAudioDestination({ kind: "environment", environmentId: id });
  const codes: unknown[] = [];
  using _tab = vi
    .spyOn(window, "open")
    .mockReturnValue({ document: document.implementation.createHTMLDocument() } as Window);
  await withVoicePanel(
    (url, request, init) => {
      if (url.pathname === "/api/voice/cloud/keys")
        return Promise.resolve(Response.json({ openai: false, xai: false, openrouter: false }));
      if (url.pathname === "/api/voice/cloud/openrouter/sign-in")
        return Promise.resolve(
          Response.json({ authorizationUrl: "https://openrouter.ai/auth", state: "test-state" }),
        );
      if (url.pathname !== "/api/voice/cloud/openrouter/sign-in/code")
        return Promise.resolve(new Response(null, { status: 404 }));
      return new Request(request, init).json().then((body) => {
        codes.push(body);
        return new Response(null, { status: 204 });
      });
    },
    async (screen) => {
      const destination = screen.getByRole("combobox", { name: "Transcribe with" });
      await destination.click();
      await chooseCloudProvider("OpenRouter");
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "Sign in with OpenRouter" }).click();
      await dialog.getByLabelText("Code from OpenRouter").fill("test-code");
      await dialog.getByRole("button", { name: "Finish" }).click();
      await expect.element(dialog).not.toBeInTheDocument();
      expect(codes).toEqual([{ state: "test-state", code: "test-code" }]);
      await expect.element(destination).toHaveTextContent("OpenRouter via Laptop");
    },
    // OpenRouter asks for a pasted code only when it can't return to an https or localhost server.
    "http://192.0.2.1",
  );
});

it("confirms a read-aloud provider in its key dialog, after the key lookup", async () => {
  let finishLookup: () => void = () => {};
  const lookup = new Promise<void>((resolve) => {
    finishLookup = resolve;
  });
  const writes: unknown[] = [];
  const previous = getClientSettings().readAloud;
  await updateClientSettings({ readAloud: DEFAULT_READ_ALOUD_SETTINGS });
  try {
    await withVoicePanel(
      (url, request, init) => {
        if (url.pathname === "/api/voice/cloud/keys")
          return lookup.then(() => Response.json({ openai: false, xai: false, openrouter: false }));
        if (url.pathname === "/api/voice/cloud/xai/key")
          return new Request(request, init).json().then((body) => {
            writes.push(body);
            return new Response(null, { status: 204 });
          });
        if (url.pathname === "/api/voice/synthesis/xai/models")
          return Promise.resolve(
            Response.json({
              ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
              apiKeyProvider: "xai",
              defaultModel: "server-default",
              supportsModelSelection: true,
              models: [{ id: "server-default", name: "Server default", voices: [] }],
            }),
          );
        return null;
      },
      async (screen) => {
        const provider = screen.getByRole("combobox", { name: "Read-aloud provider" });
        const dialog = page.getByRole("dialog");
        await provider.click();
        await page.getByRole("option", { name: "Grok TTS via Laptop" }).click();
        await dialog.getByRole("button", { name: "Cancel" }).click();
        await expect.element(dialog).not.toBeInTheDocument();
        await expect.element(provider).toHaveTextContent("Off");
        await provider.click();
        await page.getByRole("option", { name: "Grok TTS via Laptop" }).click();
        await expect.element(dialog.getByText(/Checking for an API key/)).toBeVisible();
        await expect
          .element(dialog.getByLabelText("xAI API key", { exact: true }))
          .not.toBeInTheDocument();
        finishLookup();
        await dialog.getByLabelText("xAI API key", { exact: true }).fill("test-speech-key");
        await dialog.getByRole("button", { name: "Save and enable" }).click();
        await expect.element(dialog).not.toBeInTheDocument();
        expect(writes).toEqual([{ key: "test-speech-key" }]);
        await expect.element(provider).toHaveTextContent("Grok TTS via Laptop");
        await expect
          .element(screen.getByRole("combobox", { name: "Read-aloud model" }))
          .toHaveValue("Server default");
      },
    );
  } finally {
    await updateClientSettings({ readAloud: previous });
  }
});

it("shows a catalog transport failure instead of empty model controls", async () => {
  const previous = getClientSettings().readAloud;
  await updateClientSettings({
    readAloud: { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "xai", environmentId: id },
  });
  try {
    await withVoicePanel(
      (url) =>
        url.pathname === "/api/voice/synthesis/xai/models"
          ? Promise.resolve(new Response(null, { status: 500 }))
          : null,
      async (screen) => {
        await expect
          .element(
            screen.getByText(
              "Could not load speech models. Check the selected environment and provider configuration.",
            ),
          )
          .toBeVisible();
        await expect
          .element(screen.getByRole("combobox", { name: "Read-aloud model" }))
          .not.toBeInTheDocument();
      },
    );
  } finally {
    await updateClientSettings({ readAloud: previous });
  }
});

it("updates the read-aloud missing-key warning after saving and removing a key", async () => {
  let hasXaiKey = false;
  const previous = getClientSettings().readAloud;
  await updateClientSettings({
    readAloud: { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "xai", environmentId: id },
  });
  try {
    await withVoicePanel(
      (url, request, init) => {
        if (url.pathname === "/api/voice/cloud/keys")
          return Promise.resolve(
            Response.json({ openai: false, xai: hasXaiKey, openrouter: false, elevenlabs: false }),
          );
        if (url.pathname === "/api/voice/cloud/xai/key")
          return new Request(request, init).json().then((body: { key: unknown }) => {
            hasXaiKey = body.key !== null;
            return new Response(null, { status: 204 });
          });
        if (url.pathname === "/api/voice/synthesis/xai/models")
          return Promise.resolve(
            Response.json({ ...EMPTY_SPEECH_SYNTHESIS_CATALOG, apiKeyProvider: "xai" }),
          );
        return null;
      },
      async (screen) => {
        const missingKey = screen.getByText(
          "Laptop has no xAI API key. Add one with the key button.",
        );
        const dialog = page.getByRole("dialog");
        await expect.element(missingKey).toBeVisible();

        await screen.getByRole("button", { name: "Manage read-aloud key" }).click();
        await dialog.getByLabelText("xAI API key", { exact: true }).fill("xai-speech-key");
        await dialog.getByRole("button", { name: "Save key" }).click();
        await expect.element(dialog).not.toBeInTheDocument();
        await expect.element(missingKey).not.toBeInTheDocument();

        await screen.getByRole("button", { name: "Manage read-aloud key" }).click();
        await dialog.getByRole("button", { name: "Remove key…" }).click();
        await dialog.getByRole("button", { name: "Remove key" }).click();
        await expect.element(dialog).not.toBeInTheDocument();
        await expect.element(missingKey).toBeVisible();
      },
    );
  } finally {
    await updateClientSettings({ readAloud: previous });
  }
});

it("keeps Mistral dictation and playback opt-ins independent and rejects missing host support", async () => {
  chooseAudioDestination({ kind: "environment", environmentId: id });
  const previous = getClientSettings().readAloud;
  await updateClientSettings({ readAloud: DEFAULT_READ_ALOUD_SETTINGS });
  const unexpected: string[] = [];
  let supported = false;
  try {
    await withVoicePanel(
      (url) => {
        if (url.pathname === "/api/voice/cloud/keys")
          return Promise.resolve(
            Response.json({ openai: false, xai: false, ...(supported ? { mistral: true } : {}) }),
          );
        if (
          url.pathname.startsWith("/api/voice/cloud/") ||
          url.pathname.startsWith("/api/voice/synthesis/mistral/")
        ) {
          unexpected.push(url.pathname);
          return Promise.resolve(new Response(null, { status: 403 }));
        }
        return null;
      },
      async (screen) => {
        const dictation = screen.getByRole("combobox", { name: "Transcribe with" });
        const playback = screen.getByRole("combobox", { name: "Read-aloud provider" });
        const option = page.getByRole("option", { name: "Mistral Voxtral via Laptop" });
        const dialog = page.getByRole("dialog");
        await dictation.click();
        await chooseCloudProvider("Mistral Voxtral");
        await expect
          .element(dialog.getByText("Update Laptop to use Mistral Voxtral."))
          .toBeVisible();
        await dialog.getByRole("button", { name: "Cancel" }).click();
        await expect.element(dictation).toHaveTextContent("Laptop");
        supported = true;
        await dictation.click();
        await chooseCloudProvider("Mistral Voxtral");
        await expect.element(dialog.getByText(/API quota/)).toBeVisible();
        await dialog.getByRole("button", { name: "Use Mistral Voxtral" }).click();
        await expect.element(dictation).toHaveTextContent("Mistral Voxtral via Laptop");
        await expect.element(playback).toHaveTextContent("Off");
        await playback.click();
        await option.click();
        await expect
          .element(dialog.getByRole("button", { name: "Use Mistral Voxtral" }))
          .toBeVisible();
        await dialog.getByRole("button", { name: "Cancel" }).click();
        expect(getClientSettings().readAloud.provider).toBe("off");
        await expect.element(dictation).toHaveTextContent("Mistral Voxtral via Laptop");
        expect(unexpected).toEqual([]);
      },
    );
  } finally {
    await updateClientSettings({ readAloud: previous });
  }
});
