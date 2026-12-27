const HOST_CANDIDATE = /^a=candidate:\S+ \d+ \S+ \d+ (\S+) \d+ typ host/gim;

/** Addresses a peer gathered from its own network interfaces, without loopback and mDNS names. */
function hostAddresses(sdp: string): ReadonlySet<string> {
  return new Set(
    [...sdp.matchAll(HOST_CANDIDATE)]
      .map((match) => match[1]!.toLowerCase())
      .filter(
        (address) =>
          !address.endsWith(".local") && !address.startsWith("127.") && address !== "::1",
      ),
  );
}

/**
 * Whether an offer comes from this computer. Every address must match: bridge addresses such as
 * 172.17.0.1 repeat on unrelated machines. Offers that hide their addresses can't be identified.
 */
export function isOwnScreenOffer(offer: string, ownDescription: string): boolean {
  const offered = hostAddresses(offer);
  const own = hostAddresses(ownDescription);
  return offered.size > 0 && [...offered].every((address) => own.has(address));
}
