# Route regional deployments with Cloudflare

[Multi-region deployments](multi-region.md) can switch a single hostname between the primary region and all configured regions. You own the Cloudflare zone, load balancer, pools, origins, and monitors. p0code changes traffic routing on an existing zone load balancer.

## Prepare a dedicated load balancer

1. Create one Cloudflare pool for each of two to eight regions. Point each pool at the corresponding deployment origin. Avoid pointing origins back at the balanced hostname. Configure health monitors and verify that each region serves the app over HTTPS with the expected host header.
2. Create a dedicated, enabled, proxied load balancer for the public hostname. Start with steering off and the primary pool as both the only default pool and the fallback pool. Leave custom rules, pool sets, geographic mappings, session affinity, and custom pool weights unset.
3. Create a [Cloudflare API token](https://developers.cloudflare.com/fundamentals/api/reference/template/) with **Load Balancers Write** limited to this zone. It needs access to read and edit the balancer. Leave account-wide monitor and pool permissions out. Keep the token in the private server configuration, outside the app repository.
4. In the [regional configuration](multi-region.md), set `routing.hostname` to the exact lowercase hostname without a scheme, port, or path. Set `routing.zoneId`, `routing.balancerId`, and each region’s `poolId` to their respective 32-character lowercase hexadecimal IDs. Set `routing.token` to the token value without a bearer prefix. Put the primary region first and use a different pool for every region.

## Traffic changes and recovery

| Mode      | Default pools          | Steering | Fallback |
| --------- | ---------------------- | -------- | -------- |
| `multi`   | All configured regions | Random   | Primary  |
| `primary` | Primary only           | Off      | Primary  |

Random steering does not guarantee equal request counts or select the nearest region. Returning to primary changes traffic only. It leaves deployed versions and application data in place. Ensure the primary region can handle the full load before switching back.

p0code [reads the balancer](https://developers.cloudflare.com/api/load-balancers/account/methods/get/) before every change. It rejects mismatched identities, unrelated pools, disabled or unproxied balancers, and conflicting routing settings. Inspection reports `other` if an otherwise compatible balancer matches neither mode. p0code skips redundant writes. For a change it [patches only three routing fields](https://developers.cloudflare.com/api/load-balancers/account/methods/edit/) and reads the balancer again to verify them.

Keep other automation from editing the balancer during deployment. The read and write are separate operations. A timeout or failed verification can leave a change applied. Inspect Cloudflare’s current configuration before retrying. A successful readback confirms the configuration only. Check pool health, application responses and traffic separately. The integration cannot verify which deployment an operator assigned to each pool.
