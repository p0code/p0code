import { describe, expect, it } from "vite-plus/test";
import { summarizeHostStorage } from "./ThreadDetailsMachineLoad.logic";

const GB = 1024 ** 3;

describe("summarizeHostStorage", () => {
  it("uses T3's own volume for the gauge when the server reports it", () => {
    const summary = summarizeHostStorage({
      diskFreeBytes: 25 * GB,
      diskTotalBytes: 100 * GB,
      disks: [{ mount: "/", freeBytes: 50 * GB, totalBytes: 200 * GB }],
    });
    expect(summary?.primarySource).toBe("t3");
    expect(summary?.primary.usedPercent).toBe(75);
    expect(summary?.allUsedPercent).toBe(75);
  });

  it("falls back to the total of every disk when T3's volume is unreadable", () => {
    const summary = summarizeHostStorage({
      disks: [
        { mount: "/", freeBytes: 10 * GB, totalBytes: 100 * GB },
        { mount: "/data", freeBytes: 90 * GB, totalBytes: 100 * GB },
      ],
    });
    expect(summary?.primarySource).toBe("disks");
    expect(summary?.primary).toMatchObject({ freeBytes: 100 * GB, totalBytes: 200 * GB });
    expect(summary?.primary.usedPercent).toBe(50);
  });

  it("clamps a disk that reports more free space than its size, and skips empty ones", () => {
    const summary = summarizeHostStorage({
      disks: [
        { mount: "/", freeBytes: 150 * GB, totalBytes: 100 * GB },
        { mount: "/empty", freeBytes: 0, totalBytes: 0 },
      ],
    });
    expect(summary?.disks).toHaveLength(1);
    expect(summary?.disks[0]).toMatchObject({ freeBytes: 100 * GB, usedPercent: 0 });
  });

  it("names Windows drives by letter, with their label when there is one", () => {
    const summary = summarizeHostStorage({
      disks: [
        { mount: "c:\\", label: "Windows", freeBytes: GB, totalBytes: 2 * GB },
        { mount: "D:", freeBytes: GB, totalBytes: 2 * GB },
      ],
    });
    expect(summary?.disks.map((disk) => disk.displayName)).toEqual(["Windows (C:)", "D:"]);
  });

  it("reports nothing when the server has no disk data", () => {
    expect(summarizeHostStorage({})).toBeNull();
  });
});
