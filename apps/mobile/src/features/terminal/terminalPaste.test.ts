import { describe, expect, it } from "vite-plus/test";

import { TERMINAL_WRITE_MAX_LENGTH, type TerminalWriteInput } from "@t3tools/contracts";
import { createTerminalPasteSession } from "./terminalPaste";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("terminal paste session", () => {
  it("keeps a keystroke behind a queued split write", async () => {
    const session = createTerminalPasteSession();
    session.reset(true);
    const firstChunk = deferred<boolean>();
    const started = deferred<void>();
    const writes: string[] = [];
    const send = async (data: string) => {
      writes.push(data);
      if (writes.length === 1) {
        started.resolve();
        return firstChunk.promise;
      }
      return true;
    };
    const a = "a".repeat(TERMINAL_WRITE_MAX_LENGTH);
    const b = "b".repeat(TERMINAL_WRITE_MAX_LENGTH);
    const first = session.write(a + "1", send);
    await started.promise;
    const second = session.write(b + "2", send);
    const key = session.write("k", send);
    expect(writes).toEqual([a]);

    firstChunk.resolve(true);
    await Promise.all([first, second, key]);
    expect(writes).toEqual([a, "1", b, "2", "k"]);
  });

  it.each(["\x03"])(
    "sends %j past a held split write and drops the input queued before it",
    async (control) => {
      const session = createTerminalPasteSession();
      session.reset(true);
      const firstChunk = deferred<boolean>();
      const started = deferred<void>();
      const writes: Array<[string, TerminalWriteInput["plainWrite"]]> = [];
      const send = async (data: string, phase?: TerminalWriteInput["plainWrite"]) => {
        writes.push([data, phase]);
        if (writes.length > 1) return true;
        started.resolve();
        return firstChunk.promise;
      };
      const large = "a".repeat(TERMINAL_WRITE_MAX_LENGTH + 1);
      const pasted = session.write(large, send);
      await started.promise;
      const typed = session.write("rm -rf build", send);
      const interrupt = session.write(control, send);
      expect(writes.map(([data]) => data)).toEqual([large.slice(0, -1), control]);

      await interrupt;
      const fresh = session.write("fresh", send);
      firstChunk.resolve(true);
      await Promise.all([pasted, typed, fresh]);
      expect(writes.slice(2)).toEqual([
        ["", "abort"],
        ["fresh", undefined],
      ]);
    },
  );

  it("drops a paste whose clipboard read is still pending after Ctrl+C", async () => {
    const session = createTerminalPasteSession();
    session.reset(true);
    const writes: string[] = [];
    const send = async (data: string) => {
      writes.push(data);
      return true;
    };
    const clipboard = deferred<string>();
    const stale = session.paste({
      readText: () => clipboard.promise,
      write: send,
      onReadError: () => {},
    });
    await session.write("\x03", send);
    clipboard.resolve("stale");
    await stale;
    await session.paste({ readText: async () => "fresh", write: send, onReadError: () => {} });
    expect(writes).toEqual(["\x03", "fresh"]);
  });
});
