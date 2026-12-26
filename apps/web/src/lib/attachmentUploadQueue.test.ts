import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  ProviderDriverKind,
  ProviderInstanceId,
  ComposerContextId,
  MessageId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { Atom, AsyncResult } from "effect/reactivity";
import { appAtomRegistry } from "../rpc/atomRegistry";

import {
  composerFileNeedsReattach,
  DraftId,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
} from "../composerDraftStore";

const mocks = vi.hoisted(() => ({
  checkHttpOrigin: Symbol("check-http-origin"),
  connectionStateAtom: vi.fn(),
  createAssetUrl: vi.fn(),
  createUploadUrl: Symbol("create-upload-url"),
  executeAtomQuery: vi.fn(),
  removeUpload: Symbol("remove-upload"),
  runAtomCommand: vi.fn(),
  readEnvironmentScope: vi.fn(),
  readPreparedConnection: vi.fn(),
  readEnvironment: vi.fn(),
  readProjects: vi.fn(),
  readProviders: vi.fn(),
  openScratch: Symbol("open-scratch"),
  startTurn: Symbol("start-turn"),
  // Verification and minting run as Effects; tests steer them with the settled results above.
  settledEffect: (
    Effect: typeof import("effect/Effect"),
    settle: () => Promise<{
      readonly _tag: string;
      readonly value?: unknown;
      readonly error?: object;
    }>,
  ) =>
    Effect.promise(settle).pipe(
      Effect.flatMap((result) =>
        result._tag === "Success" ? Effect.succeed(result.value) : Effect.fail(result.error),
      ),
    ),
}));

vi.mock("@t3tools/client-runtime/state/runtime", async () => {
  const Effect = await import("effect/Effect");
  return {
    awaitAtomResult: (...args: ReadonlyArray<unknown>) =>
      mocks.settledEffect(Effect, () => mocks.executeAtomQuery(...args)),
    runAtomCommand: mocks.runAtomCommand,
    executeAtomQuery: mocks.executeAtomQuery,
    squashAtomCommandFailure: (result: { readonly error: unknown }) => result.error,
  };
});

vi.mock("../rpc/atomRegistry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return { appAtomRegistry: AtomRegistry.make() };
});

vi.mock("../connection/catalog", () => ({
  environmentCatalog: {
    stateAtom: mocks.connectionStateAtom,
    checkHttpOrigin: mocks.checkHttpOrigin,
  },
}));

vi.mock("../state/assets", () => ({
  assetEnvironment: { createUrl: mocks.createAssetUrl },
}));

vi.mock("../state/attachments", async () => {
  const Effect = await import("effect/Effect");
  return {
    attachmentEnvironment: {
      createUploadUrl: {
        run: (registry: unknown, input: unknown) =>
          mocks.settledEffect(Effect, () =>
            mocks.runAtomCommand(registry, mocks.createUploadUrl, input),
          ),
      },
      remove: mocks.removeUpload,
    },
  };
});

vi.mock("../state/session", () => ({
  readEnvironmentScope: mocks.readEnvironmentScope,
  readPreparedConnection: mocks.readPreparedConnection,
}));
vi.mock("../state/environments", () => ({
  readEnvironment: mocks.readEnvironment,
  readEnvironmentProviders: mocks.readProviders,
}));
vi.mock("../state/entities", () => ({ readProjects: mocks.readProjects }));
vi.mock("../state/projects", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    projectEnvironment: { openScratch: mocks.openScratch },
    profileHiddenProjectKeysAtom: Atom.make(new Set<string>()),
  };
});
vi.mock("../state/threads", () => ({ threadEnvironment: { startTurn: mocks.startTurn } }));
vi.mock("../state/peerLinks", () => ({
  peerLinkEnvironment: { names: (query: unknown) => query },
}));

import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  readAttachmentUpload,
  refreshExpiredAttachmentUploads,
  releaseAttachmentUpload,
  releaseDraftAttachments,
  retryAttachmentUpload,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "./attachmentUploadQueue";
import { newBoxLaunchAttempt, sendComposerToBox } from "../components/chat/sendComposerToBox";
import { collectInlineContextIds, formatInlineContextReference } from "./composerContextReferences";
import {
  environmentContextRecord,
  environmentContextReference,
  threadContextReference,
} from "./composerContextRecords";

type ProgressListener = (event: {
  readonly lengthComputable: boolean;
  readonly loaded: number;
  readonly total: number;
}) => void;

class TestXmlHttpRequest {
  static requests: TestXmlHttpRequest[] = [];
  static onSend: ((request: TestXmlHttpRequest) => void) | null = null;

  status = 0;
  timeout = 0;
  method: string | null = null;
  url: string | null = null;
  readonly headers = new Map<string, string>();
  readonly listeners = new Map<string, () => void>();
  progressListener: ProgressListener | null = null;

  readonly upload = {
    addEventListener: (_event: string, listener: ProgressListener) => {
      this.progressListener = listener;
    },
  };

  constructor() {
    TestXmlHttpRequest.requests.push(this);
  }

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers.set(name, value);
  }

  addEventListener(event: string, listener: () => void): void {
    this.listeners.set(event, listener);
  }

  send(): void {
    TestXmlHttpRequest.onSend?.(this);
  }

  abort(): void {
    this.listeners.get("abort")?.();
  }

  progress(loaded: number, total: number): void {
    this.progressListener?.({ lengthComputable: true, loaded, total });
  }

  complete(status = 204): void {
    this.status = status;
    this.listeners.get("load")?.();
  }

  fail(): void {
    this.listeners.get("error")?.();
  }
}

const firstEnvironment = EnvironmentId.make("environment-1");
const secondEnvironment = EnvironmentId.make("environment-2");

function makeImage(id: string): ComposerImageAttachment {
  const file = new File([new Uint8Array([1, 2, 3])], `${id}.png`, { type: "image/png" });
  return {
    type: "image",
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    previewUrl: `blob:${id}`,
    file,
  };
}

function makeFile(id: string): ComposerFileAttachment {
  const file = new File([new Uint8Array([1, 2, 3])], `${id}.pdf`, {
    type: "application/pdf",
  });
  return {
    type: "file",
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    file,
  };
}

const connectionStates = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(AsyncResult.success({ phase: "connected" })),
);

function setConnected(environmentId: EnvironmentId, connected: boolean) {
  appAtomRegistry.set(
    connectionStates(environmentId),
    AsyncResult.success({ phase: connected ? "connected" : "backoff" }),
  );
}

describe("attachmentUploadQueue", () => {
  beforeEach(() => {
    mocks.connectionStateAtom.mockImplementation(connectionStates);
    setConnected(firstEnvironment, true);
    setConnected(secondEnvironment, true);
    TestXmlHttpRequest.requests = [];
    TestXmlHttpRequest.onSend = null;
    mocks.createAssetUrl.mockReset();
    mocks.createAssetUrl.mockImplementation((target: unknown) => target);
    mocks.executeAtomQuery.mockReset();
    mocks.executeAtomQuery.mockResolvedValue({ _tag: "Success", value: {} });
    mocks.runAtomCommand.mockReset();
    mocks.readEnvironmentScope.mockReset().mockReturnValue(true);
    mocks.readPreparedConnection.mockReset();
    mocks.readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://environment.test/" });
    mocks.runAtomCommand.mockImplementation(
      async (
        _registry: unknown,
        command: unknown,
        target: {
          readonly environmentId: EnvironmentId;
          readonly input: { readonly name?: string };
        },
      ) => {
        if (command === mocks.createUploadUrl) {
          const attachmentId = `pending-${target.environmentId}-${target.input.name}`;
          return {
            _tag: "Success",
            value: {
              attachmentId,
              relativeUrl: `/api/attachments/upload/${attachmentId}`,
              expiresAt: 1,
            },
          };
        }
        return { _tag: "Success", value: undefined };
      },
    );
    vi.stubGlobal("XMLHttpRequest", TestXmlHttpRequest);
  });

  afterEach(() => {
    TestXmlHttpRequest.onSend = null;
    for (const imageId of Object.keys(useAttachmentUploadStore.getState().uploadsByImageId)) {
      releaseAttachmentUpload(imageId);
    }
    vi.unstubAllGlobals();
  });

  it("keeps a restored source file after a failed box send and copies it independently to a scratch box", async () => {
    const project = {
      environmentId: firstEnvironment,
      id: ProjectId.make("fixture-project"),
      title: "Fixture",
      workspaceRoot: "/fixture",
      repositoryIdentity: null,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const instanceId = ProviderInstanceId.make("codex");
    const driver = ProviderDriverKind.make("codex");
    const environment = {
      connection: { phase: "connected" },
      serverConfig: {
        environment: {
          capabilities: { attachmentUploads: true, fileAttachments: { maxUploadBytes: 1_000_000 } },
        },
        settings: DEFAULT_SERVER_SETTINGS,
      },
    };
    mocks.readEnvironment.mockReturnValue(environment);
    mocks.readProjects.mockReturnValue([project]);
    mocks.readProviders.mockReturnValue([
      {
        instanceId,
        driver,
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: [
          {
            slug: "fixture-model",
            name: "Fixture",
            isCustom: false,
            isDefault: true,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      },
    ]);
    const defaultRun = mocks.runAtomCommand.getMockImplementation()!;
    mocks.runAtomCommand.mockImplementation(
      async (
        registry: unknown,
        command: unknown,
        target: { environmentId: EnvironmentId; input: { name?: string } },
      ) => {
        if (command === mocks.openScratch)
          return {
            _tag: "Success",
            value: {
              ...project,
              environmentId: secondEnvironment,
              id: ProjectId.make("scratch"),
              isScratch: true,
            },
          };
        if (command === mocks.startTurn)
          return target.environmentId === firstEnvironment
            ? { _tag: "Failure", error: new Error("Fixture launch rejected") }
            : { _tag: "Success", value: {} };
        return defaultRun(registry, command, target);
      },
    );
    mocks.executeAtomQuery.mockResolvedValue({
      _tag: "Success",
      value: { relativeUrl: "/fixture-source" },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))),
    );
    const draftTarget = DraftId.make("boxes-restored-file");
    const file = {
      ...makeFile("restored"),
      file: null,
      uploadedAttachmentId: "pending-source",
      uploadEnvironmentId: firstEnvironment,
    };
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftTarget, "Review this file");
    store.addFiles(draftTarget, [file]);
    const draft = store.getComposerDraft(draftTarget)!;
    const input = {
      environmentId: firstEnvironment,
      projectId: project.id,
      draftTarget,
      modelSelection: { instanceId, model: "fixture-model" },
      driver,
      runtimeMode: "approval-required" as const,
      onBusyChange: () => {},
    };
    try {
      await expect(
        sendComposerToBox(input, firstEnvironment, draft, newBoxLaunchAttempt()),
      ).rejects.toThrow("Fixture launch rejected");
      expect(store.getComposerDraft(draftTarget)?.files[0]?.uploadedAttachmentId).toBe(
        "pending-source",
      );
      expect(
        mocks.runAtomCommand.mock.calls.filter((call) => call[1] === mocks.removeUpload),
      ).toEqual([]);
      const sent = Promise.withResolvers<TestXmlHttpRequest>();
      TestXmlHttpRequest.onSend = sent.resolve;
      const sending = sendComposerToBox(input, secondEnvironment, draft, newBoxLaunchAttempt());
      (await sent.promise).complete();
      await expect(sending).resolves.toMatchObject({ scratch: true, skippedAttachments: 0 });
      const deletes = mocks.runAtomCommand.mock.calls
        .filter((call) => call[1] === mocks.removeUpload)
        .map((call) => call[2].input.attachmentId);
      expect(deletes).not.toContain("pending-source");
      expect(deletes).toContain("pending-environment-2-restored.pdf");
      environment.serverConfig.environment.capabilities.fileAttachments.maxUploadBytes = 2;
      await expect(
        sendComposerToBox(input, firstEnvironment, draft, newBoxLaunchAttempt()),
      ).rejects.toThrow("Fixture launch rejected");
      await expect(
        sendComposerToBox(input, secondEnvironment, draft, newBoxLaunchAttempt()),
      ).resolves.toMatchObject({ skippedAttachments: 1 });
      expect(mocks.runAtomCommand).toHaveBeenLastCalledWith(
        expect.anything(),
        mocks.startTurn,
        expect.objectContaining({
          input: expect.objectContaining({
            message: expect.objectContaining({ text: "Review this file", attachments: [] }),
          }),
        }),
        expect.anything(),
      );
      environment.serverConfig.environment.capabilities.fileAttachments.maxUploadBytes =
        PROVIDER_SEND_TURN_MAX_FILE_BYTES * 2;
      await expect(
        sendComposerToBox(
          input,
          secondEnvironment,
          { ...draft, files: [{ ...file, sizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1 }] },
          newBoxLaunchAttempt(),
        ),
      ).resolves.toMatchObject({ skippedAttachments: 1 });
      const claude = ProviderInstanceId.make("claudeAgent");
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      mocks.readProviders.mockReturnValue([
        {
          instanceId: claude,
          driver: claudeDriver,
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "authenticated" },
          models: [
            {
              slug: "fixture-model",
              name: "Fixture",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "effort",
                    label: "Effort",
                    type: "select",
                    currentValue: "medium",
                    options: [
                      { id: "medium", label: "Medium" },
                      { id: "ultrathink", label: "Ultrathink" },
                    ],
                    promptInjectedValues: ["ultrathink"],
                  },
                ],
              },
            },
          ],
        },
      ]);
      const replyTo = {
        version: 1 as const,
        kind: "response" as const,
        contextId: ComposerContextId.make("response-fixture"),
        label: "Reply",
        itemId: TurnItemId.make("fixture-item"),
        citation: {
          version: 1 as const,
          environmentId: secondEnvironment,
          threadId: ThreadId.make("citation"),
          messageId: MessageId.make("citation"),
          text: "Fixture reply",
          start: 0,
          end: 13,
          prefix: "",
          suffix: "",
        },
      };
      await sendComposerToBox(
        {
          ...input,
          driver: claudeDriver,
          modelSelection: { instanceId: claude, model: "fixture-model" },
          promptEffort: "ultrathink",
        },
        secondEnvironment,
        { ...draft, prompt: "Review this", files: [], replyTo },
        newBoxLaunchAttempt(),
      );
      const launched = mocks.runAtomCommand.mock.calls.at(-1)![2] as {
        input: { message: { text: string }; bootstrap: { createThread: { title: string } } };
      };
      expect(launched.input.message.text).toMatch(/^Ultrathink:\n/);
      expect(collectInlineContextIds(launched.input.message.text)).toContain(replyTo.contextId);
      expect(launched.input.bootstrap.createThread.title).not.toContain("t3-context");
      const beforeStranded = mocks.runAtomCommand.mock.calls.length;
      mocks.executeAtomQuery.mockResolvedValueOnce({ _tag: "Success", value: { links: [] } });
      await expect(
        sendComposerToBox(
          input,
          secondEnvironment,
          {
            ...draft,
            files: [],
            replyTo: {
              ...replyTo,
              citation: { ...replyTo.citation, environmentId: firstEnvironment },
            },
          },
          newBoxLaunchAttempt(),
        ),
      ).rejects.toThrow("Attached thread is on another machine");
      expect(mocks.runAtomCommand.mock.calls.length).toBe(beforeStranded + 1);
      // An expired same-box upload with no local file left fails with a clear per-box error.
      mocks.executeAtomQuery.mockResolvedValueOnce({
        _tag: "Failure",
        error: { _tag: "AssetAttachmentNotFoundError" },
      });
      await expect(
        sendComposerToBox(input, firstEnvironment, draft, newBoxLaunchAttempt()),
      ).rejects.toThrow("Uploaded attachment expired. Remove it and attach it again.");
      // With the local file still present, the expired upload is replaced by a fresh copy.
      mocks.executeAtomQuery.mockResolvedValueOnce({
        _tag: "Failure",
        error: { _tag: "AssetAttachmentNotFoundError" },
      });
      TestXmlHttpRequest.onSend = (request) => request.complete();
      await expect(
        sendComposerToBox(
          input,
          firstEnvironment,
          { ...draft, files: [{ ...file, file: makeFile("restored").file }] },
          newBoxLaunchAttempt(),
        ),
      ).rejects.toThrow("Fixture launch rejected");
      TestXmlHttpRequest.onSend = null;
      const relaunched = mocks.runAtomCommand.mock.calls
        .filter((call) => call[1] === mocks.startTurn)
        .at(-1)![2] as {
        input: { message: { attachments: ReadonlyArray<{ id: string }> } };
      };
      expect(relaunched.input.message.attachments[0]?.id).toBe(
        "pending-environment-1-restored.pdf",
      );
      // A verification that fails (rather than "missing") must not reuse the stored id either:
      // without a local file it is a per-box error, with one the file is re-uploaded.
      mocks.executeAtomQuery.mockResolvedValueOnce({
        _tag: "Failure",
        error: { _tag: "FixtureUnavailableError" },
      });
      await expect(
        sendComposerToBox(input, firstEnvironment, draft, newBoxLaunchAttempt()),
      ).rejects.toThrow(
        "Uploaded attachment could not be verified. Retry when the server reconnects.",
      );
      mocks.executeAtomQuery.mockResolvedValueOnce({
        _tag: "Failure",
        error: { _tag: "FixtureUnavailableError" },
      });
      TestXmlHttpRequest.onSend = (request) => request.complete();
      await expect(
        sendComposerToBox(
          input,
          firstEnvironment,
          { ...draft, files: [{ ...file, file: makeFile("restored").file }] },
          newBoxLaunchAttempt(),
        ),
      ).rejects.toThrow("Fixture launch rejected");
      TestXmlHttpRequest.onSend = null;
      const reverified = mocks.runAtomCommand.mock.calls
        .filter((call) => call[1] === mocks.startTurn)
        .at(-1)![2] as {
        input: { message: { attachments: ReadonlyArray<{ id: string }> } };
      };
      expect(reverified.input.message.attachments[0]?.id).toBe(
        "pending-environment-1-restored.pdf",
      );
      // Only context records the prompt still links to travel to a box.
      const keptThread = {
        version: 1 as const,
        kind: "thread" as const,
        contextId: ComposerContextId.make("thread-kept"),
        label: "Kept thread",
        environmentId: secondEnvironment,
        threadId: ThreadId.make("kept-thread"),
        title: "Kept thread",
      };
      const staleThread = {
        ...keptThread,
        contextId: ComposerContextId.make("thread-stale"),
        label: "Stale thread",
        threadId: ThreadId.make("stale-thread"),
        title: "Stale thread",
      };
      const keptEnvironment = environmentContextRecord(secondEnvironment, "Second box");
      const staleEnvironment = environmentContextRecord(firstEnvironment, "First box");
      await sendComposerToBox(
        input,
        secondEnvironment,
        {
          ...draft,
          files: [],
          prompt: `Review ${formatInlineContextReference(threadContextReference(keptThread))} on ${formatInlineContextReference(environmentContextReference(keptEnvironment))}`,
          threadContexts: [keptThread, staleThread],
          environmentContexts: [keptEnvironment, staleEnvironment],
        },
        newBoxLaunchAttempt(),
      );
      const contextLaunch = mocks.runAtomCommand.mock.calls
        .filter((call) => call[1] === mocks.startTurn)
        .at(-1)![2] as {
        input: {
          message: {
            context?: {
              records: ReadonlyArray<{ readonly kind: string; readonly contextId: string }>;
            };
          };
        };
      };
      const sentRecords = contextLaunch.input.message.context?.records ?? [];
      expect(
        sentRecords.filter((record) => record.kind === "thread").map((r) => r.contextId),
      ).toEqual([keptThread.contextId]);
      expect(
        sentRecords.filter((record) => record.kind === "environment").map((r) => r.contextId),
      ).toEqual([keptEnvironment.contextId]);
      // A referenced machine this box cannot reach is a per-box error, not a silent dead mention.
      const foreignEnvironment = environmentContextRecord(firstEnvironment, "First box");
      const startTurnsBefore = mocks.runAtomCommand.mock.calls.filter(
        (call) => call[1] === mocks.startTurn,
      ).length;
      mocks.executeAtomQuery.mockResolvedValueOnce({ _tag: "Success", value: { links: [] } });
      await expect(
        sendComposerToBox(
          input,
          secondEnvironment,
          {
            ...draft,
            files: [],
            prompt: `Ask ${formatInlineContextReference(environmentContextReference(foreignEnvironment))}`,
            threadContexts: [],
            environmentContexts: [foreignEnvironment],
          },
          newBoxLaunchAttempt(),
        ),
      ).rejects.toThrow("Attached machine is not linked to this box.");
      expect(
        mocks.runAtomCommand.mock.calls.filter((call) => call[1] === mocks.startTurn).length,
      ).toBe(startTurnsBefore);
      // The destination managed-policy ceiling clamps the runtime mode, and the
      // launch carries a title seed so the server generates a thread title.
      Object.assign(environment.serverConfig, {
        managedPolicy: {
          organization: "Fixture",
          limits: { maxRuntimeMode: "auto-accept-edits" },
        },
      });
      await sendComposerToBox(
        { ...input, runtimeMode: "full-access" as const },
        secondEnvironment,
        { ...draft, files: [] },
        newBoxLaunchAttempt(),
      );
      const clamped = mocks.runAtomCommand.mock.calls
        .filter((call) => call[1] === mocks.startTurn)
        .at(-1)![2] as { input: { runtimeMode: string; titleSeed?: string } };
      expect(clamped.input.runtimeMode).toBe("auto-accept-edits");
      expect(clamped.input.titleSeed).toBe("Review this file");
      // No provider-compatible mode under the ceiling is a clear per-box error.
      mocks.readProviders.mockReturnValue([
        {
          instanceId,
          driver,
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00.000Z",
          models: [
            {
              slug: "fixture-model",
              name: "Fixture",
              isCustom: false,
              isDefault: true,
              capabilities: null,
            },
          ],
          supportedRuntimeModes: ["full-access"],
          slashCommands: [],
          skills: [],
        },
      ]);
      await expect(
        sendComposerToBox(
          { ...input, runtimeMode: "full-access" as const },
          secondEnvironment,
          { ...draft, files: [] },
          newBoxLaunchAttempt(),
        ),
      ).rejects.toThrow("No runtime mode is allowed on this box.");
    } finally {
      store.clearComposerContent(draftTarget);
    }
  });

  it("reuploads an expired image while retaining other ready images", async () => {
    const images = [makeImage("first"), makeImage("second")].map((image) => ({
      ...image,
      name: "image.png",
    }));
    let minted = 0;
    mocks.runAtomCommand.mockImplementation(async (_registry, command) => {
      if (command !== mocks.createUploadUrl) return { _tag: "Success", value: undefined };
      const attachmentId = `pending-test-${++minted}`;
      return {
        _tag: "Success",
        value: {
          attachmentId,
          relativeUrl: `/api/attachments/upload/${attachmentId}`,
          expiresAt: 1,
        },
      };
    });
    for (const image of images) startAttachmentUpload({ environmentId: firstEnvironment, image });
    await Promise.resolve();
    const initial = awaitAttachmentUploads(images.map((image) => image.id));
    TestXmlHttpRequest.requests.forEach((request) => request.complete());
    await initial;
    mocks.executeAtomQuery.mockImplementation(
      async (_registry, target: { input: { resource: { attachmentId: string } } }) =>
        target.input.resource.attachmentId === "pending-test-1"
          ? { _tag: "Failure", error: { _tag: "AssetAttachmentNotFoundError" } }
          : { _tag: "Success", value: {} },
    );
    const refreshing = refreshExpiredAttachmentUploads({ environmentId: firstEnvironment, images });
    await vi.waitFor(() => expect(TestXmlHttpRequest.requests).toHaveLength(3));
    TestXmlHttpRequest.requests[2]!.complete();
    await refreshing;
    expect(
      getUploadedAttachments({ environmentId: firstEnvironment, images })?.map((image) => image.id),
    ).toEqual(["pending-test-3", "pending-test-2"]);
    expect(TestXmlHttpRequest.requests).toHaveLength(3);
  });

  it("uploads images immediately and sends attachment references", async () => {
    const image = {
      ...makeImage("image-1"),
      source: {
        kind: "snap-shot" as const,
        capturedAt: "2026-08-24T11:00:00.000Z",
        appName: "Terminal",
        windowTitle: "Tests",
      },
    };
    startAttachmentUpload({ environmentId: firstEnvironment, image });
    await Promise.resolve();

    const request = TestXmlHttpRequest.requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.url).toBe(
      "https://environment.test/api/attachments/upload/pending-environment-1-image-1.png",
    );
    request.progress(1, 3);
    expect(readAttachmentUpload(image.id)).toMatchObject({ status: "uploading", progress: 1 / 3 });

    const settled = awaitAttachmentUploads([image.id]);
    request.complete();
    await settled;

    expect(getUploadedAttachments({ environmentId: firstEnvironment, images: [image] })).toEqual([
      {
        type: "image",
        id: "pending-environment-1-image-1.png",
        name: "image-1.png",
        mimeType: "image/png",
        sizeBytes: 3,
        source: {
          kind: "snap-shot",
          capturedAt: "2026-08-24T11:00:00.000Z",
          appName: "Terminal",
          windowTitle: "Tests",
        },
      },
    ]);

    releaseDraftAttachments([image]);
    expect(readAttachmentUpload(image.id)).toBeUndefined();
    expect(mocks.runAtomCommand).toHaveBeenCalledWith(
      expect.anything(),
      mocks.removeUpload,
      {
        environmentId: firstEnvironment,
        input: { attachmentId: "pending-environment-1-image-1.png" },
      },
      expect.anything(),
    );
  });

  it("preserves the explicit audio target only on the selected clip", async () => {
    const audioPrompt = {
      threadId: ThreadId.make("thread"),
      providerInstanceId: ProviderInstanceId.make("acp"),
    };
    const file = new File([Uint8Array.of(1, 2, 3)], "clip.wav", { type: "audio/wav" });
    const ordinary = { ...makeFile("ordinary"), name: file.name, mimeType: file.type, file };
    const images = [ordinary, { ...ordinary, id: "chosen", audioPrompt }];
    for (const image of images) startAttachmentUpload({ environmentId: firstEnvironment, image });
    await Promise.resolve();
    const settled = awaitAttachmentUploads(images.map(({ id }) => id));
    for (const request of TestXmlHttpRequest.requests) request.complete();
    await settled;
    const uploads = getUploadedAttachments({ environmentId: firstEnvironment, images });
    expect(uploads?.[0]).not.toHaveProperty("audioPrompt");
    expect(uploads?.[1]).toEqual({
      type: "file",
      name: file.name,
      mimeType: file.type,
      sizeBytes: 3,
      id: "pending-environment-1-clip.wav",
      audioPrompt,
    });
  });

  it("persists a background completion's ids to the draft with no composer mounted", async () => {
    const draftId = DraftId.make("draft-background-upload");
    const file = makeFile("background");
    const draftStore = useComposerDraftStore.getState();
    draftStore.addFiles(draftId, [file]);
    try {
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      await Promise.resolve();

      const settled = awaitAttachmentUploads([file.id]);
      TestXmlHttpRequest.requests[0]!.complete();
      await settled;

      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          id: file.id,
          uploadedAttachmentId: "pending-environment-1-background.pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);
    } finally {
      useComposerDraftStore.getState().clearComposerContent(draftId);
    }
  });

  it("turns an expired persisted file into a marker that a re-pick can replace", async () => {
    const draftId = DraftId.make("draft-expired-upload");
    const file: ComposerFileAttachment = {
      ...makeFile("expired"),
      file: null,
      uploadedAttachmentId: "pending-expired-pdf",
      uploadEnvironmentId: firstEnvironment,
    };
    mocks.executeAtomQuery.mockResolvedValueOnce({
      _tag: "Failure",
      error: { _tag: "AssetAttachmentNotFoundError" },
    });
    useComposerDraftStore.getState().addFiles(draftId, [file]);

    try {
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      await awaitAttachmentUploads([file.id]);

      const marker = useComposerDraftStore.getState().getComposerDraft(draftId)?.files[0];
      expect(readAttachmentUpload(file.id)).toBeUndefined();
      expect(marker?.uploadedAttachmentId).toBeUndefined();
      expect(marker?.uploadEnvironmentId).toBeUndefined();
      expect(marker && composerFileNeedsReattach(marker)).toBe(true);

      const replacementBytes = new File([new Uint8Array([1, 2, 3])], file.name, {
        type: file.mimeType,
      });
      const replacement: ComposerFileAttachment = {
        type: "file",
        id: "expired-repicked",
        name: file.name,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        file: replacementBytes,
      };
      useComposerDraftStore.getState().addFiles(draftId, [replacement]);
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        { id: replacement.id, file: replacementBytes },
      ]);

      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: replacement,
        draftTarget: draftId,
      });
      await Promise.resolve();
      const settled = awaitAttachmentUploads([replacement.id]);
      TestXmlHttpRequest.requests[0]!.complete();
      await settled;

      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          id: replacement.id,
          uploadedAttachmentId: "pending-environment-1-expired.pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);
      const removeCalls = mocks.runAtomCommand.mock.calls.filter(
        ([, command]) => command === mocks.removeUpload,
      );
      expect(removeCalls).toEqual([]);
    } finally {
      useComposerDraftStore.getState().clearComposerContent(draftId);
    }
  });

  it("keeps the persisted upload when retrying after a transient verification failure", async () => {
    const draftId = DraftId.make("draft-transient-verification");
    const file: ComposerFileAttachment = {
      ...makeFile("flaky"),
      file: null,
      uploadedAttachmentId: "pending-flaky-pdf",
      uploadEnvironmentId: firstEnvironment,
    };
    mocks.executeAtomQuery.mockResolvedValueOnce({
      _tag: "Failure",
      error: new Error("socket closed"),
    });
    useComposerDraftStore.getState().addFiles(draftId, [file]);

    try {
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      await awaitAttachmentUploads([file.id]);
      expect(readAttachmentUpload(file.id)).toMatchObject({
        status: "failed",
        reason: "Uploaded file could not be verified. Retry when the server reconnects.",
      });
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          uploadedAttachmentId: "pending-flaky-pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);

      retryAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      await awaitAttachmentUploads([file.id]);

      expect(readAttachmentUpload(file.id)).toEqual({
        status: "ready",
        environmentId: firstEnvironment,
        attachmentId: "pending-flaky-pdf",
      });
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          uploadedAttachmentId: "pending-flaky-pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);
      const removeCalls = mocks.runAtomCommand.mock.calls.filter(
        ([, command]) => command === mocks.removeUpload,
      );
      expect(removeCalls).toEqual([]);
    } finally {
      useComposerDraftStore.getState().clearComposerContent(draftId);
    }
  });

  it("does not let stalled uploads block another environment", async () => {
    const images = ["image-a", "image-b", "image-c", "image-d"].map(makeImage);
    for (const image of images) {
      startAttachmentUpload({ environmentId: firstEnvironment, image });
    }
    const otherEnvironmentImage = makeImage("image-other");
    startAttachmentUpload({ environmentId: secondEnvironment, image: otherEnvironmentImage });
    await Promise.resolve();

    expect(TestXmlHttpRequest.requests).toHaveLength(4);
    const otherRequest = TestXmlHttpRequest.requests.find((request) =>
      request.url?.includes("environment-2"),
    );
    expect(otherRequest).toBeDefined();

    for (const request of TestXmlHttpRequest.requests) {
      request.complete();
    }
    await Promise.all([
      ...images.slice(0, 3).map((image) => awaitAttachmentUploads([image.id])),
      awaitAttachmentUploads([otherEnvironmentImage.id]),
    ]);
    await Promise.resolve();
    TestXmlHttpRequest.requests[4]!.complete();
    await awaitAttachmentUploads([images[3]!.id]);
  });

  it("checks the HTTP origin on transport error and auto-retries after route failover, not on HTTP status rejection", async () => {
    const image = makeImage("image-stale-dns");
    const statusImage = makeImage("image-http-500");

    startAttachmentUpload({ environmentId: firstEnvironment, image: statusImage });
    await Promise.resolve();
    const statusSettled = awaitAttachmentUploads([statusImage.id]);
    TestXmlHttpRequest.requests[0]!.complete(500);
    await statusSettled;
    expect(mocks.runAtomCommand).not.toHaveBeenCalledWith(
      expect.anything(),
      mocks.checkHttpOrigin,
      expect.anything(),
      expect.anything(),
    );
    releaseAttachmentUpload(statusImage.id);

    startAttachmentUpload({ environmentId: firstEnvironment, image });
    await Promise.resolve();
    const failedSettled = awaitAttachmentUploads([image.id]);
    TestXmlHttpRequest.requests[1]!.fail();
    await failedSettled;

    expect(readAttachmentUpload(image.id)).toMatchObject({
      status: "failed",
      environmentId: firstEnvironment,
    });
    expect(mocks.runAtomCommand).toHaveBeenCalledWith(
      expect.anything(),
      mocks.checkHttpOrigin,
      firstEnvironment,
      { reportFailure: false, reportDefect: false },
    );

    // Simulates supervisor switching to a working route (connected -> connecting -> connected).
    mocks.readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://renamed.test/" });
    setConnected(firstEnvironment, false);
    setConnected(firstEnvironment, true);
    await vi.waitFor(() => expect(TestXmlHttpRequest.requests).toHaveLength(3));
    expect(TestXmlHttpRequest.requests[2]!.url).toContain("https://renamed.test/");
    const retriedSettled = awaitAttachmentUploads([image.id]);
    TestXmlHttpRequest.requests[2]!.complete();
    await retriedSettled;
    expect(readAttachmentUpload(image.id)).toMatchObject({
      status: "ready",
      environmentId: firstEnvironment,
    });
  });
});
