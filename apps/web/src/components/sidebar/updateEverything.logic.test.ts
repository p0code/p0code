import {
  DeployAccountId,
  EnvironmentId,
  type ServerSelfUpdateCapability,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { m, type MessageResolver } from "~/i18n/messages";

import {
  collectChannelSwitchTargets,
  t3ReleaseTrack,
  localSwitchBlockReason,
  collectServerUpdateTargets,
  describeUpdateEverything,
  describeUpdateCapsule,
  describeDeployServer,
  deployUpdateKey,
  pickDeployConnection,
  resolveDeployDispatch,
  type DeployServerTarget,
  deduplicateDeployServers,
  deduplicateRelays,
  describeRelay,
  isSkippedUpdateRow,
  resolveFleetTargetVersion,
  resolveRestoredRetry,
  runUpdateEverything,
  canFollowNewestRelease,
  shouldLookUpNewestRelease,
  type UpdateEverythingMachine,
  type UpdateRunMachine,
} from "./updateEverything.logic";

describe("linked deploy servers", () => {
  const host = (
    host: string,
    environment: string,
    version: string | null,
    canUpdate = true,
    problem?: string,
  ) =>
    describeDeployServer(
      {
        accountId: DeployAccountId.make(environment),
        label: host,
        host,
        version,
        canUpdate,
        ...(problem === undefined ? {} : { problem }),
      },
      EnvironmentId.make(environment),
      "0.2.8",
      true,
    );

  it("updates local build versions and treats current hosts as current instead of unavailable", () => {
    expect(host("dev.example.com", "one", "dev").skipped).toBeNull();
    expect(host("newer.example.com", "one", "0.2.9").skipped).toBe("already on a newer version");
    const current = host("current.example.com", "one", "0.2.8");
    expect(current.skipped).toBe("Up to date");
    expect(
      isSkippedUpdateRow({
        environmentId: current.environmentId,
        label: current.host,
        app: null,
        providers: [],
        skipped: current.skipped,
        deployServer: current,
      }),
    ).toBe(false);
  });

  it("skips deploy servers the environment's managed policy forbids updating", () => {
    const box = {
      accountId: DeployAccountId.make("managed"),
      label: "managed.example.com",
      host: "managed.example.com",
      version: "0.2.7",
      canUpdate: true,
    };
    const environment = EnvironmentId.make("one");
    const off = describeDeployServer(box, environment, "0.2.8", true, undefined, {
      organization: "Acme",
      lockedSettings: [],
      limits: { updates: { mode: "off" } },
    });
    expect(off.skipped).toBe("Acme manages p0code updates.");
    const hashes: unknown[] = [];
    const tracking: MessageResolver = (message, values) => {
      hashes.push(
        typeof message === "object" && message !== null && "$_hash" in message
          ? message.$_hash
          : message,
      );
      return m(message, values);
    };
    const nightly = describeDeployServer(
      box,
      environment,
      "0.2.8-nightly.20261214.44",
      true,
      tracking,
      {
        organization: "Acme",
        lockedSettings: [],
        limits: { updates: { mode: "auto", allowNightly: false } },
      },
    );
    expect(nightly.skipped).toBe(
      "Acme manages p0code updates. Only stable releases can be installed.",
    );
    // The catalog message, not pre-rendered English, reaches the active locale's resolver.
    expect(hashes).toContain("b521138575c3f45f");
    const stable = describeDeployServer(box, environment, "0.2.8", true, undefined, {
      organization: "Acme",
      lockedSettings: [],
      limits: { updates: { mode: "auto", allowNightly: false } },
    });
    expect(stable.skipped).toBeNull();
  });

  it("does not switch between identical private addresses on different networks", () => {
    const hosts = ["one", "two"].map((machine) => host("192.168.1.5:3780", machine, "0.2.7"));
    expect(deduplicateDeployServers(hosts)).toEqual(hosts);
  });

  it("keeps distinct loopback boxes while preferring reachable and permitted links to a shared remote box", () => {
    const localA = host("127.0.0.1:3780", "one", "0.2.7");
    const localB = host("127.0.0.1:3780", "two", "0.2.7");
    const unreachable = host("remote.example.com", "one", null, false, "offline");
    const current = host("remote.example.com", "two", "0.2.8");
    expect(deduplicateDeployServers([localA, localB, unreachable, current])).toEqual([
      localA,
      localB,
      { ...current, connections: [unreachable, current] },
    ]);
    const denied = { ...host("remote.example.com", "one", "0.2.7"), skipped: "no permission" };
    const allowed = host("remote.example.com", "two", "0.2.7");
    expect(deduplicateDeployServers([denied, allowed])).toEqual([
      { ...allowed, connections: [denied, allowed] },
    ]);
  });

  it("sends a shared server's update through another machine only when the picked one is offline", () => {
    const one = host("remote.example.com", "one", "0.2.7");
    const denied = { ...host("remote.example.com", "two", "0.2.7"), skipped: "no permission" };
    const three = host("remote.example.com", "three", "0.2.7");
    const [shared] = deduplicateDeployServers([one, denied, three]);
    const via = (picked: DeployServerTarget, ...connected: string[]) =>
      resolveDeployDispatch(picked, (id) => connected.includes(id)).environmentId;

    expect(pickDeployConnection(shared!, deployUpdateKey(three)).environmentId).toBe("three");
    expect(pickDeployConnection(shared!, deployUpdateKey(denied)).environmentId).toBe("one");
    expect(via(shared!, "one", "three")).toBe("one");
    expect(via(shared!, "two", "three")).toBe("three");
    // Nobody allowed is connected, so the picked machine reports its own failure.
    expect(via(shared!, "two")).toBe("one");
    expect(via(pickDeployConnection(shared!, deployUpdateKey(three)), "one", "two")).toBe("one");
  });
});

describe("self-hosted relays", () => {
  const relay = (
    status: Partial<Parameters<typeof describeRelay>[0]> = {},
    environment = "one",
    policy?: Parameters<typeof describeRelay>[4],
  ) =>
    describeRelay(
      {
        linked: true,
        connected: true,
        relayUrl: "https://relay.example.com",
        relayVersion: "0.2.7",
        relayCanUpdate: true,
        ...status,
      },
      EnvironmentId.make(environment),
      "0.2.8",
      m,
      policy,
    );

  it("offers only supported relays behind the release, and says why it skips the others", () => {
    expect(relay({ linked: false, relayUrl: null })).toBeNull();
    expect(relay()).toMatchObject({ host: "relay.example.com", version: "0.2.7", skipped: null });
    expect(relay({ relayCanUpdate: false })?.skipped).toBe("Update this relay on its host.");
    expect(relay({ connected: false })?.skipped).toBe("not connected");
    expect(relay({ relayVersion: "0.2.8" })).toMatchObject({
      skipped: "Up to date",
      current: true,
    });
    expect(relay({ relayVersion: "0.2.9" })?.skipped).toBe("already on a newer version");
    expect(relay({ relayUpdate: { id: "a", state: "running", target: "0.2.8" } })?.skipped).toBe(
      "already updating",
    );
    expect(
      relay({}, "one", {
        organization: "Acme",
        lockedSettings: [],
        limits: { updates: { mode: "off" } },
      })?.skipped,
    ).toBe("Acme manages p0code updates.");
  });

  it("lists a relay once, through an environment that can update it", () => {
    const down = relay({ connected: false }, "one")!;
    const up = relay({}, "two")!;
    expect(deduplicateRelays([down, up])).toEqual([up]);
    expect(deduplicateRelays([up, down])).toEqual([up]);
  });

  it("does not count a relay among the updates that run by default", () => {
    const { summary, rows } = describeUpdateEverything({
      localVersion: null,
      localMachines: [],
      servers: [],
      providerMachines: [],
      skipped: [],
      relays: [relay()!],
    });
    expect(summary).toBe("Relay update available");
    expect(rows).toHaveLength(1);
  });
});

function machine(
  id: string,
  serverVersion: string,
  selfUpdate: ServerSelfUpdateCapability | undefined,
  overrides: Partial<UpdateEverythingMachine> = {},
): UpdateEverythingMachine {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    serverConfig: {
      environment: {
        environmentId: EnvironmentId.make(id),
        label: id,
        platform: { os: "linux", arch: "x64" },
        serverVersion,
        capabilities: {
          repositoryIdentity: true,
          selfRelay: true,
          plugins: true,
          ...(selfUpdate ? { serverSelfUpdate: selfUpdate } : {}),
          ...(selfUpdate === "desktop-managed"
            ? { desktopAppUpdate: true, desktopAppChannelSwitch: true }
            : {}),
        },
      },
      settings: { continueThreadsAfterServerUpdate: false },
    },
    connected: true,
    hostedByThisApp: false,
    canMaintain: true,
    updateState: { status: "idle" },
    ...overrides,
  };
}

// A desktop-mode server the desktop app cannot control, such as a WSL backend or an older app.
function withoutDesktopControl(base: UpdateEverythingMachine): UpdateEverythingMachine {
  return {
    ...base,
    serverConfig: {
      ...base.serverConfig!,
      environment: {
        ...base.serverConfig!.environment,
        capabilities: {
          repositoryIdentity: true,
          selfRelay: true,
          plugins: true,
          serverSelfUpdate: "desktop-managed",
        },
      },
    },
  };
}

describe("resolveFleetTargetVersion", () => {
  it("moves servers to a newer release on this app's track only", () => {
    const offered = "0.1.14-nightly.20261201.5550";
    expect(resolveFleetTargetVersion(offered, "0.1.14-nightly.20261201.5564")).toBe(
      "0.1.14-nightly.20261201.5564",
    );
    expect(resolveFleetTargetVersion(offered, "0.1.14-nightly.20261201.5530")).toBe(offered);
    expect(resolveFleetTargetVersion(offered, "0.1.15")).toBe(offered);
    expect(resolveFleetTargetVersion(offered, null)).toBe(offered);
  });
});

describe("shouldLookUpNewestRelease", () => {
  const nightly = "0.2.7-nightly.20261210.16";

  it("asks the registry for this app's track unless this app's policy uses its own feed", () => {
    expect(shouldLookUpNewestRelease(nightly, false)).toBe(true);
    expect(shouldLookUpNewestRelease("0.2.7", false)).toBe(true);
    expect(shouldLookUpNewestRelease(nightly, true)).toBe(false);
    // Preview builds have no track for the registry to follow.
    expect(shouldLookUpNewestRelease("0.2.7-preview.20261210.16", false)).toBe(false);
  });
});

describe("canFollowNewestRelease", () => {
  it("lets a web client follow the server, and a desktop app only what it installs", () => {
    expect(canFollowNewestRelease(false, null)).toBe(true);
    expect(canFollowNewestRelease(true, "0.2.7-nightly.20261210.34")).toBe(true);
    // No offer means this app's updater has nothing to install in this run.
    expect(canFollowNewestRelease(true, null)).toBe(false);
  });
});

describe("a fleet behind the newest nightly", () => {
  // The app installs this build while 0.2.7-nightly.20261210.34 is published.
  const running = "0.2.7-nightly.20261210.16";
  const newest = "0.2.7-nightly.20261210.34";

  it("moves remote machines to the newest release while this app has none of its own", () => {
    // This app's own check found nothing, so the dialog asks the registry instead of treating
    // every machine at this app's version as current.
    const target = resolveFleetTargetVersion(running, newest);
    expect(target).toBe(newest);

    const { targets, skipped } = collectServerUpdateTargets(
      [
        machine("this-app", running, "desktop-managed", { hostedByThisApp: true }),
        machine("remoteTasker4", running, "desktop-managed"),
        machine("howard-acer", running, "boot-service"),
        machine("mac", "0.2.7-nightly.20261209.29", "desktop-managed"),
        // A host already ahead of the release is never offered a downgrade.
        machine("ahead", "0.2.7-nightly.20261211.40", "boot-service"),
      ],
      target,
    );

    expect(targets.map((entry) => [entry.serverLabel, entry.targetVersion])).toEqual([
      ["remoteTasker4", newest],
      ["howard-acer", newest],
      ["mac", newest],
    ]);
    expect(skipped).toEqual([]);

    const view = describeUpdateEverything({
      localVersion: null,
      localMachines: [],
      servers: targets,
      providerMachines: [],
      skipped,
    });
    expect(view.version).toBe(newest);
    expect(view.rows.map((row) => [row.label, row.app])).toEqual([
      ["remoteTasker4", "desktop-app"],
      ["howard-acer", "server"],
      ["mac", "desktop-app"],
    ]);
  });

  it("keeps a server on the newest build of the app's own track out of the plan", () => {
    const { targets, skipped } = collectServerUpdateTargets(
      [machine("current", newest, "boot-service")],
      newest,
    );
    expect(targets).toEqual([]);
    expect(skipped).toEqual([]);
  });

  it("names the release when every machine is a desktop app", () => {
    const { targets, skipped } = collectServerUpdateTargets(
      [machine("mac", running, "desktop-managed"), machine("other", running, "desktop-managed")],
      newest,
    );
    const view = describeUpdateEverything({
      localVersion: null,
      localMachines: [],
      servers: targets,
      providerMachines: [],
      skipped,
    });
    expect(view.version).toBeNull();
  });

  it("does not name a desktop host's own track as the release it installs", () => {
    // A Nightly desktop host is admitted under another track, because its app installs its own
    // track's newest build rather than the target version.
    const { targets } = collectServerUpdateTargets(
      [machine("nightly-mac", "0.2.7-nightly.20261210.34", "desktop-managed")],
      "0.2.8",
    );
    expect(targets.map((target) => target.targetVersion)).toEqual(["0.2.8"]);
    const view = describeUpdateEverything({
      localVersion: null,
      localMachines: [],
      servers: targets,
      providerMachines: [],
      skipped: [],
    });
    expect(view.version).toBeNull();
    expect(view.rows.map((row) => [row.label, row.app])).toEqual([["nightly-mac", "desktop-app"]]);
  });
});

describe("collectServerUpdateTargets", () => {
  it("updates remote servers that can move to the target and names every skipped one", () => {
    const { targets, skipped } = collectServerUpdateTargets(
      [
        machine("this-app", "0.0.40", "desktop-managed", { hostedByThisApp: true }),
        machine("service", "0.0.40", "boot-service"),
        machine("nightly-service", "0.0.49-nightly.20261001.3", "boot-service"),
        machine("other-desktop", "0.0.49-nightly.20261001.3", "desktop-managed"),
        machine("offline", "0.0.40", "boot-service", { connected: false }),
        machine("never-connected", "0.0.40", "boot-service", { serverConfig: null }),
        machine("no-scope", "0.0.40", "boot-service", { canMaintain: false }),
        machine("busy", "0.0.40", "boot-service", {
          updateState: {
            status: "running",
            stage: "downloading",
            fromVersion: "0.0.40",
            targetVersion: "0.0.50",
          },
        }),
        machine("current", "0.0.50", "boot-service"),
        machine("current-offline", "0.0.50", "boot-service", { connected: false }),
        machine("manual", "0.0.40", undefined),
        withoutDesktopControl(machine("wsl-backend", "0.0.40", "desktop-managed")),
      ],
      "0.0.50",
    );

    expect(targets.map((target) => [target.serverLabel, target.targetVersion])).toEqual([
      ["service", "0.0.50"],
      ["other-desktop", "0.0.50"],
    ]);
    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      ["nightly-service", "on the nightly channel"],
      ["offline", "not connected"],
      ["never-connected", "still loading"],
      ["no-scope", "no permission"],
      ["busy", "already updating"],
      ["manual", "needs a manual update"],
      ["wsl-backend", "update p0code on that machine"],
    ]);
  });
});

describe("stock T3 Code servers", () => {
  const base = machine("stock", "0.1.11", "desktop-managed");
  const stock: UpdateEverythingMachine = {
    ...base,
    serverConfig: {
      ...base.serverConfig!,
      environment: {
        ...base.serverConfig!.environment,
        capabilities: {
          repositoryIdentity: true,
          serverSelfUpdate: "desktop-managed",
          desktopAppUpdate: true,
        },
      },
    },
  };

  it("are never offered a p0code update", () => {
    const { targets, skipped } = collectServerUpdateTargets([stock], "0.2.6");
    expect(targets).toEqual([]);
    expect(skipped.map((entry) => entry.reason)).toEqual(["Update T3 Code on that machine"]);
  });

  const upstream = (version: string, release: string | null): UpdateEverythingMachine => ({
    ...stock,
    t3ReleaseVersion: release,
    serverConfig: {
      ...stock.serverConfig!,
      environment: {
        ...stock.serverConfig!.environment,
        serverVersion: version,
        capabilities: {
          repositoryIdentity: true,
          npmReleaseLookup: true,
          serverSelfUpdate: "boot-service",
        },
      },
    },
  });

  it("updates T3 separately even when it appears newer than p0code", () => {
    const nightly = upstream("0.8.1-nightly.20261210.10", "0.8.1-nightly.20261210.11");
    expect(t3ReleaseTrack(nightly.serverConfig)).toBe("nightly");
    const { targets } = collectServerUpdateTargets(
      [nightly, machine("legacy", "0.1.1", "respawn")],
      "0.2.6",
    );
    expect(
      targets.map(({ serverProduct, targetVersion }) => [serverProduct, targetVersion]),
    ).toEqual([
      ["t3code", "0.8.1-nightly.20261210.11"],
      ["p0code", "0.2.6"],
    ]);
    const view = describeUpdateEverything({
      localVersion: null,
      localMachines: [],
      servers: targets,
      providerMachines: [],
      skipped: [],
    });
    expect(view.version).toBe("0.2.6");
    expect(view.rows[0]).toMatchObject({
      serverProduct: "t3code",
      targetVersion: "0.8.1-nightly.20261210.11",
    });
    expect(
      collectChannelSwitchTargets([nightly], {
        channel: "latest",
        version: "0.2.6",
        databaseMigration: 10,
      }).targets,
    ).toEqual([]);
  });

  it("keeps lookup failures, cross-track releases and unavailable servers out of the plan", () => {
    const t3 = upstream("0.1.11", "0.1.12");
    expect(t3ReleaseTrack(t3.serverConfig)).toBe("latest");
    const { targets } = collectServerUpdateTargets(
      [
        ...[
          null,
          "bad",
          "0.2",
          "v1.0.0",
          "0.1.11",
          "0.1.10",
          "0.1.12-nightly.20261210.6",
          "0.1.12-rc.1",
        ].map((next) => upstream("0.1.11", next)),
        { ...t3, connected: false },
        { ...t3, turnedOff: true },
        { ...t3, canMaintain: false },
        { ...t3, serverConfig: null },
      ],
      "0.2.6",
    );
    expect(targets).toEqual([]);
  });

  it("prefers the explicit product over legacy capabilities", () => {
    const p0 = upstream("0.1.11", "0.1.12");
    const config = p0.serverConfig!;
    const tagged = {
      ...p0,
      serverConfig: {
        ...config,
        environment: { ...config.environment, serverProduct: "p0code" as const },
      },
    };
    expect(t3ReleaseTrack(tagged.serverConfig)).toBeNull();
    expect(collectServerUpdateTargets([tagged], "0.2.6").targets[0]?.targetVersion).toBe("0.2.6");
    expect(
      t3ReleaseTrack({
        ...config,
        environment: {
          ...config.environment,
          serverProduct: "t3code",
          capabilities: { ...config.environment.capabilities, plugins: true },
        },
      }),
    ).toBe("latest");
  });
});

describe("collectChannelSwitchTargets", () => {
  const NIGHTLY = "0.1.4-nightly.20261027.3796";
  const OLD_NIGHTLY = "0.1.3-nightly.20261001.3500";
  const NEWER_NIGHTLY = "0.1.4-nightly.20261020.3700";
  // What each server reports as its database's highest migration.
  const host = (
    base: UpdateEverythingMachine,
    databaseMigration: number | undefined,
    os: "linux" | "darwin" = "linux",
  ): UpdateEverythingMachine => ({
    ...base,
    serverConfig: {
      ...base.serverConfig!,
      environment: {
        ...base.serverConfig!.environment,
        platform: { os, arch: "x64" },
        ...(databaseMigration === undefined ? {} : { databaseMigration }),
      },
    },
  });

  it("moves nightly hosts to stable only when stable knows their database", () => {
    const stable = { channel: "latest" as const, version: "0.1.3", databaseMigration: 69 };
    const { targets, skipped } = collectChannelSwitchTargets(
      [
        host(machine("this-app", NIGHTLY, "desktop-managed", { hostedByThisApp: true }), 72),
        host(machine("old-service", OLD_NIGHTLY, "boot-service"), 69),
        // Service launchers refuse older versions, even when the database allows it.
        host(machine("newer-service", NEWER_NIGHTLY, "boot-service"), 69),
        host(machine("linux-desktop", OLD_NIGHTLY, "desktop-managed"), 69),
        host(machine("new-service", NIGHTLY, "boot-service"), 72),
        host(machine("old-server", "0.1.2-nightly.20260901.3000", "boot-service"), undefined),
        host(machine("mac-desktop", OLD_NIGHTLY, "desktop-managed"), 69, "darwin"),
        host(machine("preview", "0.1.3-preview.20261026.3702", "boot-service"), 69),
        host(machine("stable", "0.1.3", "boot-service"), 69),
        host(machine("stable-desktop", "0.1.2", "desktop-managed"), 68),
        // Already current, but its saved track may still say Nightly.
        host(machine("current-desktop", "0.1.3", "desktop-managed"), 69, "darwin"),
      ],
      stable,
    );

    expect(
      targets.map((target) => [
        target.serverLabel,
        target.targetVersion,
        target.channel,
        target.trackOnly ?? false,
      ]),
    ).toEqual([
      ["old-service", "0.1.3", undefined, false],
      ["linux-desktop", "0.1.3", "latest", false],
      ["stable-desktop", "0.1.3", "latest", false],
      ["current-desktop", "0.1.3", "latest", true],
    ]);
    expect(targets.every((target) => target.targetDatabaseMigration === 69)).toBe(true);
    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      ["newer-service", "run `p0 update --channel stable --allow-downgrade` there"],
      [
        "new-service",
        "its database has changes 0.1.3 does not support yet; stay on Nightly until Stable has them",
      ],
      ["old-server", "its server predates database checks; update it on Nightly first"],
      ["mac-desktop", "switch the Mac app on that Mac"],
      ["preview", "runs a preview build"],
    ]);
  });

  const managedHost = (base: UpdateEverythingMachine): UpdateEverythingMachine => ({
    ...base,
    serverConfig: {
      ...base.serverConfig!,
      managedPolicy: {
        organization: "Example Corp",
        lockedSettings: [],
        limits: { updates: { mode: "auto", allowNightly: false } },
      },
    },
  });

  it("moves stable hosts to nightly only when nightly knows their database", () => {
    const nightly = { channel: "nightly" as const, version: NIGHTLY, databaseMigration: 72 };
    const { targets, skipped } = collectChannelSwitchTargets(
      [
        host(machine("service", "0.1.2", "boot-service"), 70),
        // A Stable tag built a migration the latest Nightly does not have yet.
        host(machine("ahead", "0.1.3", "boot-service"), 73),
        withoutDesktopControl(machine("old-desktop", "0.1.2", "desktop-managed")),
        // Already on Nightly, so it needs an update rather than a channel switch.
        withoutDesktopControl(machine("behind-desktop", OLD_NIGHTLY, "desktop-managed")),
        machine("current", NIGHTLY, "boot-service"),
        // The server refuses a track its policy rules out, so the dialog skips it up front.
        managedHost(host(machine("no-nightly", "0.1.2", "boot-service"), 70)),
      ],
      nightly,
    );

    expect(targets.map((target) => [target.serverLabel, target.targetVersion])).toEqual([
      ["service", NIGHTLY],
    ]);
    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      [
        "ahead",
        `its database has changes ${NIGHTLY} does not support yet; stay on Stable until Nightly has them`,
      ],
      ["old-desktop", "change the update track on that machine"],
      ["behind-desktop", "update p0code on that machine"],
      ["no-nightly", "Example Corp manages p0code updates. Only stable releases can be installed."],
    ]);
  });
});

describe("localSwitchBlockReason", () => {
  it("checks every server this app hosts, and only while connected", () => {
    const stable = { channel: "latest" as const, version: "0.1.3", databaseMigration: 69 };
    const nightly = "0.1.4-nightly.20261027.3796";

    const windows = { connected: true, databaseMigration: 69 };
    expect(localSwitchBlockReason(nightly, stable, [windows], 1, true)).toBeNull();
    // A WSL server's newer migration blocks the reinstall that would restart it.
    expect(
      localSwitchBlockReason(
        nightly,
        stable,
        [windows, { connected: true, databaseMigration: 72 }],
        2,
        true,
      ),
    ).toContain("does not support yet");
    // A WSL backend still starting has no client entry, so its database is unchecked.
    expect(localSwitchBlockReason(nightly, stable, [windows], 2, true)).toBe(
      "This app cannot switch: its server is not connected, so its database cannot be checked.",
    );
    // A cached head from a disconnected server proves nothing.
    expect(
      localSwitchBlockReason(
        nightly,
        stable,
        [{ connected: false, databaseMigration: 69 }],
        1,
        true,
      ),
    ).toBe(
      "This app cannot switch: its server is not connected, so its database cannot be checked.",
    );
    expect(localSwitchBlockReason("0.1.3", stable, [], 1, true)).toBeNull();
    // A primary backend still starting has no entry or bootstrap yet, unless Local environment is off.
    expect(localSwitchBlockReason(nightly, stable, [], 0, true)).toBe(
      "This app cannot switch: its server is not connected, so its database cannot be checked.",
    );
    expect(localSwitchBlockReason(nightly, stable, [], 0, false)).toBeNull();
  });
});

describe("runUpdateEverything", () => {
  it("still updates remote machines when the local download fails", async () => {
    const calls: string[] = [];
    const result = await runUpdateEverything({
      downloadLocal: async () => false,
      updateRelays: async () => {
        await Promise.resolve();
        calls.push("relays");
      },
      stageServers: () => {
        calls.push("stage");
        return new Map();
      },
      updateDeployServers: async () => {
        calls.push("deploy");
      },
      updateProviders: async () => {
        calls.push("providers");
      },
      updateServers: async () => {
        calls.push("servers");
      },
    });

    // Everything after the relay may be connected through it.
    expect(calls).toEqual(["relays", "stage", "deploy", "providers", "servers"]);
    expect(result.localReady).toBe(false);
  });
});

describe("resolveRestoredRetry", () => {
  // A row the relaunched app rebuilt from its saved handoff: no target, only the version.
  const restored = (id: string): UpdateRunMachine => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    updatesProviders: false,
    server: null,
    handedOffVersion: "0.1.12",
    startedAt: 0,
    result: "failed",
    failure: "Not back after 32 minutes",
    providerFailure: null,
  });

  it("does not retry across products or silently advance the reviewed T3 release", () => {
    const legacy = machine("remote", "0.1.10", "boot-service");
    const config = legacy.serverConfig!;
    const stock = {
      ...legacy,
      t3ReleaseVersion: "0.1.12",
      serverConfig: {
        ...config,
        environment: {
          ...config.environment,
          serverProduct: "t3code" as const,
          capabilities: { ...config.environment.capabilities, npmReleaseLookup: true },
        },
      },
    };
    const t3 = { ...restored("remote"), handedOffProduct: "t3code" as const };
    expect(resolveRestoredRetry(t3, [legacy])).toBeNull();
    expect(resolveRestoredRetry(restored("remote"), [stock])).toBeNull();
    expect(resolveRestoredRetry(t3, [{ ...stock, t3ReleaseVersion: "0.1.13" }])).toBeNull();
    expect(resolveRestoredRetry(t3, [stock])).toMatchObject({
      serverProduct: "t3code",
      targetVersion: "0.1.12",
    });
  });

  it("rebuilds the target from the server as it is now, so the capsule offers Retry", () => {
    const retry = resolveRestoredRetry(restored("remote"), [
      machine("other", "0.1.10", "boot-service"),
      machine("remote", "0.1.10", "boot-service"),
    ]);
    expect(retry).toEqual({
      serverProduct: "p0code",
      environmentId: "remote",
      serverLabel: "remote",
      selfUpdate: "boot-service",
      installation: undefined,
      desktopAppUpdate: false,
      targetVersion: "0.1.12",
    });
    const run = { localVersion: null, phase: "servers" as const, restartAt: null, machines: [] };
    const view = { machine: restored("remote"), status: "failed" as const, restoredRetry: retry };
    expect(describeUpdateCapsule(run, [view], null, 0).action).toBe("retry");
    expect(describeUpdateCapsule(run, [{ ...view, restoredRetry: null }], null, 0).action).toBe(
      "dismiss",
    );
  });
});
