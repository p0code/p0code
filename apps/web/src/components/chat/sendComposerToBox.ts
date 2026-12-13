import { boxModel, boxProject } from "./sendComposerToBox.logic";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderDriverKind,
  type RuntimeMode,
  type ThreadId,
  type MessageId,
} from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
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
} from "../../lib/attachmentUploadQueue";
import { buildMessageContext, fileContextReference } from "../../lib/composerContextRecords";
import { removeInlineContextReference } from "../../lib/composerContextReferences";
import { newMessageId, newThreadId, randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readProjects } from "../../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { assetEnvironment } from "../../state/assets";
import { threadEnvironment } from "../../state/threads";
import { readEnvironmentScope, readPreparedConnection } from "../../state/session";
import { resolveFileAttachmentUrl, snapshotComposerSend } from "../ChatView.logic";
import { prepareTurnAttachments } from "./chatViewSend";
import { resolveCompatibleRuntimeMode } from "./runtimeModeConfig";

export interface ComposerBoxesInput {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly draftTarget: ComposerThreadTarget;
  readonly modelSelection: ModelSelection;
  readonly driver: ProviderDriverKind;
  readonly runtimeMode: RuntimeMode;
  readonly onBusyChange: (busy: boolean) => void;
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
  const environment = readEnvironment(environmentId);
  if (environment?.connection.phase !== "connected" || !environment.serverConfig)
    throw new Error(m(msg("Environment disconnected")));
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
    throw new Error(m(msg("This connection cannot change threads or projects.")));
  const projects = readProjects();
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
  const { selection, provider } = boxModel(
    input,
    project,
    readEnvironmentProviders(environmentId) ?? [],
    environment.serverConfig.settings,
  );
  const snapshot = snapshotComposerSend({
    ...draft,
    sendableTerminalContexts: draft.terminalContexts,
  });
  const capabilities = environment.serverConfig.environment.capabilities;
  const supported = snapshot.attachments.filter(
    (attachment) =>
      attachment.type === "image" ||
      (capabilities.attachmentUploads === true &&
        capabilities.fileAttachments !== undefined &&
        attachment.sizeBytes <= capabilities.fileAttachments.maxUploadBytes),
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
  const copies = await Promise.all(
    supported.map(async (attachment) => ({
      ...attachment,
      id: randomUUID(),
      file: attachment.type === "file" ? await attachmentFile(attachment) : attachment.file,
    })),
  );
  try {
    if (capabilities.attachmentUploads) {
      for (const image of copies) startAttachmentUpload({ environmentId, image });
      await awaitAttachmentUploads(copies.map((attachment) => attachment.id));
    }
    const attachments = await prepareTurnAttachments({
      environmentId,
      attachments: copies,
      usesAttachmentUploads: capabilities.attachmentUploads === true,
      draftTarget: input.draftTarget,
    });
    const context = buildMessageContext({
      ...snapshot,
      attachments: supported.map((attachment, index) => ({
        attachment,
        attachmentId: attachments[index]!.id ?? attachment.id,
      })),
    });
    const { threadId } = attempt;
    const runtimeMode = resolveCompatibleRuntimeMode(
      input.runtimeMode,
      provider.supportedRuntimeModes,
    ).mode;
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
            text: messageText || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
            attachments,
            ...(context ? { context } : {}),
          },
          modelSelection: selection,
          runtimeMode,
          interactionMode: "default",
          bootstrap: {
            createThread: {
              projectId: project.id,
              title: snapshot.messageText.slice(0, 100) || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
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
