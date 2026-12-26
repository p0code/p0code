# Cloudflare Tunnel

Use a hostname you own to reach one running p0code environment over HTTPS. This optional
plugin works independently of T3 Connect and the self-hosted relay. **Cloudflare terminates
TLS and can read traffic, including pairing requests and session data.** Anyone who reaches
the hostname can see the usual public p0code endpoints. Access to your work still requires
p0code authentication.

## Prepare a dedicated tunnel

On the machine running p0code, install a current `cloudflared` on the server's `PATH`.
Use a production server with a loopback HTTP listener. The plugin doesn't change which
interfaces the server listens on. Keep LAN access off if you only need the tunnel.

Use a dedicated, **locally managed** named tunnel, with no other connectors or private
network routes. For a new tunnel, run these commands with your own Cloudflare account and
replace `p0.example.com` with a hostname in your zone.

```sh
cloudflared tunnel login
cloudflared tunnel create p0code
cloudflared tunnel route dns p0code p0.example.com
```

Keep the tunnel's JSON credentials file private. Use mode `0600` on Unix. Never paste its
contents into chat. Dashboard-managed tokens, account certificates and quick tunnels aren't
supported. Require HTTPS at the Cloudflare edge and bypass caching for this hostname.

## Configure, enable and pair

Run these commands on the host as the user running p0code, with the same p0code home and
secret backend. Replace the example path with the credentials file from tunnel creation.

```sh
p0 plugin cloudflare configure p0.example.com --credentials-file ~/.cloudflared/TUNNEL-UUID.json
p0 plugin cloudflare enable
p0 plugin cloudflare status
```

Configuration stores a copy in p0code's server secret store and leaves the tunnel off.
Enabling publishes only this environment at the selected hostname and starts the connector
again when p0code restarts. You can also use **Settings → Plugins → Cloudflare Tunnel** to
switch it on or off and see its status.

Registration means the connector reached Cloudflare. To check DNS and HTTPS and issue a
one-time pairing link, run `p0 pair --cloudflare` in a private terminal. Scan the QR code
or open the link on the other device. Pairing stops if the public environment descriptor
redirects, needs an extra sign-in, or identifies a different environment. Ordinary
`p0 pair`, relay links and guest links keep their existing addresses.

## Stop or change the tunnel

Run `p0 plugin cloudflare disable` to stop the connector before reconfiguring or retrying a
failed start. If this is your only connection, disabling it disconnects you. To remove
p0code's stored copy after disabling, run `p0 plugin cloudflare forget`. The original JSON
file, Cloudflare tunnel and DNS record remain yours to manage. Revoke paired devices and
unused links separately in **Sharing & access**.
