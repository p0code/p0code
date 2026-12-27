# Deploy one app in multiple regions

Use **Multi-region deployments** to ship one image to two to eight p0servers. Your self-hosted relay advertises the list of servers. The p0code host talks directly to each server over HTTPS. A dedicated [Cloudflare Load Balancer](./region-routing.md) distributes traffic. Cloudflare Load Balancing can cost extra. Ordinary DNS and the Cloudflare Tunnel plugin alone cannot perform this switch.

Use a stateless app or arrange your own shared data, storage, secrets and session handling. Local volumes and databases stay on their respective machines.

## Set up the group

In **Settings → Plugins**, choose the p0code machine that will coordinate deployments under
**Manage plugins on**. To keep it available while your laptop is offline, choose a server
running p0code. The p0servers in the group receive deployments. Only the coordinator needs
the plugin and its configuration file.

1. [Link this p0code environment to your relay](../operations/02_relay-setup.md). On the relay, set `RELAY_DEPLOY_SERVERS=https://eu-admin.example.org,https://us-admin.example.org` and apply the configuration. The plugin checks the connected relay and its advertised server addresses before a rollout.
2. On each [p0server](./p0server.md), run `sudo -u p0server p0s token create --label regional-deploy`. Keep each token with its own HTTPS admin origin. These tokens control Docker. Arrange registry access and configure each app's environment, storage and access restrictions separately. A new app uses the normal p0server defaults and can be publicly reachable as soon as deployed.
3. [Configure the load balancer](./region-routing.md). Attach the public hostname to the app on each server, or use a matching [per-endpoint Host override](https://developers.cloudflare.com/load-balancing/additional-options/override-http-host-headers/). Verify HTTPS, routing and health monitors on each origin. A running container alone cannot prove the public hostname works.
4. Create `plugins/multi-region/config.json` under the server state directory, normally `~/.p0code/userdata`. Keep it outside the repository. Restrict the directory to the server user and the file to mode 0600 on Unix. Processes running as that user can read the credentials. Replace every example value. List the primary region first.

```json
{
  "relayUrl": "https://relay.example.org",
  "app": "shop",
  "repository": "ghcr.io/example/shop",
  "port": 8080,
  "routing": {
    "hostname": "shop.example.org",
    "zoneId": "11111111111111111111111111111111",
    "balancerId": "22222222222222222222222222222222",
    "token": "REPLACE_CLOUDFLARE_TOKEN"
  },
  "regions": [
    {
      "server": "https://eu-admin.example.org",
      "poolId": "33333333333333333333333333333333",
      "token": "p0s_REPLACE_EU"
    },
    {
      "server": "https://us-admin.example.org",
      "poolId": "44444444444444444444444444444444",
      "token": "p0s_REPLACE_US"
    }
  ]
}
```

On the selected machine, enable **Settings → Plugins → Shop → Multi-region deployments**. The plugin manages one app per environment. Disable and re-enable it after changing the file.

## Deploy and switch traffic

[Build once](./offload-builds.md) with `--build-only`. The result must be the configured repository followed by `@sha256:` and a 64-character lowercase digest. In a local Full access thread in Default mode, ask the agent to use the following calls through `p0_code`. Confirm the rollout and traffic switch separately. Once enabled, the plugin does not display another authorization dialog.

| Call                                                 | Effect                                                                                                                                   |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `p0.regions.inspect()`                               | Refresh container state, health, image and routing.                                                                                      |
| `p0.regions.status()`                                | Read the current operation. Wait until it completes before starting the next.                                                            |
| `p0.regions.deploy({image, confirm:"shop"})`         | Deploy replicas in reverse order, primary last. Routing stays as configured. Already active regions may serve the new image immediately. |
| `p0.regions.route({mode:"multi", confirm:"shop"})`   | Switch traffic after every server reports a running container on the same digest and no failed or pending Docker health check.           |
| `p0.regions.route({mode:"primary", confirm:"shop"})` | Return traffic to the running primary, including when replicas are unavailable.                                                          |

Operations stop on a deployment failure. Earlier successful regions stay deployed. Inspect before retrying. The plugin skips the current digest, so restart stopped containers in the panel. To roll back, deploy the previous digest. If the relay is unavailable, restore primary-only routing in Cloudflare. Disabling the plugin or restarting p0code clears the in-memory operation status and can interrupt a request after a server has accepted it. Inspect again before making further changes.
