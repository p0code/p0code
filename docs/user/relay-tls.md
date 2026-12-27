# HTTPS for a self-hosted relay

The installation mode determines where HTTPS ends.

| Installer choice                                      | Who handles the certificate for each machine     |
| ----------------------------------------------------- | ------------------------------------------------ |
| 2 · HTTP reverse proxy                                | Your proxy, such as Nginx Proxy Manager or Caddy |
| 1 · Direct, 3 · TCP passthrough, 4 · Shared-IP router | The linked machine                               |

## HTTP reverse proxy

Point both `relay.example.com` and `*.relay.example.com` to the proxy. Use a certificate covering both names. Forward both to the relay’s private HTTP listener, normally port 8080. Preserve the Host header and enable WebSocket upgrades.

The machine uses the proxy’s HTTPS endpoint. It skips certificate orders and renewals for this link. The proxy and relay can read the traffic, so use this mode only with infrastructure you trust. A connected tunnel means the machine signed in successfully. Open its address from another network to check wildcard DNS, the proxy’s certificate and routing.

## If the TLS mode changed

The machine remembers the TLS mode accepted at enrollment. A relay may start advertising a different mode after reinstallation. Older links without a saved mode expect end-to-end TLS. If the two modes differ, p0code pauses traffic, stops local certificate retries and asks you to link again.

1. Confirm which mode the relay operator configured. If the change was unexpected, restore the original mode and reconnect.
2. To accept the change, use **Link again** and sign in with the same relay account. When the relay still has its original account and machine records, this retains the machine address. A new setup token can assign a new address.
3. Review any previously exposed ports. Linking again clears those grants.

## Direct and TCP passthrough

The relay forwards encrypted traffic to the machine. For automatic certificate issuance, wildcard DNS and inbound HTTP on port 80 must reach the relay. Optional CAA records restrict which ACME account can issue certificates for those names. Before changing to a reverse proxy, check that any existing CAA restrictions allow your proxy’s certificate issuer.

See the [relay setup guide](../operations/02_relay-setup.md) for the installer choices and routing checks.
