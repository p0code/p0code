import { expect, it } from "vite-plus/test";

import { systemDrives } from "./environmentSystem.logic";

it("never shows the folders a drive is mounted under", () => {
  const disk = { freeBytes: 25, totalBytes: 100 };
  const names = systemDrives({
    disks: [
      { ...disk, mount: "/" },
      { ...disk, mount: "/run/media/someone/Backup" },
      { ...disk, mount: "/home/someone/clients/acme/" },
      { ...disk, mount: "C:\\", label: "Windows" },
    ],
  }).map((drive) => drive.name);
  expect(names).toEqual(["/", "Backup", "acme", "Windows (C:)"]);
});

it("falls back to the data volume of a server that does not list its drives", () => {
  expect(systemDrives({ diskFreeBytes: 25, diskTotalBytes: 100 })).toMatchObject([
    { name: null, usedBytes: 75, freeBytes: 25, usedPercent: 75, holdsData: true },
  ]);
  expect(systemDrives({})).toEqual([]);
});
