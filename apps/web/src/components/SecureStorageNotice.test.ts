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
  let publish: (catalog: {
    storageCatalogError: { reason: string; pending?: boolean } | null;
  }) => void = () => {};
  subscribe.mockImplementation((_atom, listener) => {
    publish = listener;
    return () => {};
  });
  const stop = startSecureStorageNotice();
  return {
    publish: (reason: string | null, pending = false) => publish(toCatalog(reason, pending)),
    stop,
  };
}

const toCatalog = (reason: string | null, pending: boolean) => ({
  storageCatalogError: reason === null ? null : { reason, pending },
});

describe("startSecureStorageNotice", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("raises one persistent notice while saved connections are sealed", () => {
    const notice = start();
    notice.publish(null);
    notice.publish("unreadable");
    notice.publish("encryption-unavailable", true);
    notice.publish(null);
    expect(add).not.toHaveBeenCalled();

    notice.publish("encryption-unavailable");
    notice.publish("encryption-unavailable");
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0]?.[0]).toMatchObject({
      title: "Saved connections are locked",
      timeout: 0,
    });

    notice.publish(null);
    expect(close).toHaveBeenCalledWith("notice");
    notice.stop();
    expect(close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith("notice");
  });
});
