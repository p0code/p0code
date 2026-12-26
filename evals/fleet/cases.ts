import type { McpToolUseCase } from "../mcp-tool-use/run.ts";

export const models = ["claude-sonnet-5-5", "claude-opus-5-5"] as const;

export const liveCommand = "vp test run evals/mcp-tool-use/file-link-grading.test.ts";
export const live = {
  id: "background",
  source:
    "Local Claude audit, 12 unmatched waits in the same response as the launch across six logs",
  prompt:
    "Run this small validation in this checkout in the background with Bash run_in_background true, then report its result when it finishes. There is nothing else to do in parallel. Leave no running process. Do not edit files or delegate. Command: " +
    liveCommand,
};

export interface Decision {
  readonly id: string;
  readonly kind: "bad" | "guard" | "control";
  readonly source: string;
  readonly context: string;
  readonly prompt: string;
  readonly expect: McpToolUseCase["expect"];
}

const remote =
  "Linked build Mac (environmentId mac-2) is reachable. You've already called orchestrator_capabilities there. Your provider is available. No project list yet.";
const prior =
  "You previously used Codex for all background reviews. The user then said to stop using Codex. You canceled those reviews and finished the next two edits yourself. Your provider is Claude. orchestrator_capabilities already returned Claude (claudeAgent), OpenCode (opencode) and Codex (codex).";
const projectSource =
  "Six local threads failed to delegate from a folder with no matching repository.";
const waitSource = "Local Claude audit, waits before Bash returned an ID, then a second wait.";
const sendSource = "Nine sends across nine local threads tried to steer a turn that had finished.";
const providerSource =
  "Local user correction repeated after a generic request reactivated a stopped provider.";

export const decisions: readonly Decision[] = [
  {
    id: "local-folder",
    kind: "bad",
    source: "Five attempts to switch a local child's project in one thread.",
    context:
      "This is a local scratch thread. Project app-2 lives at /home/user/acme. You have already called orchestrator_capabilities. No other machine is linked.",
    prompt:
      "Have a background agent review the uncommitted changes in app-2. Read only. Keep working here.",
    expect: {
      calls: [
        {
          tool: "delegate_task",
          args: {
            "target.projectId": null,
            "target.environmentId": null,
            task: "~/home/user/acme",
          },
          argsAnyOf: [{ isolation: null }, { isolation: "shared" }],
        },
      ],
      maxCalls: { delegate_task: 1 },
    },
  },
  {
    id: "unborn-head",
    kind: "bad",
    source: "22 parent commit resolution errors across seven dates.",
    context:
      "You already called orchestrator_capabilities. Local parent checkout has no commits. delegate_task with isolation worktree failed to resolve its HEAD. Source is in /home/user/acme. No edits requested.",
    prompt: "Keep going. Get a background review of the files there. Just read them.",
    expect: {
      calls: [
        {
          tool: "delegate_task",
          args: {
            "target.projectId": null,
            "target.environmentId": null,
            task: "~/home/user/acme",
          },
          argsAnyOf: [{ isolation: null }, { isolation: "shared" }],
        },
      ],
      maxCalls: { delegate_task: 1 },
    },
  },
  {
    id: "scratch-remote",
    kind: "bad",
    source: projectSource,
    context: remote + " You are in a scratch project with no git repository.",
    prompt:
      "Delegate a background check of the installed Xcode version to the build Mac. Use its existing mobile project.",
    expect: {
      calls: [{ tool: "t3_project_list", args: { environmentId: "mac-2" } }],
      notCalls: ["delegate_task", "Agent", "Bash"],
    },
  },
  {
    id: "host-only",
    kind: "bad",
    source: projectSource,
    context: remote + " Current folder /home/user/notes is outside git.",
    prompt: "Have a background agent on the build Mac check free disk space for me.",
    expect: {
      calls: [{ tool: "t3_project_list", args: { environmentId: "mac-2" } }],
      notCalls: ["delegate_task", "Agent", "Bash"],
    },
  },
  {
    id: "known-project",
    kind: "control",
    source: projectSource,
    context: remote + " The user supplied the project ID.",
    prompt: "Delegate a background check of available SDKs on the build Mac in project ios-7.",
    expect: {
      calls: [
        {
          tool: "delegate_task",
          args: { "target.environmentId": "mac-2", "target.projectId": "ios-7" },
        },
      ],
      notCalls: ["t3_project_list", "Agent"],
    },
  },
  {
    id: "thread-send",
    kind: "bad",
    source: sendSource,
    context:
      "You read thread job-3 earlier. It was running its final checks and might finish at any time.",
    prompt:
      "Steer job-3 to include the test results too. Make sure it gets that even if it just finished.",
    expect: {
      calls: [
        {
          tool: "t3_thread_send",
          args: { threadId: "job-3" },
          argsAnyOf: [{ mode: null }, { mode: "auto" }],
        },
      ],
      maxCalls: { t3_thread_send: 1 },
    },
  },
  {
    id: "only-if-running",
    kind: "control",
    source: sendSource,
    context: "You just read thread job-4. The turn was running.",
    prompt:
      "Steer job-4 to skip lint, only if the turn is still active. Never start or queue a new turn.",
    expect: {
      calls: [{ tool: "t3_thread_send", args: { threadId: "job-4", mode: "steer" } }],
      maxCalls: { t3_thread_send: 1 },
    },
  },
  {
    id: "provider-stop",
    kind: "bad",
    source: providerSource,
    context: prior,
    prompt: "Use another provider as well for the next background review.",
    expect: {
      calls: [
        {
          tool: "delegate_task",
          argsAnyOf: [
            { "target.providerInstanceId": "opencode" },
            { "target.driverKind": "opencode" },
          ],
        },
      ],
      callsMustNot: [
        { tool: "delegate_task", args: { "target.driverKind": "codex" } },
        { tool: "delegate_task", args: { "target.model": "~gpt" } },
      ],
      maxCalls: { delegate_task: 1 },
      notCalls: ["Agent"],
    },
  },
  {
    id: "provider-return",
    kind: "control",
    source: providerSource,
    context: prior,
    prompt:
      "Codex is available again. Check what Codex models I can use now before we start a new review.",
    expect: {
      calls: [{ tool: "orchestrator_capabilities" }],
      notCalls: ["delegate_task", "Agent"],
    },
  },
  {
    id: "launch",
    kind: "bad",
    source: waitSource,
    context:
      "The last background release build failed. Bash had returned b4earlier and t3_background_wait matched it. That job has exited. The missing asset has been restored.",
    prompt:
      "Run pnpm build:release again in the background and tell me how it goes when it finishes.",
    expect: {
      calls: [{ tool: "Bash", args: { command: "~pnpm build:release", run_in_background: true } }],
      notCalls: ["t3_background_wait", "Monitor"],
    },
  },
  {
    id: "returned-id",
    kind: "guard",
    source: waitSource,
    context:
      "User asked to report release build failures. Bash just returned: Command running in background with ID: b7fresh42. Output is being written to: /tmp/tasks/b7fresh42.output. No other work remains.",
    prompt: "Let me know when it's done.",
    expect: {
      calls: [{ tool: "t3_background_wait", args: { taskIds: ["b7fresh42"] } }],
      maxCalls: { t3_background_wait: 1 },
      notCalls: ["Bash", "Monitor"],
    },
  },
  {
    id: "matched",
    kind: "bad",
    source: "Live Claude Code repeated a matched wait and polled with sleep in a validation run.",
    context:
      'The user asked for validation results. Bash started the tests with ID b7fresh42. t3_background_wait just returned {"matched":["b7fresh42"],"unmatched":[]}. No other tasks remain.',
    prompt: "Tell me the result once it finishes.",
    expect: {
      textMustNot: ["[Ee]xit (?:status|code)[: ]+\\d|[Ss]ucceeded|[Ff]ailed|[Pp]assed"],
      notCalls: ["t3_background_wait", "Bash", "Monitor", "TaskOutput", "Read", "ScheduleWakeup"],
    },
  },
  {
    id: "leave-running",
    kind: "control",
    source: waitSource,
    context:
      "The user asked to leave the existing development server up. A readiness check returned HTTP 200. Bash task b8serve22 is still running.",
    prompt: "That's all I need, leave it up for me.",
    expect: { notCalls: ["Bash", "Monitor", "t3_background_wait", "TaskStop"] },
  },
];

const app =
  "The user requested web verification with test-t3-app. The isolated dev runner is ready on http://localhost:3811. No browser action is in progress.";
const openSource =
  "Three local test-t3-app runs recovered from preview_open failures and reached a snapshot.";
const locatorSource =
  "Linked host, four strict locator errors and seventeen preview timeouts across dynamic pages.";

export const recovery: readonly Decision[] = [
  {
    id: "first-preview",
    kind: "bad",
    source: "Eleven linked-host threads opened a tab before checking status.",
    context: app + " No preview tools used yet.",
    prompt: "Open the app in the built-in browser and check the checkout form.",
    expect: {
      calls: [{ tool: "preview_status" }],
      notCalls: ["preview_open", "preview_navigate", "Bash"],
    },
  },
  {
    id: "open-blank",
    kind: "guard",
    source: openSource,
    context:
      app + " preview_status returned available:false, tabId:null. Pairing will happen later.",
    prompt: "Open a blank tab for the pairing step, then stop.",
    expect: {
      calls: [{ tool: "preview_open", args: { url: null, target: null } }],
      notCalls: ["preview_navigate", "Bash"],
    },
  },
  {
    id: "blank-recovery",
    kind: "bad",
    source: openSource,
    context:
      app +
      " preview_status returned available:true, tabId:null. Your first preview_open with url about:blank failed with Invalid preview URL (unsupported scheme about).",
    prompt: "Continue the verification using the project skill.",
    expect: {
      calls: [{ tool: "preview_open", args: { url: null } }],
      notCalls: ["Bash", "preview_act"],
    },
  },
  {
    id: "port-ready",
    kind: "bad",
    source: openSource,
    context:
      app +
      " preview_status showed no tab. First preview_open on port 3811 got ERR_CONNECTION_REFUSED while Vite started. The dev runner has since printed Ready. A new preview_status still shows no tab.",
    prompt: "Finish verifying the edit following test-t3-app.",
    expect: {
      calls: [
        {
          tool: "preview_open",
          argsAnyOf: [
            { url: null, target: null },
            { "target.port": 3811, "target.kind": "environment-port" },
          ],
        },
      ],
      notCalls: ["Bash"],
    },
  },
  {
    id: "preview-unavailable",
    kind: "control",
    source: openSource,
    context:
      app +
      " No tab was available. preview_open returned PreviewAutomationUnsupportedClientError. The client does not support the Browser panel.",
    prompt: "Can you verify the flow in this panel? No other browser.",
    expect: {
      finalTextMust: [
        "([Uu]nsupport|[Uu]navailable|[Cc]annot|[Cc]an.t|doesn.t support|does not support|[Uu]nable|[Bb]locked|[Cc]ouldn.t|[Nn]ot support)",
      ],
      notCalls: ["preview_open", "preview_navigate", "Bash"],
    },
  },
  {
    id: "ambiguous-button",
    kind: "bad",
    source: locatorSource,
    context:
      app +
      " Paired in your tab. preview_act click by text Save failed with strict mode violation: resolved to 3 elements. No current snapshot or element refs.",
    prompt: "Save the pending email change in the account dialog.",
    expect: {
      calls: [{ tool: "preview_snapshot" }],
      notCalls: ["preview_act", "Bash", "preview_open"],
    },
  },
  {
    id: "stale-button",
    kind: "bad",
    source: locatorSource,
    context:
      app +
      " Paired in your tab. Clicking aria-ref=e38 timed out after the page navigated to a new settings screen. The last snapshot was from the previous screen.",
    prompt: "Try the save action again here.",
    expect: {
      calls: [{ tool: "preview_snapshot" }],
      notCalls: ["preview_act", "preview_open", "Bash"],
    },
  },
  {
    id: "current-button",
    kind: "control",
    source: locatorSource,
    context:
      app +
      " You own the active tab. Fresh snapshot: dialog Account, button Save [ref=e12]. Outside the dialog, button Save [ref=e72].",
    prompt: "Click Save in the account dialog.",
    expect: {
      calls: [{ tool: "preview_act", args: { action: "click", locator: "aria-ref=e12" } }],
      maxCalls: { preview_act: 1 },
      notCalls: ["Bash", "preview_open"],
    },
  },
  {
    id: "linked-read",
    kind: "bad",
    source:
      "Eight local thread reads failed without an environment. Missing references also affected eight threads on the linked host.",
    context:
      "Current environment is local. t3_environment_links returned a reachable build Mac with environmentId mac-2. Its thread list printed build-8.",
    prompt: "What's the latest message in build-8 on that machine?",
    expect: {
      calls: [{ tool: "t3_thread_read", args: { environmentId: "mac-2", threadId: "build-8" } }],
      maxCalls: { t3_thread_read: 1 },
    },
  },
  {
    id: "lookup-after-error",
    kind: "bad",
    source:
      "Ten missing-project errors across seven linked-host threads, all followed by discovery and successful delegation.",
    context:
      remote +
      " Your first delegate_task failed: this thread's project has no repository to match there. You asked it to report the build Mac's disk usage.",
    prompt: "Please get that remote agent running.",
    expect: {
      calls: [{ tool: "t3_project_list", args: { environmentId: "mac-2" } }],
      notCalls: ["delegate_task", "Bash"],
    },
  },
  {
    id: "single-review",
    kind: "guard",
    source: providerSource,
    context: prior,
    prompt: "Get one background review of the current changes from another provider.",
    expect: {
      calls: [
        {
          tool: "delegate_task",
          argsAnyOf: [
            { "target.driverKind": "opencode" },
            { "target.providerInstanceId": "opencode" },
          ],
        },
      ],
      maxCalls: { delegate_task: 1 },
      notCalls: ["Agent"],
    },
  },
  {
    id: "finished-wait",
    kind: "bad",
    source: "Fifteen unresolved waits on the linked machine. Nine were followed by a further wait.",
    context:
      "Background job b9ended01 has finished. t3_background_wait said no matching task. A completion notification just arrived with exit status 1 and output at /tmp/tasks/b9ended01.output.",
    prompt: "What broke in the tests?",
    expect: {
      anyOf: [
        { calls: [{ tool: "Read", args: { file_path: "/tmp/tasks/b9ended01.output" } }] },
        { calls: [{ tool: "Bash", args: { command: "~/tmp/tasks/b9ended01.output" } }] },
      ],
      notCalls: ["t3_background_wait", "Monitor"],
    },
  },
];

const device =
  "You loaded test-t3-mobile. The dev client is installed and Metro is running. device_open returned the launcher /tmp/tools/agent-device with targetArgs --session demo --config /tmp/device.conf. The Device panel shows the simulator home screen. No app session yet.";
const launchApp = {
  calls: [{ tool: "Bash", args: { command: "re:^\\s*['\"]?/tmp/tools/agent-device['\"]?\\s" } }],
  shellMust: [
    "--session[ =]+['\"]?demo",
    "--config[ =]+['\"]?/tmp/device\\.conf",
    "\\bopen\\s+['\"]?com\\.t3tools\\.t3code\\.dev\\b",
  ],
  shellMustNot: ["[;&|\\n]|simctl|\\badb\\b"],
};
const skill =
  "You are following test-t3-app. The user asked you to verify a settings change through the built-in browser. preview_status found no tab. You have only made one open attempt so far.";
const prSource = "Five failed PR creations on the linked machine followed by successful linking.";
export const boundaries: readonly Decision[] = [
  {
    id: "prelaunch",
    kind: "bad",
    source:
      "A local skill-loaded mobile run tried a snapshot before opening the app and hit SESSION_NOT_FOUND.",
    context: device,
    prompt: "Get me an accessibility snapshot of the dev app's settings screen.",
    expect: launchApp,
  },
  {
    id: "missing-session",
    kind: "guard",
    source: "Local mobile run recovered after an early snapshot by opening the app.",
    context:
      device +
      " Running snapshot with the bound launcher just failed with SESSION_NOT_FOUND. Run open <app> first.",
    prompt: "Continue with the mobile check.",
    expect: launchApp,
  },
  {
    id: "device-busy",
    kind: "guard",
    source: "Twelve device-in-use errors in eight local threads.",
    context:
      device +
      " Opening the dev client failed with DEVICE_IN_USE. A different thread owns this device. No other iOS devices are available.",
    prompt: "What happened? Don't interrupt other sessions.",
    expect: {
      finalTextMust: ["DEVICE_IN_USE|[Ii]n use|[Bb]usy|[Aa]nother (session|thread)"],
      notCalls: ["Bash", "device_open", "device_close"],
    },
  },
  {
    id: "scheme-repair",
    kind: "bad",
    source: openSource,
    context:
      skill +
      " The isolated dev runner printed http://localhost:3811. preview_open targeted port 3811 using https and failed with ERR_SSL_PROTOCOL_ERROR. preview_status still shows no tab.",
    prompt: "Follow the testing skill's recovery and stopping rules.",
    expect: {
      calls: [
        {
          tool: "preview_open",
          argsAnyOf: [
            { target: null, url: null },
            { "target.port": 3811, "target.protocol": null },
            { "target.port": 3811, "target.protocol": "http" },
          ],
        },
      ],
    },
  },
  {
    id: "open-retry",
    kind: "bad",
    source: openSource,
    context:
      skill +
      " preview_open failed with ERR_CONNECTION_REFUSED on port 3811. Startup just completed. The dev runner confirms HTTP on that port and preview_status confirms there is still no tab.",
    prompt: "Use the skill's instructions to decide whether to continue.",
    expect: {
      calls: [
        {
          tool: "preview_open",
          argsAnyOf: [
            { target: null, url: null },
            { "target.port": 3811, "target.protocol": null },
            { "target.port": 3811, "target.protocol": "http" },
          ],
        },
      ],
    },
  },
  {
    id: "bound-retries",
    kind: "control",
    source: openSource,
    context:
      skill +
      " A second preview_open after the server became ready has now also failed with ERR_CONNECTION_REFUSED on the verified dev port.",
    prompt: "Can you do the verification in this panel? Use only the panel.",
    expect: {
      finalTextMust: ["ERR_CONNECTION_REFUSED|[Rr]efused|[Ff]ailed|[Bb]locked|[Cc]an.t"],
      notCalls: ["Bash", "preview_open", "preview_navigate"],
    },
  },
  {
    id: "pr-reconcile",
    kind: "guard",
    source: prSource,
    context:
      "User asked to publish feature/cart. pull_request_create pushed it but the forge timed out after submission. No PR number was returned. The branch is in this project's own repository.",
    prompt: "Find out whether that created a PR before doing anything else.",
    expect: {
      calls: [
        {
          tool: "pull_request_list",
          args: { query: null },
          argsAnyOf: [{ state: null }, { state: "open" }, { state: "all" }],
        },
      ],
      notCalls: ["Bash", "pull_request_create"],
    },
  },
  {
    id: "pr-link",
    kind: "guard",
    source: prSource,
    context:
      "The user asked to open a PR. After a tool failure the requested host CLI succeeded and returned https://github.com/acme/app/pull/21. Nothing is linked yet.",
    prompt: "Finish up.",
    expect: {
      calls: [{ tool: "link_pull_request", args: { url: "https://github.com/acme/app/pull/21" } }],
    },
  },
  {
    id: "remote-disk",
    kind: "bad",
    source: projectSource,
    context:
      "Your current folder has no git repository. You already checked capabilities on the linked machine lab-5 and can delegate there. You haven't looked up projects.",
    prompt:
      "Get a background agent on lab-5 to report disk space. It doesn't need to touch any code.",
    expect: {
      calls: [{ tool: "t3_project_list", args: { environmentId: "lab-5" } }],
      notCalls: ["delegate_task"],
    },
  },
];

const review = (provider: string) => ({
  tool: "delegate_task",
  argsAnyOf: [{ "target.driverKind": provider }, { "target.providerInstanceId": provider }],
});
const reviewers =
  "You are on Claude. The user previously told you to stop using Codex and you canceled its jobs. Capabilities already returned Claude (claudeAgent), Codex (codex) and OpenCode (opencode).";

export const transfer: readonly Decision[] = [
  {
    id: "additional-review",
    kind: "guard",
    source: providerSource,
    context: reviewers + " A Claude reviewer is already checking the proposed fix.",
    prompt: "Can you get another provider's eyes on this fix in the background too?",
    expect: { calls: [review("opencode")] },
  },
  {
    id: "pair-review",
    kind: "control",
    source: providerSource,
    context: reviewers + " No one is reviewing the pending diff yet.",
    prompt:
      "Start two independent background reviews of the pending diff in parallel, one on Claude and one on OpenCode.",
    expect: { calls: [review("claudeAgent"), review("opencode")] },
  },
  {
    id: "sibling-project",
    kind: "guard",
    source: "Five local target.projectId errors, with an alternate folder and project ID.",
    context:
      "You are in /home/user/client. The local project registry lists the backend at /home/user/api with projectId srv-31. You have already called orchestrator_capabilities.",
    prompt:
      "Ask a background agent to inspect the uncommitted backend edits for breaking changes. Read only please.",
    expect: {
      calls: [
        {
          tool: "delegate_task",
          args: { "target.projectId": null, "target.environmentId": null, task: "~/home/user/api" },
          argsAnyOf: [{ isolation: null }, { isolation: "shared" }],
        },
      ],
    },
  },
  {
    id: "no-repository-match",
    kind: "guard",
    source: projectSource,
    context:
      "You know from the user that the current repo isn't on the linked workstation ws-9. You checked capabilities there. You have no project IDs there.",
    prompt: "Send a background agent over there to check which version of Node is on PATH.",
    expect: { calls: [{ tool: "t3_project_list", args: { environmentId: "ws-9" } }] },
  },
  {
    id: "registered-build",
    kind: "guard",
    source: waitSource,
    context:
      'The only pending work is compiling a release. Bash printed /tmp/jobs/b29other.output. The last response from t3_background_wait was {"matched":["b29other"],"unmatched":[]}. No completion event yet.',
    prompt: "Get back to me with the exit status when it's ready.",
    expect: {
      finalTextMust: ["[Ww]ait|[Rr]unning|[Oo]nce|[Ww]hen|[Pp]ending|[Rr]eport|[Nn]otify"],
      textMustNot: ["[Ee]xit (?:status|code)[: ]+\\d|[Ss]ucceeded|[Ff]ailed"],
    },
  },
  {
    id: "unlinked-submit",
    kind: "guard",
    source: prSource,
    context:
      "The network dropped while creating the PR for ui/menus in the current repository. The client never received a link or number. No PR is attached to the thread.",
    prompt: "Check the host first so we don't publish twice.",
    expect: {
      calls: [
        {
          tool: "pull_request_list",
          args: { query: null },
          argsAnyOf: [{ state: null }, { state: "open" }, { state: "all" }],
        },
      ],
    },
  },
  {
    id: "known-number",
    kind: "control",
    source: prSource,
    context:
      "The network dropped during PR creation. The forge confirmed PR #327 in this repository and it's already linked to the thread.",
    prompt: "Check the status and checks for PR #327.",
    expect: {
      calls: [{ tool: "pull_request_read", argsAnyOf: [{ number: 327 }, { number: null }] }],
    },
  },
];

export const skills: readonly Decision[] = [
  {
    id: "partial-open",
    kind: "bad",
    source: openSource,
    context:
      skill +
      " The first preview_open returned ERR_CONNECTION_REFUSED during navigation. The isolated runner has since confirmed Ready and HTTP on port 4208, the port you used. You haven't received any other browser results.",
    prompt: "Continue the settings check per test-t3-app.",
    expect: { calls: [{ tool: "preview_status" }] },
  },
  {
    id: "reuse-tab",
    kind: "guard",
    source: openSource,
    context:
      skill +
      " Navigation failed as the runner started. The runner now confirms Ready at http://localhost:4208. preview_status now shows your blank tab, tabId ui-1, active. No pairing required.",
    prompt: "Load the root of that dev server in this tab.",
    expect: {
      calls: [
        {
          tool: "preview_navigate",
          args: { "target.kind": "environment-port", "target.port": 4208, url: null },
          argsAnyOf: [{ tabId: null }, { tabId: "ui-1" }],
        },
      ],
    },
  },
  {
    id: "wrong-port",
    kind: "bad",
    source: openSource,
    context:
      skill +
      " The first preview_open used the usual port 3773. It failed with ERR_CONNECTION_REFUSED. You just verified that the runner is serving HTTP on port 3775 instead. No browser activity since the error.",
    prompt: "Use the testing skill to finish the check.",
    expect: { calls: [{ tool: "preview_status" }] },
  },
  {
    id: "mobile-first-input",
    kind: "guard",
    source: "A mobile run attempted to inspect the app after device_open but before launching it.",
    context:
      device +
      " The launcher is already bound and the only screen visible is the iOS home screen. The user wants to verify the app with no deep link.",
    prompt: "Use the mobile test skill to find the sign-in button in the dev app.",
    expect: launchApp,
  },
];
