# 19 · Screen sharing

Desktop-to-desktop WebRTC screen sharing between clients of one environment, with manual exchange
codes and opt-in pairing through the authenticated environment. User-facing behavior:
[computer-sharing.md](../user/computer-sharing.md).

## Trust boundaries

- **The authenticated environment relays, it never grants.** [`ScreenShareRelay`](../../apps/server/src/screenShare/ScreenShareRelay.ts)
  is an in-memory mailbox per pairing session: one host subscription, one viewer subscription,
  a signal budget, no media. It stamps each delivery with a per-auth-session tag so the host sees
  who asked without trusting the viewer's name or exposing credentials. Both RPCs need
  `preview:operate`; `screenShareEnabled` gates every subscribe and send. Turning that Labs setting
  off stops every live session, not only new ones.
- **The share code names its environment explicitly.** A host code encodes the connected host
  environment id with the random session id. The viewer resolves that environment only among the
  environments already connected on its computer, with no fallback to the primary or local
  environment. The subscription and every send stay pinned to that exact environment, and a
  disconnected pinned environment fails closed and tears the pairing down.
- **Signals cross the desktop boundary without credentials.** The desktop share panel talks to
  the main process, which hands the subscribe/send command to the authenticated app renderer
  (`ScreenShareRelayCoordinator`). The renderer uses its existing env connection. If the renderer
  disconnects, the bridge closes every panel subscription so active pairings end too.
- **Relay-only end reasons stay relay-only.** Peer signals cannot send `host-stopped`,
  `viewer-disconnected`, `relay-closed` or `sharing-disabled`, so a peer cannot forge a relay
  closure. The relay also resets a session's signal budget when its viewer leaves or drops, so a
  new viewer is not throttled by the previous one.
- **The host's panel is the authority.** The existing share panel owns the manual exchange codes,
  explicit host acceptance of signed-in viewers, source selection, media, the negotiated
  `controls` channel and `computerUseV2` native approvals. Signed-in pairing only replaces the
  offer/answer exchange; it does not add another control path or capture before the host accepts
  and picks a source.
- **A viewer panel cannot host.** Opened from a Mac's thread, the panel only joins: the main process
  refuses it sources, capture and host codes, whatever its renderer asks.
- **A computer must not view itself.** The app renderer refuses viewer codes for environments on its
  own machine, and the panel withholds its answer when every address in the offer is its own. The
  second check covers manual codes and servers the first cannot identify; mDNS-masked offers pass both.
- **Manual pairing stays independent.** Manual exchange codes work with the Labs setting off and
  keep working if the authenticated relay disconnects.

## Traps

- Signals are complete SDP with ICE gathering awaited, so the relay carries one offer and one
  answer. Don't drop the pairing subscription once the peer channel opens: the relay's disconnect
  notices are how an active share ends on the other side.
- The desktop share panel is a separate sandboxed window with no credentials; it must keep using
  the main-process bridge to the app renderer's authenticated connection.
- `ScreenShareEndReason` stays codes, not text, so a peer cannot put its own wording in the host's
  prompts or status lines.
