# Public TCP ports on p0server

Use a public TCP port for an app that needs a separate protocol, such as an MQTT broker. For ordinary websites, keep using the app’s HTTPS address.

**A public port exposes the service on every IPv4 interface.** p0server’s HTTPS, sign-in, WAF and CrowdSec checks do not cover this traffic. Configure authentication and encryption in the service itself. Docker can publish ports past local firewall rules. Check your network and cloud firewall separately.

## Request a change

1. Deploy the app to [p0server](p0server.md). A service without an HTTP endpoint needs a working Docker health check.
2. Ask the agent in that project to open a specific server port and give the container port if it differs. In **No project**, use the thread that deployed the app.
3. Follow the review link, sign in to p0server and open the app’s **Ports** tab. Check the app, both ports and the reason. Approve or deny the request. Pending requests expire after 24 hours.
4. Ask the agent to check port status. The host must also be reachable from the intended clients.

Opening or closing a port replaces the container and briefly interrupts the app. A stopped app starts. The current port mappings survive deployments and rollbacks. To remove a mapping, ask the agent to close its server port or use **Ports**. Confirm the result there. If replacement fails, the previous container and its mappings can remain active.

p0server accepts server ports from 1024 to 65535, excluding management ports, ports already in use and the 20000–29999 routing range. It also refuses to expose an app’s sign-in-protected web port directly.

## Find which app reserves a port

If p0server refuses a port that appears unused, check the saved mappings over SSH. A rollback revision can reserve a fixed loopback port even when it has no running container.

```sh
sudo -u p0server p0s ports --host-port 8080
```

Omit `--host-port` to list all saved mappings, or add `--json` for scripts. Public ports belong to the app across revisions. Fixed loopback ports are listed separately for the current and rollback revisions.

The command skips pending requests and automatically assigned ports. An empty result does not guarantee availability. Other programs and server rules can still prevent a port from opening.

## Agent tools

In a p0code thread, `deploy_ports({})` lists current mappings and decisions. For example, an MQTT broker with its own TLS and authentication on port 8883 can request `deploy_ports({change: {action: "open", hostPort: 8883, reason: "MQTT over TLS"}})`. The optional `containerPort` defaults to the server port. Use `deploy_ports({change: {action: "close", hostPort: 8883}})` to close it. Plain MQTT on 1883 usually lacks encryption.

Clients connected directly to p0server’s MCP can use `request_public_port` and `public_port_status`. Their requests always require human review.

## Optional automatic changes

Review is on by default, including for Full access. Only enable automatic changes for a trusted p0code host. A holder of both the deploy token and its grant can change public ports for any app on that p0server. Keep the grant out of chat, scripts and command arguments.

1. Use a p0code host configured for the [OS keychain](secrets.md) and an HTTPS p0server account. Ask for the account ID from `deploy_status`.
2. In p0server **Settings → Public port requests**, select **Allow without review** for that host’s deploy token. Copy the one-time grant.
3. On the p0code host, run `p0 secrets port-grant set --account ACCOUNT_ID` under the same user and home as the server, with `P0CODE_SECRET_BACKEND=keychain`. Verify the server address at the prompt and paste the grant.

Only a user-created, top-level local thread in Full access and Default mode can use this grant. Auto, Plan, subagents, linked-environment threads and lower administrator ceilings still require review. Replacing the account’s deploy token requires a new grant.

To revoke access, select **Require review** in p0server, then run `p0 secrets port-grant remove --account ACCOUNT_ID` on the p0code host. A revoked grant left on the host causes automatic requests to fail. Revoking a grant leaves existing ports open.
