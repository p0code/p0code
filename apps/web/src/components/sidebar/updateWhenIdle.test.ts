import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { toastManager } from "../ui/toast";
import type { ServerUpdateTarget } from "../ServerUpdateAction";
import { localAppKey, serverUpdateKey } from "./updateEverything.logic";
import { trackUpdateRun } from "./updateEverythingRun";
import {
  busyThreadCountAtom,
  cancelIdleUpdates,
  threadHoldsRestart,
  updateServerWhenIdle,
  updateThisAppWhenIdle,
} from "./updateWhenIdle";

const mocks = vi.hoisted(() => ({
  permitted: true,
  atoms: {} as Record<string, unknown>,
  shellStatus: undefined as unknown,
  threads: undefined as unknown,
}));

vi.mock("~/state/presentation", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/presentation")>();
  const { Atom } = await import("effect/reactivity");
  mocks.atoms.presentations = Atom.keepAlive(Atom.make(new Map()));
  return {
    ...original,
    environmentPresentations: {
      ...original.environmentPresentations,
      presentationsAtom: mocks.atoms.presentations,
    },
  };
});
vi.mock("~/state/shell", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/shell")>();
  const { Atom } = await import("effect/reactivity");
  mocks.shellStatus = Atom.family((_id: string) => Atom.keepAlive(Atom.make("live")));
  return {
    ...original,
    expectsPrimaryEnvironment: () => true,
    environmentShell: {
      ...original.environmentShell,
      statusAtom: mocks.shellStatus,
      hasSnapshotAtom: () => Atom.make(true),
    },
  };
});
vi.mock("~/state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  mocks.threads = Atom.family((_id: string) => Atom.keepAlive(Atom.make([])));
  return { environmentThreadShells: { environmentThreadsAtom: mocks.threads } };
});
vi.mock("~/state/desktopUpdate", async () => {
  const { Atom } = await import("effect/reactivity");
  mocks.atoms.desktop = Atom.keepAlive(Atom.make(null));
  return { desktopUpdateStateAtom: mocks.atoms.desktop };
});
vi.mock("./useUpdateEverything", () => ({
  isHostedByThisApp: ({ entry }: { entry: { hosted?: boolean } }) => entry.hosted === true,
}));
vi.mock("../ServerUpdateAction", () => ({ canUpdateServer: () => mocks.permitted }));

type Family<A> = (id: string) => Atom.Writable<A>;
const set = <A>(atom: unknown, value: A) => appAtomRegistry.set(atom as Atom.Writable<A>, value);
const setThreads = (id: string, ...statuses: string[]) =>
  set(
    (mocks.threads as Family<unknown>)(id),
    statuses.map((status) => ({ status, pendingRuntimeRequest: null })),
  );
const setShell = (id: string, status: string) =>
  set((mocks.shellStatus as Family<unknown>)(id), status);

const machine = (id: string, options: { hosted?: boolean; version?: string } = {}) =>
  [
    EnvironmentId.make(id),
    {
      entry: { enabled: true, hosted: options.hosted },
      connection: { phase: "connected" },
      serverConfig: {
        environment: {
          serverVersion: options.version ?? "0.2.7",
          platform: { os: "linux", arch: "x64" },
          capabilities: { selfRelay: true, plugins: true, serverSelfUpdate: "boot-service" },
        },
        settings: {},
      },
    },
  ] as const;
const setMachines = (...machines: ReadonlyArray<ReturnType<typeof machine>>) =>
  set(mocks.atoms.presentations, new Map(machines));

const target = (id: string): ServerUpdateTarget => ({
  serverProduct: "p0code",
  environmentId: EnvironmentId.make(id),
  serverLabel: id,
  selfUpdate: "boot-service",
  targetVersion: "0.2.8",
});
const settle = () => vi.advanceTimersByTimeAsync(5_000);

describe("updates that wait for idle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.permitted = true;
    vi.stubGlobal("window", {
      desktopBridge: { getLocalEnvironmentBootstraps: () => [{ id: "primary" }, { id: "wsl" }] },
    });
    for (const id of ["one", "two", "primary", "wsl"]) {
      setThreads(id);
      setShell(id, "live");
    }
    setMachines(machine("one"), machine("two"));
  });
  afterEach(() => {
    cancelIdleUpdates(
      new Set([
        localAppKey,
        ...["one", "two"].map((id) => serverUpdateKey(EnvironmentId.make(id))),
      ]),
    );
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("starts once, only after the machine stays idle and in sync", async () => {
    const run = vi.fn(async () => {});
    setThreads("one", "running");
    updateServerWhenIdle(target("one"), run);
    await settle();
    // The last turn ends, then its queued message starts another.
    setThreads("one", "completed");
    await vi.advanceTimersByTimeAsync(3_000);
    setThreads("one", "queued");
    await settle();
    // A cached list says idle, but nobody knows what runs there now.
    setShell("one", "cached");
    setThreads("one", "completed");
    await settle();
    expect(run).not.toHaveBeenCalled();

    setShell("one", "live");
    await settle();
    await settle();
    expect(run).toHaveBeenCalledOnce();
  });

  it("never starts a cancelled update", async () => {
    const run = vi.fn(async () => {});
    updateServerWhenIdle(target("one"), run);
    await vi.advanceTimersByTimeAsync(4_000);
    cancelIdleUpdates(new Set([serverUpdateKey(EnvironmentId.make("one"))]));
    await settle();
    expect(run).not.toHaveBeenCalled();
  });

  it("waits again when a thread starts before the restart", async () => {
    const held: boolean[] = [];
    updateServerWhenIdle(target("one"), async (hold) => {
      if (held.length === 0) setThreads("one", "running");
      held.push(hold());
    });
    await settle();
    await settle();
    expect(held).toEqual([true]);
    setThreads("one");
    await settle();
    expect(held).toEqual([true, false]);
  });

  it("drops an update that no longer applies, and says so unless it is already done", async () => {
    using addToast = vi.spyOn(toastManager, "add");
    const run = vi.fn(async () => {});
    updateServerWhenIdle(target("one"), run);
    mocks.permitted = false;
    await settle();
    expect(addToast).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "one not updated" }),
    );
    mocks.permitted = true;
    updateServerWhenIdle(target("one"), run);
    setMachines(machine("one", { version: "0.2.9" }));
    await settle();
    expect(addToast).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
  });

  it("restarts this app only when every server it hosts is idle and no machine still waits", async () => {
    const run = vi.fn(async () => {});
    set(
      mocks.atoms.desktop,
      AsyncResult.success({
        status: "downloaded",
        errorContext: null,
        availableVersion: "0.2.8",
        downloadedVersion: "0.2.8",
      }),
    );
    // The desktop runs two servers, but one has not connected yet.
    setMachines(machine("one"), machine("primary", { hosted: true }));
    updateThisAppWhenIdle("This app", "0.2.8", run);
    await settle();
    setThreads("wsl", "running");
    setMachines(
      machine("one"),
      machine("primary", { hosted: true }),
      machine("wsl", { hosted: true }),
    );
    await settle();
    setThreads("one", "running");
    updateServerWhenIdle(target("one"), async () => {});
    setThreads("wsl");
    await settle();
    expect(run).not.toHaveBeenCalled();

    setThreads("one");
    await settle();
    await settle();
    expect(run).toHaveBeenCalledExactlyOnceWith("install", expect.any(Function));
  });

  it("never starts over an update that is still under way", async () => {
    const run = vi.fn(async () => {});
    const current = Promise.withResolvers<void>();
    const running = trackUpdateRun(() => current.promise);
    updateServerWhenIdle(target("one"), run);
    await settle();
    expect(run).not.toHaveBeenCalled();
    current.resolve();
    await running;
    await settle();
    expect(run).toHaveBeenCalledOnce();
  });

  it("waits for questions and awaited work, but not for a dev server", () => {
    type Thread = Parameters<typeof threadHoldsRestart>[0];
    const idle: Thread = {
      status: "completed",
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
    };
    const task = (kind: "command" | "subagent", awaited = false) =>
      ({ ...idle, pendingBackgroundTasks: [{ taskId: kind, kind, awaited }] }) as Thread;
    expect(threadHoldsRestart(idle)).toBe(false);
    expect(threadHoldsRestart(task("command"))).toBe(false);
    expect(threadHoldsRestart(task("command", true))).toBe(true);
    expect(threadHoldsRestart(task("subagent"))).toBe(true);
    expect(threadHoldsRestart({ ...idle, status: "waiting" })).toBe(true);
    expect(appAtomRegistry.get(busyThreadCountAtom(EnvironmentId.make("one")))).toBe(0);
  });
});
