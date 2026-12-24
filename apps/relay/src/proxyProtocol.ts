// The header deadline follows the socket's lifetime, outside any Effect runtime.
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import * as NodeNet from "node:net";

const SIGNATURE = Buffer.from("0d0a0d0a000d0a515549540a", "hex");
/** Addresses plus optional TLVs; HAProxy stays far below this. */
const MAX_BODY = 1024;

/** Parses `192.168.1.23` and `172.20.0.0/16` entries into a matcher for router addresses. */
export function routerAddresses(entries: readonly string[]): NodeNet.BlockList {
  const list = new NodeNet.BlockList();
  for (const entry of entries) {
    const [address = "", prefix, extra] = entry.split("/");
    const family = NodeNet.isIPv4(address) ? "ipv4" : "ipv6";
    const bits = prefix === undefined ? undefined : Number(prefix);
    if (
      !NodeNet.isIP(address) ||
      extra !== undefined ||
      (prefix !== undefined && !/^[0-9]{1,3}$/.test(prefix)) ||
      (bits !== undefined && (bits < 1 || bits > (family === "ipv4" ? 32 : 128)))
    )
      throw new Error(`Invalid PROXY protocol router address: ${entry}`);
    if (bits === undefined) list.addAddress(address, family);
    else list.addSubnet(address, bits, family);
  }
  return list;
}

export function isRouter(list: NodeNet.BlockList, address: string | undefined): boolean {
  return address !== undefined && list.check(address, NodeNet.isIPv6(address) ? "ipv6" : "ipv4");
}

/** Returns undefined until the header is complete, and a null address when it names no client. */
export function parseProxyHeader(
  bytes: Buffer,
): { address: string | null; bytesConsumed: number } | undefined {
  const known = Math.min(bytes.length, SIGNATURE.length);
  if (!bytes.subarray(0, known).equals(SIGNATURE.subarray(0, known)))
    throw new Error("Expected a PROXY protocol v2 header");
  if (bytes.length < 16) return undefined;
  const command = bytes[12];
  if (command !== 0x20 && command !== 0x21) throw new Error("Unsupported PROXY protocol command");
  const size = bytes.readUInt16BE(14);
  if (size > MAX_BODY) throw new Error("PROXY protocol header too large");
  if (bytes.length < 16 + size) return undefined;
  const body = bytes.subarray(16, 16 + size);
  let address: string | null = null;
  if (command === 0x21 && bytes[13] === 0x11 && size >= 12) address = body.subarray(0, 4).join(".");
  else if (command === 0x21 && bytes[13] === 0x21 && size >= 36) {
    const groups = Array.from({ length: 8 }, (_, index) =>
      body.readUInt16BE(index * 2).toString(16),
    );
    address = new NodeNet.SocketAddress({ family: "ipv6", address: groups.join(":") }).address;
  }
  return { address, bytesConsumed: 16 + size };
}

/** Consumes the header and leaves the rest of the stream, paused, for the next reader. */
export function readProxyHeader(
  socket: NodeNet.Socket,
  timeoutMs = 10_000,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    let bytes = Buffer.alloc(0);
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("close", onEnd);
    };
    const fail = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error("PROXY protocol timeout")), timeoutMs);
    const onEnd = (): void => fail(new Error("Socket closed before PROXY protocol header"));
    const onData = (chunk: Buffer): void => {
      bytes = Buffer.concat([bytes, chunk]);
      try {
        const header = parseProxyHeader(bytes);
        if (!header) return;
        socket.pause();
        cleanup();
        if (header.bytesConsumed < bytes.length)
          socket.unshift(bytes.subarray(header.bytesConsumed));
        resolve(header.address);
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    };
    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.once("close", onEnd);
  });
}
