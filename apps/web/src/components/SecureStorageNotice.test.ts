import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { add, close, subscribe } = vi.hoisted(() => ({
  add: vi.fn((_toast: { title: string; timeout: number }) => "notice"),
  close: vi.fn(),
  subscribe: vi.fn(),
}));

vi.mock("../connection/catalog", () => ({ environmentCatalog: { catalogValueAtom: {} } }));
vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: { subscribe } }));
vi.mock("./ui/toast", () => ({ toastManager: { add, close } }));

import { startSecureStorageNotice } from "./SecureStorageNotice";

function start() {
  let publish: (catalog: { storageCatalogError: { reason: string } | null }) => void = () => {};
  subscribe.mockImplementation((_atom, listener) => {
    publish = listener;
    return () => {};
  });
  const stop = startSecureStorageNotice();
  return { publish: (reason: string | null) => publish(toCatalog(reason)), stop };
}

const toCatalog = (reason: string | null) => ({
  storageCatalogError: reason === null ? null : { reason },
});

describe("startSecureStorageNotice", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("raises one persistent notice while saved connections are sealed", () => {
    const notice = start();
    notice.publish(null);
    notice.publish("unreadable");
    expect(add).not.toHaveBeenCalled();

    notice.publish("encryption-unavailable");
    notice.publish("encryption-unavailable");
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0]?.[0]).toMatchObject({
      title: "Saved connections are locked",
      timeout: 0,
    });

    notice.stop();
    expect(close).toHaveBeenCalledWith("notice");
  });
});
