import type { ExecutionEnvironmentPlatform, HostResourcesSnapshot } from "@t3tools/contracts";

import { summarizeHostStorage } from "../chat/ThreadDetailsMachineLoad.logic";

const OS_NAMES = { darwin: "macOS", linux: "Linux", windows: "Windows", unknown: null } as const;
const ARCH_NAMES = { arm64: "ARM64", x64: "x64", other: null } as const;

export function platformLabel(
  platform: Pick<ExecutionEnvironmentPlatform, "os" | "arch">,
): string | null {
  const os = OS_NAMES[platform.os];
  const arch = ARCH_NAMES[platform.arch];
  return os === null ? arch : arch === null ? os : `${os} · ${arch}`;
}

interface SystemDrive {
  readonly key: string;
  /** Null when an older server reports only the volume its data is on. */
  readonly name: string | null;
  readonly usedBytes: number;
  readonly freeBytes: number;
  readonly totalBytes: number;
  readonly usedPercent: number;
  readonly holdsData: boolean;
}

/** Only a mount's last folder is shown, since the full path can hold account and folder names. */
const driveName = (displayName: string) =>
  displayName.startsWith("/") ? (displayName.split("/").findLast(Boolean) ?? "/") : displayName;

export function systemDrives(
  snapshot: Pick<HostResourcesSnapshot, "diskFreeBytes" | "diskTotalBytes" | "disks">,
): ReadonlyArray<SystemDrive> {
  const storage = summarizeHostStorage(snapshot);
  if (storage === null) return [];
  if (storage.disks.length === 0) {
    return [{ key: "data", name: null, ...storage.primary, holdsData: true }];
  }
  return storage.disks.map((disk) => ({
    key: disk.mount,
    name: driveName(disk.displayName),
    usedBytes: disk.usedBytes,
    freeBytes: disk.freeBytes,
    totalBytes: disk.totalBytes,
    usedPercent: disk.usedPercent,
    holdsData: disk.isT3Storage,
  }));
}
