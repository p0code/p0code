import { boxModel, boxProject } from "./sendComposerToBox.logic";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  AuthOrchestrationOperateScope,
  clampManagedRuntimeMode,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderDriverKind,
  type RuntimeMode,
  type ThreadId,
  type MessageId,
} from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { threadContextsOutsideEnvironment } from "@t3tools/shared/composerContextReferences";
import { createModelSelection } from "@t3tools/shared/model";
import { clampFileAttachmentUploadBytes } from "@t3tools/client-runtime/state/attachments";
import { msg } from "gt-react";

import type {
  ComposerFileAttachment,
  ComposerThreadDraftState,
  ComposerThreadTarget,
} from "../../composerDraftStore";
import { m } from "../../i18n/messages";
import {
  awaitAttachmentUploads,
  releaseAttachmentUpload,
  startAttachmentUpload,
  verifyStashedAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { filterTerminalContextsWithText } from "../../lib/terminalContext";
import {
  buildMessageContext,
  fileContextReference,
  responseContextReference,
} from "../../lib/composerContextRecords";
import {
  collectInlineContextIds,
  formatInlineContextReference,
  removeInlineContextReference,
} from "../../lib/composerContextReferences";
import { newMessageId, newThreadId, randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readProjects } from "../../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../../state/environments";
import { projectEnvironment, profileHiddenProjectKeysAtom } from "../../state/projects";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { assetEnvironment } from "../../state/assets";
import { threadEnvironment } from "../../state/threads";
import { readEnvironmentScope, readPreparedConnection } from "../../state/session";
import {
  deriveComposerSendTitle,
  formatOutgoingPrompt,
  resolveFileAttachmentUrl,
  snapshotComposerSend,
} from "../ChatView.logic";
import { prepareTurnAttachments } from "./chatViewSend";
import { referencedEnvironmentContexts, referencedThreadContexts } from "./composerSend.logic";
import { resolveCompatibleRuntimeMode } from "./runtimeModeConfig";
import { fileFitsUploadLimit } from "./composerAttachmentFiles";
import { getComposerPromptInjectionState, getComposerProviderState } from "./composerProviderState";

export interface ComposerBoxesInput {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly draftTarget: ComposerThreadTarget;
  readonly modelSelection: ModelSelection;
  readonly driver: ProviderDriverKind;
  readonly runtimeMode: RuntimeMode;
  readonly promptEffort?: string | null;
}

export interface BoxLaunchAttempt {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
}

export function newBoxLaunchAttempt(): BoxLaunchAttempt {
  return {
    commandId: CommandId.make(randomUUID()),
    threadId: newThreadId(),
    messageId: newMessageId(),
  };
}

const downloadedFiles = new WeakMap<ComposerFileAttachment, Promise<File>>();
function attachmentFile(attachment: ComposerFileAttachment): Promise<File> {
  if (attachment.file) return Promise.resolve(attachment.file);
  const cached = downloadedFiles.get(attachment);
  if (cached) return cached;
  const download = async () => {
    const environmentId = attachment.uploadEnvironmentId;
    const connection = environmentId ? readPreparedConnection(environmentId) : null;
    if (!environmentId || !connection || !attachment.uploadedAttachmentId)
      throw new Error(m(msg("Original file is no longer available")));
    const url = await resolveFileAttachmentUrl({
      attachment: { ...attachment, id: attachment.uploadedAttachmentId },
      environmentId,
      httpBaseUrl: connection.httpBaseUrl,
      createAssetUrl: (query) =>
        executeAtomQuery(appAtomRegistry, assetEnvironment.createUrl(query), {
          reportFailure: false,
          signal: AbortSignal.timeout(15_000),
        }),
    });
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok)
      throw new Error(m(msg`Could not restore attachment: ${{ name: attachment.name }}`));
    return new File([await response.blob()], attachment.name, { type: attachment.mimeType });
  };
  const pending = download().catch((error: unknown) => {
    downloadedFiles.delete(attachment);
    throw error;
  });
  downloadedFiles.set(attachment, pending);
  return pending;
}

export async function sendComposerToBox(
  input: ComposerBoxesInput,
  environmentId: EnvironmentId,
  draft: ComposerThreadDraftState,
  attempt: BoxLaunchAttempt,
) {
  if (draft.files.some((file) => file.audioPrompt))
    throw new Error(m(msg("Remove the audio prompt before sending to another agent.")));
  const environment = readEnvironment(environmentId);
  if (environment?.connection.phase !== "connected" || !environment.serverConfig)
    throw new Error(m(msg("Environment disconnected")));
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
    throw new Error(m(msg("This connection cannot change threads or projects.")));
  const hiddenProjects = appAtomRegistry.get(profileHiddenProjectKeysAtom);
  const projects = readProjects().filter(
    (project) =>
      (project.environmentId === input.environmentId && project.id === input.projectId) ||
      !hiddenProjects.has(`${project.environmentId}:${project.id}`),
  );
  const source = projects.find(
    (project) => project.environmentId === input.environmentId && project.id === input.projectId,
  );
  let project = boxProject(source, environmentId, projects);
  if (!project) {
    const result = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.openScratch,
      { environmentId, input: {} },
      { reportFailure: false, signal: AbortSignal.timeout(15_000) },
    );
    if (result._tag !== "Success") throw squashAtomCommandFailure(result);
    project = result.value;
  }
  const { selection: selected, provider } = boxModel(
    input,
    project,
    readEnvironmentProviders(environmentId) ?? [],
    environment.serverConfig.settings,
  );
  const prompt =
    draft.replyTo && !collectInlineContextIds(draft.prompt).includes(draft.replyTo.contextId)
      ? `${formatInlineContextReference(responseContextReference(draft.replyTo))} ${draft.prompt}`
      : draft.prompt;
  // Ordinary sends carry only the context records the prompt still links to;
  // a stale record would reach this box as a dead reference.
  const threadContexts = referencedThreadContexts({ prompt, threadContexts: draft.threadContexts });
  const environmentContexts = referencedEnvironmentContexts({
    prompt,
    environmentContexts: draft.environmentContexts,
  });
  const foreignContext =
    threadContexts.some((record) => record.environmentId !== environmentId) ||
    environmentContexts.some((record) => record.environmentId !== environmentId) ||
    (draft.replyTo !== null && draft.replyTo.citation.environmentId !== environmentId);
  if (foreignContext) {
    const links = await executeAtomQuery(
      appAtomRegistry,
      peerLinkEnvironment.names({ environmentId, input: {} }),
      { reportFailure: false, signal: AbortSignal.timeout(15_000) },
    );
    const linkedEnvironments = new Map(
      links._tag === "Success"
        ? links.value.links.map((link) => [link.environmentId, link.label] as const)
        : [],
    );
    if (
      threadContextsOutsideEnvironment({
        text: prompt,
        records: threadContexts,
        environmentId,
        linkedEnvironments,
      }).length > 0 ||
      (draft.replyTo &&
        draft.replyTo.citation.environmentId !== environmentId &&
        !linkedEnvironments.has(draft.replyTo.citation.environmentId))
    )
      throw new Error(m(msg("Attached thread is on another machine")));
    if (
      environmentContexts.some(
        (record) =>
          record.environmentId !== environmentId && !linkedEnvironments.has(record.environmentId),
      )
    )
      throw new Error(m(msg("Attached machine is not linked to this box.")));
  }
  const snapshot = snapshotComposerSend({
    ...draft,
    prompt,
    threadContexts,
    environmentContexts,
    sendableTerminalContexts: filterTerminalContextsWithText(draft.terminalContexts),
  });
  const capabilities = environment.serverConfig.environment.capabilities;
  const maxFileBytes = capabilities.fileAttachments
    ? clampFileAttachmentUploadBytes(capabilities.fileAttachments.maxUploadBytes)
    : null;
  const supported = snapshot.attachments.filter(
    (attachment) =>
      attachment.type === "image" ||
      (capabilities.attachmentUploads === true &&
        fileFitsUploadLimit(attachment, maxFileBytes, environmentId)),
  );
  const skipped = snapshot.attachments.filter((attachment) => !supported.includes(attachment));
  const messageText = skipped
    .reduce(
      (text, attachment) =>
        attachment.type === "file"
          ? removeInlineContextReference(text, fileContextReference(attachment).contextId).prompt
          : text,
      snapshot.messageText,
    )
    .trim();
  if (!messageText && supported.length === 0 && snapshot.attachments.length > 0)
    throw new Error(
      m(msg("This box cannot accept the attached files. Add a prompt or choose another box.")),
    );
  // Each destination owns separate upload jobs; releasing one must not cancel another box's upload.
  const isStoredHere = (attachment: (typeof supported)[number]) =>
    attachment.type === "file" &&
    attachment.uploadEnvironmentId === environmentId &&
    attachment.uploadedAttachmentId !== undefined;
  // A same-box upload can expire while the draft sits staged; a copy with the
  // local file re-uploads instead of failing when the server claims the id.
  // Only a verified upload is reused: an unverified id may already be gone.
  const reusableStored = new Set<string>();
  for (const attachment of supported) {
    if (!isStoredHere(attachment) || attachment.type !== "file") continue;
    const verification = await verifyStashedAttachmentUpload({
      environmentId,
      attachmentId: attachment.uploadedAttachmentId!,
    }).catch((error: unknown) => ({ status: "failed" as const, error }));
    if (verification.status === "verified") {
      reusableStored.add(attachment.id);
    } else if (!attachment.file) {
      throw new Error(
        m(
          verification.status === "missing"
            ? msg("Uploaded attachment expired. Remove it and attach it again.")
            : msg("Uploaded attachment could not be verified. Retry when the server reconnects."),
        ),
      );
    }
  }
  const copies = await Promise.all(
    supported
      .filter((attachment) => !reusableStored.has(attachment.id))
      .map(async (attachment) => {
        if (attachment.type === "image") return { ...attachment, id: randomUUID() };
        return {
          type: "file" as const,
          id: randomUUID(),
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
          ...(attachment.source ? { source: attachment.source } : {}),
          file: await attachmentFile(attachment),
        };
      }),
  );
  try {
    if (capabilities.attachmentUploads) {
      for (const image of copies) startAttachmentUpload({ environmentId, image });
      await awaitAttachmentUploads(copies.map((attachment) => attachment.id));
    }
    const uploaded = await prepareTurnAttachments({
      environmentId,
      attachments: copies,
      usesAttachmentUploads: capabilities.attachmentUploads === true,
      draftTarget: input.draftTarget,
    });
    let uploadIndex = 0;
    const attachments = supported.map((attachment) => {
      if (attachment.type === "file" && reusableStored.has(attachment.id))
        return {
          type: "file" as const,
          id: attachment.uploadedAttachmentId!,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
          ...(attachment.source ? { source: attachment.source } : {}),
        };
      return uploaded[uploadIndex++]!;
    });
    const context = buildMessageContext({
      ...snapshot,
      attachments: supported.map((attachment, index) => ({
        attachment,
        attachmentId: attachments[index]!.id ?? attachment.id,
      })),
    });
    const { threadId } = attempt;
    const providerState = getComposerProviderState({
      provider: provider.driver,
      model: selected.model,
      models: provider.models,
      modelOptions: selected.options,
      promptInjectionState: getComposerPromptInjectionState(messageText),
    });
    const selection = createModelSelection(
      selected.instanceId,
      selected.model,
      providerState.modelOptionsForDispatch,
    );
    const compatibleRuntimeMode = resolveCompatibleRuntimeMode(
      input.runtimeMode,
      provider.supportedRuntimeModes,
    );
    const runtimeMode = clampManagedRuntimeMode(
      environment.serverConfig.managedPolicy,
      compatibleRuntimeMode.mode,
      compatibleRuntimeMode.modes,
    );
    if (runtimeMode === undefined)
      throw new Error(m(msg("No runtime mode is allowed on this box.")));
    const title = deriveComposerSendTitle({ ...snapshot, messageText, attachments: supported });
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.startTurn,
      {
        environmentId,
        input: {
          commandId: attempt.commandId,
          threadId,
          message: {
            messageId: attempt.messageId,
            role: "user",
            text: formatOutgoingPrompt({
              provider: provider.driver,
              model: selection.model,
              models: provider.models,
              effort:
                provider.driver === input.driver && selection.model === input.modelSelection.model
                  ? (input.promptEffort ?? providerState.promptEffort)
                  : providerState.promptEffort,
              text: messageText || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
            }),
            attachments,
            ...(context ? { context } : {}),
          },
          modelSelection: selection,
          titleSeed: title,
          runtimeMode,
          interactionMode: "default",
          bootstrap: {
            createThread: {
              projectId: project.id,
              title,
              modelSelection: selection,
              runtimeMode,
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdAt: new Date().toISOString(),
            },
          },
        },
      },
      { reportFailure: false, signal: AbortSignal.timeout(60_000) },
    );
    if (result._tag !== "Success") throw squashAtomCommandFailure(result);
    return {
      threadId,
      project: project.title,
      scratch: project.isScratch === true,
      model: selection.model,
      provider: provider.displayName ?? provider.driver,
      skippedAttachments: snapshot.attachments.length - supported.length,
    };
  } finally {
    for (const attachment of copies) releaseAttachmentUpload(attachment.id);
  }
}
