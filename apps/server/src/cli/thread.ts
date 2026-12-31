import * as NodeUtil from "node:util";

import {
  ModelSelection,
  NonBlankString,
  NonNegativeInt,
  PositiveInt,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadListResult,
  OrchestratorMcpThreadPullRequest,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadSearchInput,
  OrchestratorMcpThreadSearchResult,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadWaitResult,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
  type OrchestratorMcpThreadBackgroundTask,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadListItem,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadStatus,
  type OrchestratorMcpThreadTimelineItem,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import { Argument, CliError, Command, Flag, GlobalFlag } from "effect/cli";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { mcpToolSession, type McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import { isNativeMaintenanceCommand } from "../orchestration-v2/CommandPolicy.ts";
import { expandHomePath } from "../os-jank.ts";
import * as ProcessRunner from "../processRunner.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";
import { readSettingsObject, resolveSettingsPaths } from "./theme.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";

/**
 * Short enough that a run which stops to ask the user something is noticed
 * soon, since `t3_thread_wait` only returns on a terminal run.
 */
const WAIT_SLICE_MS = 15_000;
const WAKE_GRACE_MS = 10_000;
const WAKE_POLL_MS = 500;
const TERMINAL_RUN_STATUSES = new Set<OrchestratorMcpThreadRun["status"]>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);
const READ_PAGE_LIMIT = 100;
const READ_ITEM_MAX_CHARS = 20_000;
const TITLE_MAX_CHARS = 80;

export class ThreadServerNotRunningError extends Schema.TaggedError<ThreadServerNotRunningError>()(
  "ThreadServerNotRunningError",
  { baseDir: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `No running p0code server uses ${this.baseDir}. Start p0code, then retry.`;
  }
}

export class ThreadServerUnreachableError extends Schema.TaggedError<ThreadServerUnreachableError>()(
  "ThreadServerUnreachableError",
  { origin: Schema.String, cause: Schema.Defect() },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    const reason = this.cause instanceof Error ? ` ${this.cause.message}` : "";
    return `Could not reach the p0code server at ${this.origin}.${reason}`;
  }
}

export class ThreadToolFailedError extends Schema.TaggedError<ThreadToolFailedError>()(
  "ThreadToolFailedError",
  { tool: Schema.String, detail: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

/** The server answered that it has no such tool: it predates the tool, or hides it from this session. */
class ThreadToolMissingError extends Schema.TaggedError<ThreadToolMissingError>()(
  "ThreadToolMissingError",
  { tool: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `This p0code server has no ${this.tool} tool. Update p0code, then retry.`;
  }
}

export class ThreadUsageError extends Schema.TaggedError<ThreadUsageError>()("ThreadUsageError", {
  detail: Schema.String,
}) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

export class ThreadProjectNotFoundError extends Schema.TaggedError<ThreadProjectNotFoundError>()(
  "ThreadProjectNotFoundError",
  { identifier: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `No p0code project matches '${this.identifier}'. Pass a project id or a path inside a project.`;
  }
}

/** Exit code 2 lets a script tell "needs a human" apart from a failed run. */
export class ThreadNeedsInputError extends Schema.TaggedError<ThreadNeedsInputError>()(
  "ThreadNeedsInputError",
  { threadId: ThreadId },
) {
  override readonly [Runtime.errorReported] = false;
  override readonly [Runtime.errorExitCode] = 2;

  override get message(): string {
    return `Thread ${this.threadId} is waiting for an answer. Open it in p0code to respond.`;
  }
}

export class ThreadRunEndedError extends Schema.TaggedError<ThreadRunEndedError>()(
  "ThreadRunEndedError",
  { threadId: ThreadId, status: Schema.String, error: Schema.optional(Schema.String) },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    const reason = this.error === undefined ? "." : `: ${this.error}`;
    return `Thread ${this.threadId} stopped with status ${this.status}${reason}`;
  }
}

const ThreadCliError = Schema.Union([
  ThreadServerNotRunningError,
  ThreadServerUnreachableError,
  ThreadToolFailedError,
  ThreadToolMissingError,
  ThreadUsageError,
  ThreadProjectNotFoundError,
  ThreadNeedsInputError,
  ThreadRunEndedError,
]);
const isThreadCliError = Schema.is(ThreadCliError);

/**
 * These errors are expected outcomes for a script, so they print as one line
 * on stderr instead of the runtime's logged stack trace.
 */
export const reportThreadErrors = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapError((error) =>
      isThreadCliError(error) ? Console.error(error.message) : Effect.void,
    ),
  );

const decodeFailureText = Schema.decodeUnknownOption(Schema.fromJsonString(OrchestratorMcpFailure));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
export const printJson = (value: unknown) => Console.log(encodeJson(value));

const ToolResult = Schema.Struct({
  isError: Schema.optional(Schema.Boolean),
  structuredContent: Schema.optional(Schema.Unknown),
  content: Schema.optional(
    Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) })),
  ),
});

const decodeToolResult = Schema.decodeUnknownEffect(ToolResult);

const ProjectListResult = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({ id: ProjectId, title: Schema.String, workspaceRoot: Schema.String }),
  ),
  nextCursor: Schema.NullOr(Schema.Int),
});

const ThreadLaunchResult = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  runId: Schema.NullOr(RunId),
});

const toolFailureDetail = (result: typeof ToolResult.Type) => {
  const text = result.content?.find((part) => part.text !== undefined)?.text ?? "";
  return Option.match(decodeFailureText(text), {
    onNone: () => text || "The tool call failed.",
    onSome: (failure) => failure.message,
  });
};

/** JSON-RPC's invalid params: the arguments failed the tool's schema. */
const INVALID_PARAMS = -32602;
const rpcErrorDetail = (error: { readonly code: number; readonly message: string }) => {
  const message = error.message.replaceAll(/\s*\n\s*/g, " ");
  return error.code === INVALID_PARAMS
    ? `The server refused the arguments: ${message}`
    : `The server refused the request: ${message}`;
};

const makeThreadTools = (session: McpToolSession, origin: string) => {
  const unexpected = (tool: string) =>
    new ThreadToolFailedError({
      tool,
      detail: `The server sent an unexpected ${tool} result. Update the p0 CLI to match the server.`,
    });
  return {
    call: Effect.fn("cli.thread.callTool")(function* <S extends Schema.Decoder<unknown>>(
      tool: string,
      args: Readonly<Record<string, unknown>>,
      schema: S,
    ): Effect.fn.Return<
      S["Type"],
      ThreadServerUnreachableError | ThreadToolFailedError | ThreadToolMissingError
    > {
      const raw = yield* session.call(tool, args).pipe(
        Effect.mapError((cause) =>
          cause.rpcError === undefined
            ? new ThreadServerUnreachableError({ origin, cause })
            : // Effect's MCP server words an unknown or hidden tool exactly this way.
              cause.rpcError.code === -32602 &&
                cause.rpcError.message === `Tool '${tool}' not found`
              ? new ThreadToolMissingError({ tool })
              : new ThreadToolFailedError({ tool, detail: rpcErrorDetail(cause.rpcError) }),
        ),
      );
      const result = yield* decodeToolResult(raw).pipe(Effect.mapError(() => unexpected(tool)));
      if (result.isError === true) {
        return yield* new ThreadToolFailedError({ tool, detail: toolFailureDetail(result) });
      }
      return yield* Schema.decodeUnknownEffect(schema)(result.structuredContent).pipe(
        Effect.mapError(() => unexpected(tool)),
      );
    }),
  };
};
export type ThreadTools = ReturnType<typeof makeThreadTools>;

/**
 * Signs in as a short-lived MCP client of the running server, the same way an
 * outside agent does, and revokes that session when the command ends.
 */
export const withThreadTools = Effect.fn("cli.thread.withThreadTools")(function* <A, E, R>(
  flags: {
    readonly baseDir: Option.Option<string>;
    readonly json: boolean;
    readonly clientLabel?: string;
    readonly access?: "read-only" | "full-access";
  },
  run: (tools: ThreadTools) => Effect.Effect<A, E, R>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: flags.json });
  const minimumLogLevel = flags.json ? "Error" : config.logLevel;
  return yield* Effect.gen(function* () {
    const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
    if (Option.isNone(runtimeState)) {
      return yield* new ThreadServerNotRunningError({ baseDir: config.baseDir });
    }
    const origin = runtimeState.value.origin;
    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const issued = yield* Effect.acquireRelease(
      environmentAuth.issueMcpClientSession({
        label: flags.clientLabel ?? "p0 thread cli",
        // The CLI runs as the machine's owner. New threads still start at
        // the project's default mode, never at this ceiling by default.
        access: flags.access ?? "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
      }),
      (session) =>
        environmentAuth.revokeSession(session.sessionId).pipe(Effect.ignore({ log: true })),
    );
    const session = yield* mcpToolSession({
      endpoint: new URL("/mcp", origin).href,
      authorization: `Bearer ${issued.token}`,
      clientName: "p0-thread-cli",
    }).pipe(Effect.mapError((cause) => new ThreadServerUnreachableError({ origin, cause })));
    return yield* run(makeThreadTools(session, origin));
  }).pipe(
    Effect.scoped,
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
      ),
    ),
  );
});

const readMessageArgument = Effect.fn("cli.thread.readMessage")(function* (argument: string) {
  const text =
    argument === "-"
      ? yield* Stdio.Stdio.pipe(
          Effect.flatMap((stdio) => stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)),
        )
      : argument;
  if (text.trim().length === 0) {
    return yield* new ThreadUsageError({ detail: "The message is empty." });
  }
  return text;
});

const ThreadPullRequestPage = Schema.Struct({
  pullRequests: Schema.Array(
    OrchestratorMcpThreadPullRequest.mapFields(Struct.omit(["watchStartedAt"])),
  ),
  nextCursor: Schema.NullOr(Schema.String),
});

/** Thread results preview at most 5 open pull requests; --json prints every linked one. */
const withAllPullRequests = Effect.fn("cli.thread.withAllPullRequests")(function* <
  T extends Pick<OrchestratorMcpThreadListItem, "threadId" | "pullRequests" | "pullRequestCount">,
>(tools: ThreadTools, thread: T) {
  const preview = thread.pullRequests ?? [];
  if ((thread.pullRequestCount ?? 0) <= preview.length) return thread;
  const linked: Array<(typeof ThreadPullRequestPage.Type)["pullRequests"][number]> = [];
  let cursor: string | null = null;
  do {
    const page: typeof ThreadPullRequestPage.Type = yield* tools.call(
      "list_thread_pull_requests",
      { threadId: thread.threadId, ...(cursor === null ? {} : { cursor }) },
      ThreadPullRequestPage,
    );
    linked.push(...page.pullRequests);
    cursor = page.nextCursor;
  } while (cursor !== null);
  const keyOf = (pr: { host: string; repository: string; number: number }) =>
    `${pr.host}/${pr.repository}#${pr.number}`;
  const previewByKey = new Map(preview.map((pr) => [keyOf(pr), pr]));
  return {
    ...thread,
    pullRequests: linked.map(
      (pr) => previewByKey.get(keyOf(pr)) ?? { ...pr, watchStartedAt: null },
    ),
  };
});

const listAllProjects = Effect.fn("cli.thread.listAllProjects")(function* (tools: ThreadTools) {
  const projects: Array<(typeof ProjectListResult.Type)["projects"][number]> = [];
  let cursor: number | null = 0;
  while (cursor !== null) {
    const page: typeof ProjectListResult.Type = yield* tools.call(
      "t3_project_list",
      { cursor, limit: 100 },
      ProjectListResult,
    );
    projects.push(...page.projects);
    cursor = page.nextCursor;
  }
  return projects;
});

/** The checkouts of the git repository at `directory`, or none outside a repository. */
const listGitCheckouts = Effect.fn("cli.thread.listGitCheckouts")(function* (directory: string) {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const env = unsetInheritedRepositoryEnv(process.env, yield* HostProcess.Platform);
  const list = (args: ReadonlyArray<string>) =>
    processRunner
      .run({
        command: "git",
        args: ["worktree", "list", "--porcelain", ...args],
        cwd: directory,
        env,
      })
      .pipe(
        Effect.option,
        Effect.map((result) =>
          Option.isSome(result) && result.value.code === 0 ? result.value.stdout : undefined,
        ),
      );
  // Pre-2.36 Git rejects worktree list -z; normalize its line output to NUL records.
  const stdout = (yield* list(["-z"])) ?? (yield* list([]))?.replaceAll("\n", "\0") ?? "";
  return stdout.split("\0\0").flatMap((record) => {
    const [first = "", ...attributes] = record.split("\0");
    const prunable = attributes.some((attribute) => attribute.startsWith("prunable"));
    return first.startsWith("worktree ") && !attributes.includes("bare") && !prunable
      ? [first.slice("worktree ".length)]
      : [];
  });
});

const PROJECT_ID_PATTERN =
  /^(?:[a-z][a-z0-9-]*:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A project id, or a path inside a project's folder (deepest project wins).
 * A path inside a git worktree resolves as the same path in the repository's
 * other checkouts.
 */
export const resolveProject = Effect.fn("cli.thread.resolveProject")(function* (
  tools: ThreadTools,
  identifier: string,
) {
  const projects = yield* listAllProjects(tools);
  const byId = projects.find((project) => project.id === identifier);
  if (byId !== undefined) return byId;

  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  // Stored roots keep the path the project was added with, which may pass
  // through a symlink (macOS /tmp), so both sides compare as real paths.
  const realPath = (value: string) =>
    fileSystem.realPath(value).pipe(Effect.orElseSucceed(() => value));
  const requestedPath = path.resolve(
    yield* HostProcess.WorkingDirectory,
    yield* expandHomePath(identifier),
  );
  const resolveExisting = (value: string) =>
    fileSystem.realPath(value).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      Effect.orElseSucceed(() => value),
    );
  const resolvedTarget = yield* resolveExisting(requestedPath);
  // A shell can leave a trailing CR on an id read from a CRLF file. Respect literal
  // paths first, but never treat a padded id as a new file in the cwd's project.
  const trimmedId = identifier.trim();
  if (resolvedTarget === undefined && PROJECT_ID_PATTERN.test(trimmedId)) {
    const project = projects.find((project) => project.id === trimmedId);
    if (project !== undefined) return project;
    return yield* new ThreadProjectNotFoundError({ identifier: trimmedId });
  }
  const target = resolvedTarget ?? requestedPath;
  const roots = yield* Effect.forEach(projects, (project) =>
    Effect.map(resolveExisting(project.workspaceRoot), (resolved) => ({
      project,
      root: resolved ?? project.workspaceRoot,
      absent: resolved === undefined,
    })),
  );
  const contains = (root: string, candidate: string) => {
    const relative = path.relative(root, candidate);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };
  const containingRoots = (candidate: string, originalPath?: string) => {
    // Projects can register the same directory through separate symlinks.
    const matchingPathLength = (root: string) =>
      originalPath !== undefined && contains(root, originalPath) ? root.length : 0;
    return roots
      .filter(({ root }) => contains(root, candidate))
      .toSorted(
        (left, right) =>
          right.root.length - left.root.length ||
          matchingPathLength(right.project.workspaceRoot) -
            matchingPathLength(left.project.workspaceRoot),
      );
  };

  const projectNotFound = () => new ThreadProjectNotFoundError({ identifier });
  const selectProject = Effect.fnUntraced(function* (matches: typeof roots) {
    const [first, second] = matches;
    if (first === undefined) return yield* projectNotFound();
    // A Windows registration can keep different casing from the path returned by realPath.
    const sameRoot = (value: string) => path.relative(first.root, value) === "";
    if (!second || !sameRoot(second.root) || contains(first.project.workspaceRoot, requestedPath)) {
      return first.project;
    }
    // An unregistered symlink can lead into a folder registered under several names.
    // Prefer the physical path if registered, never the first alias in list order.
    const tied = matches.filter(({ root }) => sameRoot(root));
    const physical = tied.find(({ project }) => sameRoot(project.workspaceRoot));
    if (physical) return physical.project;
    const names = tied.map(({ project }) => `${project.title} (${project.id})`);
    return yield* new ThreadUsageError({
      detail: `'${identifier}' matches several projects: ${names.join(", ")}. Pass a project id instead.`,
    });
  });
  const containing = containingRoots(target, requestedPath);
  if (resolvedTarget !== undefined && containing.length > 0) {
    return yield* selectProject(containing);
  }
  const containingMatch = containing[0];
  const statIfExists = (value: string) =>
    fileSystem.stat(value).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      Effect.mapError(projectNotFound),
    );
  // Git needs an existing cwd, so a path that doesn't exist yet resolves
  // through its nearest existing ancestor.
  let existing = target;
  let info = yield* statIfExists(existing);
  while (info === undefined) {
    const parent = path.dirname(existing);
    if (parent === existing) return yield* projectNotFound();
    existing = parent;
    info = yield* statIfExists(existing);
  }
  let gitDirectory = info.type === "File" ? path.dirname(target) : target;
  let checkoutTarget = target;
  if (resolvedTarget === undefined || existing !== target) {
    if (existing !== target && info.type !== "Directory") return yield* projectNotFound();
    gitDirectory = yield* realPath(existing);
    checkoutTarget = path.join(gitDirectory, path.relative(existing, target));
    if (info.type === "File") gitDirectory = path.dirname(gitDirectory);
    const canonical = containingRoots(checkoutTarget, requestedPath);
    if (canonical[0] !== undefined) {
      // A registration whose own root is absent only matches by spelling; keep it unless the
      // canonical match is closer.
      const depth = (root: string, candidate: string) => {
        const relative = path.relative(root, candidate);
        return relative === "" ? 0 : relative.split(path.sep).length;
      };
      return containingMatch?.absent &&
        depth(containingMatch.root, target) <= depth(canonical[0].root, checkoutTarget)
        ? containingMatch.project
        : yield* selectProject(canonical);
    }
  }
  if (containingMatch?.absent) return containingMatch.project;
  const listed = yield* listGitCheckouts(gitDirectory).pipe(
    Effect.flatMap((paths) => Effect.forEach(paths, realPath)),
    Effect.provide(ProcessRunner.layer),
  );
  const ownCheckout = listed
    .filter((checkout) => contains(checkout, checkoutTarget))
    .toSorted((left, right) => right.length - left.length)[0];
  if (ownCheckout === undefined) {
    return yield* projectNotFound();
  }
  const relative = path.relative(ownCheckout, checkoutTarget);
  const matches = new Map<ProjectId, (typeof projects)[number]>();
  for (const checkout of listed) {
    if (checkout === ownCheckout) continue;
    const checkoutMatches = containingRoots(path.join(checkout, relative));
    const deepestLength = checkoutMatches[0]?.root.length;
    for (const { project, root } of checkoutMatches) {
      if (root.length !== deepestLength) break;
      matches.set(project.id, project);
    }
  }
  const [match, ...others] = matches.values();
  if (match === undefined) {
    return yield* projectNotFound();
  }
  if (others.length > 0) {
    const names = [match, ...others].map((project) => `${project.title} (${project.id})`);
    return yield* new ThreadUsageError({
      detail: `'${identifier}' is in a git worktree shared by several projects: ${names.join(", ")}. Pass a project id instead.`,
    });
  }
  return match;
});

/** Every item on a timeline view, oldest first. */
const readTimeline = Effect.fn("cli.thread.readTimeline")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  view: "messages" | "activity",
) {
  const items: Array<OrchestratorMcpThreadTimelineItem> = [];
  let afterPosition: number | null = -1;
  let page: OrchestratorMcpThreadReadResult;
  do {
    page = yield* tools.call(
      "t3_thread_read",
      {
        threadId,
        view,
        limit: READ_PAGE_LIMIT,
        maxCharsPerItem: READ_ITEM_MAX_CHARS,
        runLimit: 1,
        afterPosition,
      },
      OrchestratorMcpThreadReadResult,
    );
    items.push(...page.items);
    afterPosition = page.nextPosition;
  } while (page.hasMore && afterPosition !== null);
  return { thread: page.thread, items };
});

// After a reconnect, the provider's withdrawn draft can sort after the reply that replaced it.
const isWithdrawnReply = (item: OrchestratorMcpThreadTimelineItem) =>
  item.type === "assistant_message" && item.status === "cancelled" && item.text === "";

/**
 * The latest `count` user and assistant messages, oldest first. Positions
 * count every timeline item, so the read starts near the end and widens
 * backward only while tool and plan items leave too few messages.
 */
export const readLatestMessages = Effect.fn("cli.thread.readLatestMessages")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  count: number,
) {
  let { thread } = yield* tools.call(
    "t3_thread_read",
    { threadId, limit: 1, runLimit: 1 },
    OrchestratorMcpThreadReadResult,
  );
  if (count === 0) return { thread, messages: [] };
  let messages: Array<OrchestratorMcpThreadTimelineItem> = [];
  // The newest window has no upper bound, so items added since the first
  // read are still shown.
  let before: number | undefined;
  let start = thread.itemCount;
  let span = Math.max(count, READ_PAGE_LIMIT);
  do {
    const end = before;
    start = Math.max(0, start - span);
    const window: Array<OrchestratorMcpThreadTimelineItem> = [];
    let afterPosition = start - 1;
    let page: OrchestratorMcpThreadReadResult;
    do {
      page = yield* tools.call(
        "t3_thread_read",
        {
          threadId,
          view: "messages",
          limit: READ_PAGE_LIMIT,
          maxCharsPerItem: READ_ITEM_MAX_CHARS,
          runLimit: 1,
          afterPosition,
        },
        OrchestratorMcpThreadReadResult,
      );
      window.push(
        ...page.items.filter(
          (item) =>
            (item.type === "user_message" || item.type === "assistant_message") &&
            !isWithdrawnReply(item) &&
            (end === undefined || item.position < end),
        ),
      );
      afterPosition = page.nextPosition ?? Number.POSITIVE_INFINITY;
    } while (page.hasMore && afterPosition < (end ?? Number.POSITIVE_INFINITY) - 1);
    // Only the first read carries pull request previews; later pages omit them.
    thread = Object.assign({}, thread, page.thread);
    // A window can hold the whole --messages count, too many to spread as arguments.
    messages = window.concat(messages);
    before = start;
    span *= 2;
  } while (messages.length < count && start > 0);
  return { thread, messages: messages.slice(Math.max(0, messages.length - count)) };
});

/** Item text past the read's per-item cap. */
const readFullText = Effect.fn("cli.thread.readFullText")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  item: OrchestratorMcpThreadTimelineItem,
) {
  let text = item.text ?? "";
  let nextTextOffset = item.textTruncated ? (item.nextTextOffset ?? null) : null;
  while (nextTextOffset !== null) {
    const page = yield* tools.call(
      "t3_thread_read",
      {
        threadId,
        itemId: item.itemId,
        textOffset: nextTextOffset,
        runLimit: 1,
        maxCharsPerItem: READ_ITEM_MAX_CHARS,
      },
      OrchestratorMcpThreadReadResult,
    );
    const chunk = page.items.find((candidate) => candidate.itemId === item.itemId);
    if (chunk === undefined) break;
    text += chunk.text ?? "";
    nextTextOffset = chunk.textTruncated ? (chunk.nextTextOffset ?? null) : null;
  }
  return text;
});

/** The run's last assistant message, or its last error when it did not complete. */
const runResultText = Effect.fn("cli.thread.runResultText")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  runId: RunId,
  type: "assistant_message" | "error",
) {
  const { items } = yield* readTimeline(
    tools,
    threadId,
    type === "assistant_message" ? "messages" : "activity",
  );
  const item = items.findLast(
    (candidate) =>
      candidate.runId === runId && candidate.type === type && !isWithdrawnReply(candidate),
  );
  return item === undefined ? null : yield* readFullText(tools, threadId, item);
});

/** The latest run's last error once it ended without completing, else null. */
const latestRunError = Effect.fn("cli.thread.latestRunError")(function* (
  tools: ThreadTools,
  thread: Pick<OrchestratorMcpThreadDetail, "threadId" | "status" | "latestRunId">,
) {
  const { status, latestRunId } = thread;
  if (latestRunId === null || status === "idle" || status === "completed") return null;
  if (!TERMINAL_RUN_STATUSES.has(status)) return null;
  return yield* runResultText(tools, thread.threadId, latestRunId, "error");
});

type WaitOutcome =
  | {
      readonly type: "ended";
      readonly runId: RunId | null;
      readonly status: OrchestratorMcpThreadStatus;
      readonly output?: Schema.Json;
    }
  | { readonly type: "needs_input" };

/**
 * Whether the thread has nothing left to do: no active run and no delegated
 * or background work. Only then is the work a later wait settles on this
 * send's own.
 */
const threadIsIdle = Effect.fn("cli.thread.threadIsIdle")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
) {
  const waited = yield* tools.call(
    "t3_thread_wait",
    { threadId, timeoutMs: 1, untilDelegatedWorkSettled: true },
    OrchestratorMcpThreadWaitResult,
  );
  return !waited.timedOut;
});

/**
 * The runs after `runId`, and whether one holds a message someone sent.
 * Background work wakes a run with a notification, never a user message, so
 * such a run is another request and its reply is not this one's.
 */
const runsAfter = Effect.fn("cli.thread.runsAfter")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  runId: RunId,
) {
  const { recentRuns } = yield* tools.call(
    "t3_thread_read",
    { threadId, limit: 1, runLimit: 50 },
    OrchestratorMcpThreadReadResult,
  );
  const own = recentRuns.find((run) => run.runId === runId);
  if (own === undefined) return { later: [], sent: true };
  const later = recentRuns.filter((run) => run.ordinal > own.ordinal);
  if (later.length === 0) return { later, sent: false };
  const { items } = yield* readTimeline(tools, threadId, "messages");
  const sent = items.some(
    (item) => item.type === "user_message" && later.some((run) => run.runId === item.runId),
  );
  return { later, sent };
});

/**
 * Waits for this exact run, following a restart to its continuation, so a
 * message another client sends meanwhile cannot stand in for its result.
 * With `followWakes`, a completed run is followed further to the runs its
 * background work wakes, as long as no one else sends to the thread.
 */
export const waitForRun = Effect.fn("cli.thread.waitForRun")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  runId: RunId,
  followWakes = false,
) {
  const waitSlice = (timeoutMs: number, untilDelegatedWorkSettled?: true) =>
    tools.call(
      "t3_thread_wait",
      {
        threadId,
        runId,
        timeoutMs,
        ...(untilDelegatedWorkSettled ? { untilDelegatedWorkSettled } : {}),
      },
      OrchestratorMcpThreadWaitResult,
    );
  const ended = (waited: OrchestratorMcpThreadWaitResult) =>
    ({
      type: "ended",
      runId: waited.runId,
      status: waited.status,
      ...(waited.output === undefined ? {} : { output: waited.output }),
    }) satisfies WaitOutcome;
  const ownRun = Effect.gen(function* () {
    while (true) {
      const waited = yield* waitSlice(WAIT_SLICE_MS);
      if (!waited.timedOut) return ended(waited);
      // A pending request on this run, or on an earlier run this one is queued
      // behind, blocks it until someone answers.
      const { thread } = yield* tools.call(
        "t3_thread_read",
        { threadId, limit: 1, runLimit: 1 },
        OrchestratorMcpThreadReadResult,
      );
      if (thread.pendingRequestCount > 0) {
        // The count is thread-wide: if this run ended since the slice, the
        // request belongs to a later run.
        const recheck = yield* waitSlice(1);
        return recheck.timedOut ? ({ type: "needs_input" } satisfies WaitOutcome) : ended(recheck);
      }
    }
  });
  const outcome = yield* ownRun;
  if (!followWakes || outcome.type !== "ended" || outcome.status !== "completed") return outcome;
  const finalRunId = outcome.runId ?? runId;
  // A provider records the run that background work wakes only after that
  // work has ended, so the thread briefly looks settled in between.
  const wakeRunRecorded = Effect.gen(function* () {
    for (let waited = 0; waited < WAKE_GRACE_MS; waited += WAKE_POLL_MS) {
      yield* Effect.sleep(WAKE_POLL_MS);
      const after = yield* runsAfter(tools, threadId, finalRunId);
      if (after.sent) return false;
      if (after.later.length > 0) return true;
    }
    return false;
  });
  let workOutlivedRun = false;
  while (true) {
    const waited = yield* waitSlice(WAIT_SLICE_MS, true);
    // `resultRun` is the thread's latest finished run, whoever sent it.
    const result = waited.timedOut ? undefined : waited.resultRun;
    // A later run can submit the result the asked run owes, so read it again.
    const settled = waited.output === undefined ? outcome : { ...outcome, output: waited.output };
    const after = yield* runsAfter(tools, threadId, finalRunId);
    if (after.sent) return settled;
    if (!waited.timedOut) {
      if (result !== undefined && after.later.some((run) => run.runId === result.runId)) {
        // A run that work woke was not asked for the result; the run before it holds it.
        return {
          type: "ended",
          runId: result.runId,
          status: result.status,
          ...(settled.output === undefined ? {} : { output: settled.output }),
        } satisfies WaitOutcome;
      }
      if (!workOutlivedRun) return settled;
      if (after.later.some((run) => !TERMINAL_RUN_STATUSES.has(run.status))) continue;
      if (after.later.length === 0 && (yield* wakeRunRecorded)) continue;
      return settled;
    }
    workOutlivedRun = true;
    const { thread } = yield* tools.call(
      "t3_thread_read",
      { threadId, limit: 1, runLimit: 1 },
      OrchestratorMcpThreadReadResult,
    );
    // Earlier runs have ended, so the request is on a run this one's work woke.
    if (thread.pendingRequestCount > 0) return { type: "needs_input" } satisfies WaitOutcome;
  }
});

/**
 * With --json the result always reaches stdout, so a script keeps the thread
 * id even when the run fails.
 */
export const finishRun = Effect.fn("cli.thread.finishRun")(function* (
  tools: ThreadTools,
  input: {
    readonly threadId: ThreadId;
    readonly runId: RunId | undefined;
    readonly json: boolean;
    readonly followWakes: boolean;
  },
) {
  // Let the server skip held messages, then pin the run across wait slices even if another client sends.
  const latest =
    input.runId === undefined
      ? yield* tools.call(
          "t3_thread_wait",
          { threadId: input.threadId, timeoutMs: 1 },
          OrchestratorMcpThreadWaitResult,
        )
      : undefined;
  const target = input.runId ?? latest?.runId;
  if (target == null) {
    return yield* new ThreadUsageError({
      detail: `Thread ${input.threadId} has no run to wait for. Held messages are skipped.`,
    });
  }
  const outcome =
    latest && !latest.timedOut
      ? { type: "ended" as const, ...latest }
      : yield* waitForRun(tools, input.threadId, target, input.followWakes);
  const runId = outcome.type === "ended" ? (outcome.runId ?? target) : target;
  const status = outcome.type === "ended" ? outcome.status : "waiting";
  const reply =
    status === "completed"
      ? yield* runResultText(tools, input.threadId, runId, "assistant_message")
      : null;
  const error =
    status === "completed" || status === "waiting"
      ? null
      : yield* runResultText(tools, input.threadId, runId, "error");
  if (input.json) {
    const output = outcome.type === "ended" ? outcome.output : undefined;
    yield* printJson({
      threadId: input.threadId,
      runId,
      status,
      reply,
      error,
      ...(output === undefined ? {} : { output }),
    });
  } else if (reply !== null) {
    yield* Console.log(reply);
  }
  if (outcome.type === "needs_input") {
    return yield* new ThreadNeedsInputError({ threadId: input.threadId });
  }
  if (status !== "completed") {
    return yield* new ThreadRunEndedError({
      threadId: input.threadId,
      status,
      ...(error === null ? {} : { error }),
    });
  }
});

const titleGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const titleFromMessage = (message: string) => {
  const firstLine =
    message
      .trim()
      .split(/[\r\n\u2028\u2029]/, 1)[0]
      ?.trim() ?? "";
  if (firstLine.length <= TITLE_MAX_CHARS) return firstLine;
  const kept: string[] = [];
  let length = 0;
  let next = "";
  for (const { segment } of titleGraphemes.segment(firstLine)) {
    if (length + segment.length > TITLE_MAX_CHARS - 1) {
      next = segment;
      break;
    }
    kept.push(segment);
    length += segment.length;
  }
  // Some marks, such as Myanmar vowel signs, start their own grapheme; never cut one off its letter.
  while (kept.length > 0 && /^\p{M}/u.test(next)) next = kept.pop() ?? "";
  return `${kept.join("").trimEnd()}…`;
};

/** A title read off a `/compact` message was not chosen, so the next real message names the thread. */
const launchTitle = (title: Option.Option<string>, message: string) =>
  Option.match(title, {
    onSome: (title) => ({ title, generateTitle: false }),
    onNone: () => ({
      title: titleFromMessage(message),
      generateTitle: isNativeMaintenanceCommand({ text: message, attachments: [] }),
    }),
  });

const launchWorkspaceStrategy = Effect.fnUntraced(function* (input: {
  readonly local: boolean;
  readonly worktree: Option.Option<string>;
  readonly branch: Option.Option<string>;
}) {
  if (input.local) {
    if (Option.isSome(input.worktree) || Option.isSome(input.branch)) {
      return yield* new ThreadUsageError({
        detail: "--local can't be combined with --worktree or --branch.",
      });
    }
    return { type: "root" as const };
  }
  if (Option.isNone(input.worktree)) {
    if (Option.isSome(input.branch)) {
      return yield* new ThreadUsageError({ detail: "--branch needs --worktree <base-ref>." });
    }
    // The server applies the project's default for new threads.
    return undefined;
  }
  return {
    type: "worktree" as const,
    baseRef: input.worktree.value,
    ...Option.match(input.branch, { onNone: () => ({}), onSome: (branch) => ({ branch }) }),
  };
});

/**
 * Options are model specific, so they need an explicit model. `true` and
 * `false` become booleans because boolean options such as fastMode only match
 * a boolean.
 */
export const launchModelSelection = Effect.fn("cli.thread.launchModelSelection")(function* (input: {
  readonly provider: Option.Option<string>;
  readonly model: Option.Option<string>;
  readonly option: ReadonlyArray<string>;
}) {
  if (Option.isSome(input.provider) !== Option.isSome(input.model)) {
    return yield* new ThreadUsageError({ detail: "--provider and --model go together." });
  }
  if (Option.isNone(input.provider) || Option.isNone(input.model)) {
    if (input.option.length > 0) {
      return yield* new ThreadUsageError({ detail: "--option needs --provider and --model." });
    }
    return undefined;
  }
  const options: Array<{ readonly id: string; readonly value: string | boolean }> = [];
  for (const entry of input.option) {
    const separator = entry.indexOf("=");
    const id = separator < 0 ? "" : entry.slice(0, separator).trim();
    const value = separator < 0 ? "" : entry.slice(separator + 1).trim();
    if (id.length === 0 || value.length === 0) {
      return yield* new ThreadUsageError({ detail: `--option '${entry}' is not id=value.` });
    }
    if (options.some((option) => option.id === id)) {
      return yield* new ThreadUsageError({ detail: `--option ${id} is given more than once.` });
    }
    options.push({ id, value: value === "true" ? true : value === "false" ? false : value });
  }
  return {
    instanceId: input.provider.value,
    model: input.model.value,
    ...(options.length === 0 ? {} : { options }),
  };
});

export const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Print JSON instead of text."),
  Flag.withDefault(false),
);
const waitFlag = Flag.Boolean("wait").pipe(
  Flag.withDescription(
    "Wait for the agent to finish and print its reply. Exits 1 if the run fails and 2 if it waits for an answer.",
  ),
  Flag.withDefault(false),
);
const outputSchemaFlag = Flag.String("output-schema").pipe(
  Flag.withDescription(
    "File holding a JSON Schema. The agent must return data matching it; --wait --json prints it as `output`.",
  ),
  Flag.optional,
);
const decodeOutputSchema = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);
const readOutputSchema = Effect.fn("cli.thread.readOutputSchema")(function* (
  path: Option.Option<string>,
) {
  if (Option.isNone(path)) return {};
  const fileSystem = yield* FileSystem.FileSystem;
  const usage = () =>
    new ThreadUsageError({ detail: `${path.value} does not hold a JSON Schema object.` });
  const text = yield* fileSystem
    .readFileString(yield* expandHomePath(path.value))
    .pipe(Effect.mapError(usage));
  return { outputSchema: yield* decodeOutputSchema(text).pipe(Effect.mapError(usage)) };
});
const messageArgument = Argument.String("message").pipe(
  Argument.withDescription("Message for the agent, or - to read it from stdin."),
);
const threadArgument = Argument.String("thread").pipe(Argument.withDescription("Thread id."));

const decodeThreadIdValue = Schema.decodeUnknownEffect(ThreadId);
const decodeTitle = Schema.decodeUnknownEffect(TrimmedNonEmptyString);
const decodeThreadId = (value: string) =>
  decodeThreadIdValue(value.trim()).pipe(
    Effect.mapError(() => new ThreadUsageError({ detail: `'${value}' is not a thread id.` })),
  );

const threadSearchCommand = Command.make("search", {
  ...projectLocationFlags,
  query: Argument.String("query").pipe(
    Argument.withSchema(OrchestratorMcpThreadSearchInput.fields.query),
    Argument.withDescription(
      "Title, branch, pull request, project or message text (2–200 characters).",
    ),
  ),
  project: Flag.String("project").pipe(
    Flag.withSchema(TrimmedNonEmptyString),
    Flag.withDescription(
      "Search only this project by id or path. Defaults to all projects on this host.",
    ),
    Flag.optional,
  ),
  limit: Flag.Int("limit").pipe(
    Flag.withSchema(Schema.requiredKey(OrchestratorMcpThreadSearchInput.fields.limit)),
    Flag.withDescription("Maximum matches to return, from 1 to 50. Defaults to 10."),
    Flag.withDefault(10),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Find active threads by project, title, branch, pull request or message.",
  ),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, access: "read-only" },
      Effect.fn("cli.thread.search")(function* (tools) {
        const project = Option.isSome(flags.project)
          ? yield* resolveProject(tools, flags.project.value)
          : undefined;
        const { matches } = yield* tools.call(
          "t3_thread_search",
          {
            query: flags.query,
            limit: flags.limit,
            ...(project ? { projectId: project.id } : {}),
          },
          OrchestratorMcpThreadSearchResult,
        );
        if (flags.json) return yield* printJson(matches);
        if (matches.length === 0) return yield* Console.log("No matching threads.");
        const projects = project ? [project] : yield* listAllProjects(tools);
        const titles = new Map(projects.map(({ id, title }) => [id, title]));
        const singleLine = (value: string) =>
          NodeUtil.stripVTControlCharacters(value).replaceAll(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ");
        for (const match of matches) {
          const name = titles.get(match.projectId) ?? match.projectId;
          yield* Console.log(singleLine(`${match.threadId}  [${name}] ${match.title}`));
          if (match.snippet) {
            yield* Console.log(`  ${match.source}  ${singleLine(match.snippet)}`);
          }
        }
      }),
    ).pipe(reportThreadErrors),
  ),
);

const threadListCommand = Command.make("list", {
  ...projectLocationFlags,
  project: Flag.String("project").pipe(
    Flag.withSchema(NonBlankString),
    Flag.withDescription("Project id or a path inside the project. Defaults to this directory."),
    Flag.optional,
  ),
  allProjects: Flag.Boolean("all-projects").pipe(
    Flag.withDescription("List threads across all projects on this server."),
    Flag.withDefault(false),
  ),
  needsInput: Flag.Boolean("needs-input").pipe(
    Flag.withDescription("Show only threads waiting for an answer or approval."),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("List threads, newest first."),
  Command.validate(({ project, allProjects }) =>
    allProjects && Option.isSome(project)
      ? Effect.fail(
          new CliError.ValidationError({ message: "Choose either --project or --all-projects." }),
        )
      : Effect.void,
  ),
  Command.withHandler((flags) =>
    withThreadTools(
      flags,
      Effect.fn("cli.thread.list")(function* (tools) {
        const identifier = Option.getOrElse(flags.project, () => ".");
        const scope = flags.allProjects
          ? { allProjects: true }
          : { projectId: (yield* resolveProject(tools, identifier)).id };
        const threads: Array<OrchestratorMcpThreadListItem> = [];
        let cursor: number | null = 0;
        while (cursor !== null) {
          const page: OrchestratorMcpThreadListResult = yield* tools.call(
            "t3_thread_list",
            { ...scope, includeSubagents: true, limit: 100, cursor },
            OrchestratorMcpThreadListResult,
          );
          threads.push(
            ...page.threads.filter(
              (thread) =>
                thread.relationshipToParent !== "subagent" &&
                (!flags.needsInput || thread.waitingForInput === true),
            ),
          );
          cursor = page.nextCursor;
        }
        if (flags.json) {
          return yield* printJson(
            yield* Effect.forEach(threads, (thread) => withAllPullRequests(tools, thread)),
          );
        }
        const projectTitles =
          flags.allProjects && threads.length > 0
            ? new Map((yield* listAllProjects(tools)).map((project) => [project.id, project.title]))
            : null;
        for (const thread of threads) {
          const status = thread.waitingForInput === true ? "needs input" : thread.status;
          const project = projectTitles
            ? `[${projectTitles.get(thread.projectId) ?? thread.projectId}] `
            : "";
          yield* Console.log(`${thread.threadId}  ${status.padEnd(11)}  ${project}${thread.title}`);
        }
      }),
    ).pipe(reportThreadErrors),
  ),
);

const threadStartCommand = Command.make("start", {
  ...projectLocationFlags,
  project: Argument.String("project").pipe(
    Argument.withSchema(NonBlankString),
    Argument.withDescription("Project id or a path inside the project, such as ."),
  ),
  message: messageArgument,
  title: Flag.String("title").pipe(
    Flag.withDescription("Thread title. Defaults to the message's first line."),
    Flag.optional,
  ),
  generateTitle: Flag.Boolean("generate-title").pipe(
    Flag.withDescription(
      "Generate the thread's title from the message. Until it's ready, the thread shows --title or the first line.",
    ),
    Flag.withDefault(false),
  ),
  provider: Flag.String("provider").pipe(
    Flag.withDescription("Provider instance id from p0 thread models. Pass with --model."),
    Flag.optional,
  ),
  model: Flag.String("model").pipe(
    Flag.withDescription("Model slug. Defaults to the project's default model."),
    Flag.optional,
  ),
  option: Flag.String("option").pipe(
    Flag.withDescription(
      "Model option as id=value (Codex: reasoningEffort=high; Claude: effort=high). Ids depend on the model. Repeat for more. Needs --provider and --model.",
    ),
    Flag.atLeast(0),
  ),
  worktree: Flag.String("worktree").pipe(
    Flag.withDescription(
      "Run in a new git worktree based on this branch, tag, or commit, instead of the project folder.",
    ),
    Flag.optional,
  ),
  branch: Flag.String("branch").pipe(
    Flag.withDescription("Branch name for the new worktree."),
    Flag.optional,
  ),
  local: Flag.Boolean("local").pipe(
    Flag.withDescription("Run in the project folder, even when new threads default to a worktree."),
    Flag.withDefault(false),
  ),
  outputSchema: outputSchemaFlag,
  wait: waitFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Start a thread in a project and print its id."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const message = yield* readMessageArgument(flags.message);
      const output = yield* readOutputSchema(flags.outputSchema);
      const workspaceStrategy = yield* launchWorkspaceStrategy(flags);
      const modelSelection = yield* launchModelSelection(flags);
      const launch = launchTitle(flags.title, message);
      const title = yield* decodeTitle(launch.title).pipe(
        Effect.mapError(() => new ThreadUsageError({ detail: "The title is empty." })),
      );
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.start")(function* (tools) {
          const project = yield* resolveProject(tools, flags.project);
          const launched = yield* tools.call(
            "t3_thread_launch",
            {
              projectId: project.id,
              title,
              ...(flags.generateTitle || launch.generateTitle ? { generateTitle: true } : {}),
              message,
              ...output,
              ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
              ...(modelSelection === undefined ? {} : { modelSelection }),
            },
            ThreadLaunchResult,
          );
          if (flags.wait && launched.runId !== null) {
            if (!flags.json) yield* Console.error(`Thread ${launched.threadId}`);
            return yield* finishRun(tools, {
              threadId: launched.threadId,
              runId: launched.runId,
              json: flags.json,
              followWakes: true,
            });
          }
          yield* flags.json ? printJson(launched) : Console.log(launched.threadId);
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const PendingRequestList = Schema.Struct({ requestIds: Schema.Array(RuntimeRequestId) });
const PendingQuestions = Schema.Struct({
  requestId: RuntimeRequestId,
  questions: Schema.Array(Schema.Struct({ id: Schema.String })),
});
const PendingRequestAnswered = Schema.Struct({ sequence: NonNegativeInt });

const PendingQuestionDetails = Schema.Struct({
  requestId: RuntimeRequestId,
  questions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      header: Schema.String,
      question: Schema.String,
      multiSelect: Schema.optional(Schema.Boolean),
      minSelections: Schema.optional(PositiveInt),
      allowCustomAnswer: Schema.optional(Schema.Boolean),
      required: Schema.optional(Schema.Boolean),
      options: Schema.Array(
        Schema.Struct({
          label: Schema.String,
          description: Schema.String,
          value: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
});

function formatPendingRequest(request: typeof PendingQuestionDetails.Type) {
  const inline = (text: string) =>
    NodeUtil.stripVTControlCharacters(text)
      .replaceAll(/[\s\p{Cc}]+/gu, " ")
      .trim();
  const lines = [`Request ${inline(request.requestId)}`];
  if (request.questions.length === 0) lines.push("  Open p0code to review this request.");
  for (const question of request.questions) {
    const hints = [
      question.multiSelect && "multiple choices allowed",
      question.minSelections !== undefined && `select at least ${question.minSelections}`,
      question.required === false && "optional",
      question.options.length > 0 && question.allowCustomAnswer === false && "listed choices only",
    ].filter(Boolean);
    const suffix = hints.length > 0 ? ` (${hints.join(", ")})` : "";
    lines.push(`  [${inline(question.header)}] ${inline(question.question)}${suffix}`);
    for (const { label, description } of question.options) {
      const detail = description && description !== label ? ` (${inline(description)})` : "";
      lines.push(`    - ${inline(label)}${detail}`);
    }
  }
  return lines.join("\n");
}

const threadQuestionsCommand = Command.make("questions", {
  ...projectLocationFlags,
  thread: threadArgument,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Show pending questions and choices in a thread. Excludes approvals."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      yield* withThreadTools(
        { ...flags, access: "read-only" },
        Effect.fn("cli.thread.questions")(function* (tools) {
          const { requestIds } = yield* tools.call(
            "t3_pending_request",
            { action: "list", threadId },
            PendingRequestList,
          );
          const requests = yield* Effect.forEach(requestIds, (requestId) =>
            tools.call(
              "t3_pending_request",
              { action: "read", threadId, requestId },
              PendingQuestionDetails,
            ),
          );
          if (flags.json) return yield* printJson(requests);
          if (requests.length === 0) return yield* Console.log("No pending questions.");
          yield* Console.log(requests.map(formatPendingRequest).join("\n\n"));
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

/**
 * A run waiting on a question never reaches a message queued behind it, so the
 * message answers the question instead, as the app's composer does.
 */
const answerPendingQuestion = Effect.fn("cli.thread.answerPendingQuestion")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  message: string,
) {
  const { requestIds } = yield* tools.call(
    "t3_pending_request",
    { action: "list", threadId },
    PendingRequestList,
  );
  const [requestId, ...others] = requestIds;
  if (requestId === undefined) return null;
  if (others.length > 0) {
    return yield* new ThreadUsageError({
      detail: `Thread ${threadId} is waiting on ${requestIds.length} questions. Answer them in T3 Code.`,
    });
  }
  const { questions } = yield* tools.call(
    "t3_pending_request",
    { action: "read", threadId, requestId },
    PendingQuestions,
  );
  if (questions.length > 1) {
    return yield* new ThreadUsageError({
      detail: `Thread ${threadId} is waiting on ${questions.length} questions. Answer them in T3 Code.`,
    });
  }
  yield* tools.call(
    "t3_pending_request",
    {
      action: "respond",
      threadId,
      requestId,
      answers: Object.fromEntries(questions.map((question) => [question.id, message])),
    },
    PendingRequestAnswered,
  );
  return requestId;
});

const QueuedMessage = Schema.Struct({
  queuedRunId: RunId,
  text: Schema.String,
  truncated: Schema.Boolean,
});
const QueuePage = Schema.Struct({
  items: Schema.Array(QueuedMessage),
  nextCursor: Schema.NullOr(NonNegativeInt),
});

const listQueuedMessages = Effect.fn("cli.thread.listQueuedMessages")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
) {
  const messages: Array<typeof QueuedMessage.Type> = [];
  let cursor: number | null = 0;
  while (cursor !== null) {
    const page: typeof QueuePage.Type = yield* tools.call(
      "t3_queue",
      { threadId, action: "list", cursor, limit: READ_PAGE_LIMIT },
      QueuePage,
    );
    if (page.nextCursor !== null && page.nextCursor <= cursor) {
      return yield* new ThreadToolFailedError({
        tool: "t3_queue",
        detail: "The server repeated a queue page. Retry the command.",
      });
    }
    messages.push(...page.items);
    cursor = page.nextCursor;
  }
  return messages;
});

const threadQueueCommand = Command.make("queue", {
  ...projectLocationFlags,
  thread: threadArgument,
  run: Flag.String("run").pipe(
    Flag.withSchema(RunId),
    Flag.withDescription("Read one queued message by run ID (up to 16,000 characters)."),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("List queued messages in delivery order with their run IDs."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      yield* withThreadTools(
        { ...flags, access: "read-only" },
        Effect.fn("cli.thread.queue")(function* (tools) {
          if (Option.isSome(flags.run)) {
            const message = yield* tools.call(
              "t3_queue",
              { threadId, action: "read", queuedRunId: flags.run.value },
              QueuedMessage,
            );
            if (flags.json) return yield* printJson(message);
            const text = message.text.replaceAll(/\p{Cc}/gu, (c) =>
              c === "\n" || c === "\t" ? c : "",
            );
            return yield* Console.log(text + (message.truncated ? "\n[truncated]" : ""));
          }
          const messages = yield* listQueuedMessages(tools, threadId);
          if (flags.json) return yield* printJson(messages);
          if (messages.length === 0) return yield* Console.log("No queued messages.");
          for (const message of messages) {
            const preview = message.text.replaceAll(/[\s\p{Cc}]+/gu, " ").trim() || "(no text)";
            const id = message.queuedRunId.replaceAll(/\p{Cc}/gu, "");
            yield* Console.log(`${id}  ${preview}${message.truncated ? " [truncated]" : ""}`);
          }
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const threadSendCommand = Command.make("send", {
  ...projectLocationFlags,
  thread: threadArgument,
  message: messageArgument,
  outputSchema: outputSchemaFlag,
  wait: waitFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Send a message to a thread. A busy thread gets it as its next turn; nothing is interrupted. A thread waiting on a question gets it as the answer.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      const message = yield* readMessageArgument(flags.message);
      const output = yield* readOutputSchema(flags.outputSchema);
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.send")(function* (tools) {
          // Work already running when this is sent is not this message's to wait for.
          const followWakes = flags.wait ? yield* threadIsIdle(tools, threadId) : false;
          const requestId = yield* answerPendingQuestion(tools, threadId, message);
          if (requestId !== null) {
            if (flags.wait) {
              const { thread } = yield* tools.call(
                "t3_thread_read",
                { threadId, limit: 1, runLimit: 1 },
                OrchestratorMcpThreadReadResult,
              );
              const runId = thread.activeRunId ?? thread.latestRunId;
              if (runId !== null) {
                return yield* finishRun(tools, { threadId, runId, json: flags.json, followWakes });
              }
            }
            return yield* flags.json
              ? printJson({ threadId, requestId, delivery: "answered" })
              : Console.log("Answered.");
          }
          const sent = yield* tools.call(
            "t3_thread_send",
            { threadId, message, mode: "queue", ...output },
            OrchestratorMcpThreadSendResult,
          );
          if (flags.wait) {
            return yield* finishRun(tools, {
              threadId,
              runId: sent.runId,
              json: flags.json,
              followWakes,
            });
          }
          yield* flags.json
            ? printJson(sent)
            : Console.log(sent.delivery === "queued" ? "Queued." : "Sent.");
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const threadWaitCommand = Command.make("wait", {
  ...projectLocationFlags,
  thread: threadArgument,
  run: Flag.String("run").pipe(
    Flag.withSchema(RunId),
    Flag.withDescription(
      "Run id from start --json or send --json. Defaults to the latest run that isn't held.",
    ),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Wait for an existing run and print its reply. Exits 1 on failure or stop and 2 when input is needed.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      yield* withThreadTools({ ...flags, access: "read-only" }, (tools) =>
        finishRun(tools, {
          threadId,
          runId: Option.getOrUndefined(flags.run),
          json: flags.json,
          followWakes: false,
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const threadShowCommand = Command.make("show", {
  ...projectLocationFlags,
  thread: threadArgument,
  messages: Flag.Int("messages").pipe(
    Flag.withSchema(NonNegativeInt),
    Flag.withDescription("How many of the latest messages to print."),
    Flag.withDefault(10),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Show a thread's state and its latest messages."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.show")(function* (tools) {
          const { thread, messages: latest } = yield* readLatestMessages(
            tools,
            threadId,
            flags.messages,
          );
          const messages = yield* Effect.forEach(latest, (item) =>
            readFullText(tools, threadId, item).pipe(
              Effect.map((text) => ({
                role:
                  item.type === "assistant_message"
                    ? "assistant"
                    : item.createdBy === "system"
                      ? "system"
                      : "user",
                runId: item.runId,
                createdBy: item.createdBy,
                creationSource: item.creationSource,
                senderThreadId: item.senderThreadId ?? null,
                text,
              })),
            ),
          );
          const error = yield* latestRunError(tools, thread);
          if (flags.json) {
            return yield* printJson({
              thread: yield* withAllPullRequests(tools, thread),
              messages,
              error,
            });
          }
          yield* Console.log(thread.title);
          yield* Console.log(
            [thread.threadId, thread.status, `${thread.providerInstanceId}/${thread.model}`].join(
              "  ",
            ),
          );
          if (thread.worktreePath !== null) {
            yield* Console.log(`${thread.branch ?? "(no branch)"}  ${thread.worktreePath}`);
          }
          if (thread.pendingRequestCount > 0) {
            yield* Console.log(`Waiting for ${thread.pendingRequestCount} answer(s).`);
          }
          if (error !== null) {
            yield* Console.log(`Error: ${error}`);
          }
          for (const entry of messages) {
            yield* Console.log(`\n[${entry.role}]\n${entry.text}`);
          }
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

type ThreadTask = OrchestratorMcpThreadBackgroundTask & {
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly projectId: ProjectId;
  readonly blocking: boolean;
};

export const readThreadTasks = Effect.fn("cli.thread.readThreadTasks")(function* (
  tools: ThreadTools,
  options: { readonly projectId: ProjectId | undefined; readonly blocking: boolean },
) {
  const tasks: ThreadTask[] = [];
  let cursor: number | null = 0;
  while (cursor !== null) {
    const page: OrchestratorMcpThreadListResult = yield* tools.call(
      "t3_thread_list",
      {
        ...(options.projectId === undefined
          ? { allProjects: true }
          : { projectId: options.projectId }),
        includeSubagents: true,
        limit: 100,
        cursor,
      },
      OrchestratorMcpThreadListResult,
    );
    for (const thread of page.threads) {
      for (const task of thread.pendingBackgroundTasks ?? []) {
        const blocking = backgroundWorkHoldsCompletion([task]);
        if (options.blocking && !blocking) continue;
        tasks.push({
          ...task,
          threadId: thread.threadId,
          threadTitle: thread.title,
          projectId: thread.projectId,
          blocking,
        });
      }
    }
    cursor = page.nextCursor;
  }
  return tasks;
});

const taskText = (value: string) => value.replaceAll(/[\s\p{Cc}]+/gu, " ");
const taskPreview = (value: string) => titleFromMessage(taskText(value));

const threadTasksCommand = Command.make("tasks", {
  ...projectLocationFlags,
  project: Flag.String("project").pipe(
    Flag.withSchema(NonBlankString),
    Flag.withDescription("Only this project, by id or a path inside it."),
    Flag.optional,
  ),
  blocking: Flag.Boolean("blocking").pipe(
    Flag.withDescription("Only tasks that hold up thread completion."),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("List pending background tasks across projects on this server."),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, access: "read-only" },
      Effect.fn("cli.thread.tasks")(function* (tools) {
        const project = Option.isSome(flags.project)
          ? yield* resolveProject(tools, flags.project.value)
          : undefined;
        const tasks = yield* readThreadTasks(tools, {
          projectId: project?.id,
          blocking: flags.blocking,
        });
        if (flags.json) return yield* printJson(tasks);
        if (tasks.length === 0) return;
        const projects = project ? [project] : yield* listAllProjects(tools);
        const titles = new Map(projects.map(({ id, title }) => [id, title]));
        let previousThread: ThreadId | undefined;
        for (const task of tasks) {
          if (previousThread !== task.threadId) {
            const title = titles.get(task.projectId) ?? task.projectId;
            yield* Console.log(
              `${taskText(task.threadId)}  [${taskPreview(title)}] ${taskPreview(task.threadTitle)}`,
            );
            previousThread = task.threadId;
          }
          const status = task.blocking ? "blocking" : "nonblocking";
          const child = task.childThreadId ? `  → ${taskText(task.childThreadId)}` : "";
          const description = task.description ? `  ${taskPreview(task.description)}` : "";
          yield* Console.log(
            `  ${status.padEnd(11)}  ${task.kind}  ${taskText(task.taskId)}${child}${description}`,
          );
        }
      }),
    ).pipe(reportThreadErrors),
  ),
);

const ThreadOrganized = Schema.Struct({ sequence: NonNegativeInt });

const makeSettlementCommand = (action: "settle" | "unsettle") =>
  Command.make(action, {
    ...projectLocationFlags,
    thread: threadArgument,
    json: jsonFlag,
  }).pipe(
    Command.withDescription(
      action === "settle"
        ? "Settle a thread so it leaves the active list. A new message brings it back."
        : "Bring a settled thread back to the active list.",
    ),
    Command.withHandler((flags) =>
      Effect.gen(function* () {
        const threadId = yield* decodeThreadId(flags.thread);
        yield* withThreadTools(
          flags,
          Effect.fn("cli.thread.organize")(function* (tools) {
            yield* tools.call("t3_thread_organize", { threadId, action }, ThreadOrganized);
            yield* flags.json
              ? printJson({ threadId, settled: action === "settle" })
              : Console.log(action === "settle" ? "Settled." : "Unsettled.");
          }),
        );
      }).pipe(reportThreadErrors),
    ),
  );

const ThreadModels = Schema.Struct({
  providers: OrchestratorMcpCapabilitiesResult.fields.providers,
});

const threadModelsCommand = Command.make("models", {
  ...projectLocationFlags,
  provider: Flag.String("provider").pipe(
    Flag.withSchema(ProviderInstanceId),
    Flag.withDescription("Only show this exact provider instance id."),
    Flag.optional,
  ),
  search: Flag.String("search").pipe(
    Flag.withSchema(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    Flag.withDescription("Search model ids and labels beyond the server's short list."),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "List provider instances and model ids for p0 thread start on this host.",
  ),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, access: "read-only" },
      Effect.fn("cli.thread.models")(function* (tools) {
        const { providers } = yield* tools.call(
          "orchestrator_capabilities",
          Option.isSome(flags.search) ? { search: flags.search.value } : {},
          ThreadModels,
        );
        const matches = providers.filter(
          (provider) =>
            (Option.isNone(flags.provider) ||
              provider.providerInstanceId === flags.provider.value) &&
            (Option.isNone(flags.search) || provider.models.length > 0),
        );
        if (flags.json) return yield* printJson(matches);
        if (matches.length === 0) return yield* Console.log("No matching providers or models.");
        for (const provider of matches) {
          const { providerInstanceId, displayName, models, constraints, omittedModels } = provider;
          const lines = [
            displayName ? `${providerInstanceId}  (${displayName})` : providerInstanceId,
            ...constraints.map((reason) => `  ! ${reason}`),
            ...models.map((model) => `  ${model.id}${model.label ? `  ${model.label}` : ""}`),
          ];
          if (omittedModels) lines.push(`  … ${omittedModels} more. Narrow with --search.`);
          yield* Console.log(lines.map((line) => line.replaceAll(/\p{Cc}/gu, " ")).join("\n"));
        }
      }),
    ).pipe(reportThreadErrors),
  ),
);

const treeText = (value: string) => value.replaceAll(/[\s\p{Cc}]+/gu, " ");

const readThreadTree = Effect.fn("cli.thread.readTree")(function* (
  tools: ThreadTools,
  rootId: ThreadId,
) {
  let root: OrchestratorMcpThreadListItem | undefined;
  const agents: OrchestratorMcpThreadListItem[] = [];
  let cursor: number | null = 0;
  while (cursor !== null) {
    const page: OrchestratorMcpThreadListResult = yield* tools.call(
      "t3_thread_list",
      { allProjects: true, includeSubagents: true, limit: 100, cursor },
      OrchestratorMcpThreadListResult,
    );
    for (const thread of page.threads) {
      if (thread.threadId === rootId) root = thread;
      else if (thread.relationshipToParent === "subagent") agents.push(thread);
    }
    cursor = page.nextCursor;
  }
  if (root === undefined) {
    return yield* new ThreadUsageError({
      detail: `No unarchived thread with id '${treeText(rootId)}' is listed on this server.`,
    });
  }

  const children = Map.groupBy(agents, (agent) => agent.parentThreadId);
  const pending = [{ thread: root, depth: 0 }];
  const seen = new Set<ThreadId>();
  const rows = [];
  while (pending.length > 0) {
    const { thread, depth } = pending.pop()!;
    if (seen.has(thread.threadId)) continue;
    seen.add(thread.threadId);
    rows.push({
      depth,
      threadId: thread.threadId,
      parentThreadId: thread.parentThreadId,
      projectId: thread.projectId,
      title: thread.title,
      status: thread.status,
      waitingForInput: thread.waitingForInput,
      providerInstanceId: thread.providerInstanceId,
      model: thread.model,
    });
    for (const child of children.get(thread.threadId)?.toReversed() ?? []) {
      pending.push({ thread: child, depth: depth + 1 });
    }
  }
  return rows;
});

const threadTreeCommand = Command.make("tree", {
  ...projectLocationFlags,
  thread: threadArgument,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Show a thread and its nested subagents (enable Subagent tree in the CLI in Labs).",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      const { settingsPath } = yield* resolveSettingsPaths(flags.baseDir);
      const { settings } = yield* readSettingsObject(settingsPath);
      if (settings.threadTreeEnabled !== true) {
        return yield* new ThreadUsageError({
          detail:
            "Enable Subagent tree in the CLI in Settings → Labs → Agents on this server first.",
        });
      }
      const rows = yield* withThreadTools({ ...flags, access: "read-only" }, (tools) =>
        readThreadTree(tools, threadId),
      );
      if (flags.json) return yield* printJson(rows);
      for (const row of rows) {
        const status = row.waitingForInput ? "needs input" : row.status;
        const model = treeText(`${row.providerInstanceId}/${row.model}`);
        const title = titleFromMessage(treeText(row.title));
        yield* Console.log(
          `${"  ".repeat(row.depth)}${treeText(row.threadId)}  ${status.padEnd(11)}  ${model}  ${title}`,
        );
      }
    }).pipe(reportThreadErrors),
  ),
);

const ThreadConfiguration = Schema.Struct({ threadId: ThreadId, modelSelection: ModelSelection });

const threadConfigCommand = Command.make("config", {
  ...projectLocationFlags,
  thread: threadArgument,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Show the saved provider, model, and options for a thread."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.config")(function* (tools) {
          const configuration = yield* tools.call(
            "t3_thread_configure",
            { threadId },
            ThreadConfiguration,
          );
          if (flags.json) {
            return yield* printJson(configuration.modelSelection);
          }
          const { instanceId, model, options = [] } = configuration.modelSelection;
          yield* Console.log(
            [
              `${instanceId}/${model}`,
              ...options.map((option) => `${option.id}=${option.value}`),
            ].join("  "),
          );
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const ThreadRuns = Schema.Struct({ recentRuns: OrchestratorMcpThreadReadResult.fields.recentRuns });

const threadRunsCommand = Command.make("runs", {
  ...projectLocationFlags,
  thread: threadArgument,
  limit: Flag.Int("limit").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
    Flag.withDescription("How many recent runs to list, from 1 to 50. Defaults to 10."),
    Flag.withDefault(10),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("List recent runs with their status, provider and model, newest first."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      yield* withThreadTools(
        { ...flags, access: "read-only" },
        Effect.fn("cli.thread.runs")(function* (tools) {
          // The timeline starts at position zero. Ask for no messages alongside the runs.
          const { recentRuns } = yield* tools.call(
            "t3_thread_read",
            { threadId, beforePosition: 0, limit: 1, runLimit: flags.limit },
            ThreadRuns,
          );
          if (flags.json) return yield* printJson(recentRuns);
          for (const run of recentRuns) {
            const model = `${run.providerInstanceId}/${run.model}`;
            const reported =
              run.executedModel == null
                ? " (unconfirmed)"
                : run.executedModel === run.model
                  ? ""
                  : ` (ran ${run.executedModel})`;
            yield* Console.log(
              [run.runId, run.status.padEnd(11), run.requestedAt, model + reported].join("  "),
            );
          }
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

export const threadCommand = Command.make("thread").pipe(
  Command.withDescription("Start, message, and read threads on the running server."),
  Command.withSubcommands([
    threadQuestionsCommand,
    threadListCommand,
    threadSearchCommand,
    threadTreeCommand,
    threadStartCommand,
    threadQueueCommand,
    threadSendCommand,
    threadWaitCommand,
    threadShowCommand,
    threadConfigCommand,
    threadTasksCommand,
    threadModelsCommand,
    makeSettlementCommand("settle"),
    makeSettlementCommand("unsettle"),
    threadRunsCommand,
  ]),
);
