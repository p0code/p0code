import { ProviderDriverKind, type WrappedYear } from "@t3tools/contracts";

/** Made-up stats for tests and screenshots: no real projects, models in use, or people. */
export const YEAR_REVIEW_FIXTURE: WrappedYear = {
  year: 2026,
  rhythm: {
    threads: 412,
    prompts: 3184,
    turns: 2907,
    messages: 24610,
    activeDays: 141,
    longestStreak: 23,
    promptsByMonth: [42, 61, 120, 188, 203, 176, 154, 290, 341, 402, 655, 552],
    promptsByWeekday: [301, 488, 512, 530, 497, 520, 336],
    promptsByHour: [
      212, 188, 96, 31, 9, 4, 12, 40, 88, 140, 196, 214, 150, 171, 190, 205, 182, 150, 120, 98, 133,
      161, 180, 205,
    ],
    busiestDay: { date: "2026-11-18", prompts: 117 },
  },
  models: {
    top: [
      { model: "claude-opus-5-5", driver: ProviderDriverKind.make("claudeAgent"), turns: 1204 },
      { model: "gpt-6.1-sol", driver: ProviderDriverKind.make("codex"), turns: 731 },
      { model: "claude-sonnet-5-5", driver: ProviderDriverKind.make("claudeAgent"), turns: 402 },
      { model: "deepseek-v4.1-flash", driver: ProviderDriverKind.make("opencode"), turns: 288 },
      { model: "kimi-k3", driver: ProviderDriverKind.make("opencode"), turns: 97 },
    ],
    providers: [
      { driver: ProviderDriverKind.make("claudeAgent"), turns: 1606 },
      { driver: ProviderDriverKind.make("codex"), turns: 731 },
      { driver: ProviderDriverKind.make("opencode"), turns: 570 },
    ],
    distinctModels: 17,
    tokens: { input: 4_210_000_000, cachedInput: 4_020_000_000, output: 21_400_000 },
  },
  projects: {
    active: 11,
    top: [
      { title: "secret-garden", turns: 1320 },
      { title: "moonlight-api", turns: 402 },
      { title: "tiny-tools", turns: 230 },
    ],
  },
  git: null,
  agents: {
    delegated: 612,
    nativeSubagents: 48,
    peakParallel: 9,
    judgesPanels: 37,
    worktrees: 126,
    crossMachineTasks: 22,
  },
  devices: { platforms: ["ios", "linux", "macos"], linkedEnvironments: 2, mobilePrompts: 214 },
  shipping: { pullRequestsOpened: 96, pullRequestsMerged: 88 },
};
