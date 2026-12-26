# Disposable cloud test VMs

Enable **Disposable test VMs** to let an agent create a temporary Linux server in your Hetzner Cloud project, run tests over SSH and delete the server. The agent stays in its original p0code thread. For a longer-lived remote agent environment, see [Remote sandboxes](./sandboxes.md).

**This costs money.** Review [Hetzner billing](https://docs.hetzner.com/cloud/billing/faq/) and the price for the selected server, public IPv4 and traffic. Hetzner rounds server usage up to whole hours and keeps billing powered-off servers until deletion. Lifetime and creation limits do not cap the bill.

## Operator setup

1. Use a dedicated Hetzner project and a trusted p0code host. Register a dedicated SSH public key with Hetzner and keep the private key on the agent host. Configure a cloud firewall to allow SSH only from the host's egress IP. Note the numeric IDs of the SSH key and firewall, then create a read/write API token for this project.
2. Create `plugins/test-vms/config.json` in the p0code server state directory (normally `~/.p0code/userdata`). Limit the directory and file to the server user (0700 and 0600 on Unix). Replace the sample token, IDs, region and server type with your choices. Use an available Debian or Ubuntu image. Never paste credentials in chat. A process running as the same OS user with Full access can read the file.
3. Review the spend settings and enable **Settings → Plugins → Disposable test VMs**. This authorizes paid creation within these limits. The agent must acknowledge charges on each create call. There is no separate confirmation dialog.

```json
{
  "allowPaidCreation": true,
  "token": "REPLACE_WITH_PROJECT_API_TOKEN",
  "serverType": "cx23",
  "location": "fsn1",
  "image": "ubuntu-24.04",
  "sshKeyId": 12345,
  "firewallId": 67890,
  "ttlMinutes": 30,
  "maxCreatesPerDay": 1
}
```

The plugin allows one VM at a time per p0code server, 1–24 create attempts per UTC day and a lifetime of 5–120 minutes from reservation. An unsuccessful or timed-out request counts toward the daily limit. Keep the configuration and project unchanged until cleanup completes.

## Run a test

In a local Full access thread in Default mode, ask the agent to check the VM settings. After reviewing costs, give it a specific task, for example “I approve one paid test VM. Verify the SSH host key with me, run the smoke tests on the current commit, bring back the results and delete the VM even if tests fail.”

The agent uses separate `p0_code` snippets in the same thread.

```js
return await p0.testVm.options();
```

```js
return await p0.testVm.create({ acceptCharges: true });
```

```js
return await p0.testVm.status();
```

Wait for `running` and an IPv4 address. SSH and first-boot setup may still be starting. [Connect as root](https://docs.hetzner.com/cloud/servers/getting-started/connecting-to-the-server/) with the registered key. Verify the host key fingerprint through an independent trusted channel before accepting it. Keep host key checks on and SSH agent forwarding off.

For example, after trusting the host key, replace the example address and key path below. Review the committed files for secrets and confirm the upload is authorized first. This copies only the committed tree. It omits uncommitted changes, submodule contents and Git history.

```sh
host=root@192.0.2.4
key=~/.ssh/test-vm
ssh -a -o StrictHostKeyChecking=yes -i "$key" "$host" 'cloud-init status --wait && mkdir /tmp/project'
git archive HEAD | ssh -a -o StrictHostKeyChecking=yes -i "$key" "$host" 'tar -xf - -C /tmp/project'
```

Install the project's test dependencies in the guest, run tests as an unprivileged user and save results outside the VM before expiry. The plugin does not copy the project, install dependencies or manage SSH credentials.

## Confirm cleanup

Use the exact server ID from status in the creating thread. Deletion permanently removes the test server and its local files.

```js
return await p0.testVm.destroy({ id: 123456 });
```

Check `p0.testVm.status()` until it reports `absent`. After a timeout, check status and the [Hetzner Console](https://console.hetzner.cloud/) before retrying. A `pending` reservation can persist until expiry if the creation response was lost.

**Automatic deletion is best effort.** The enabled plugin checks expiry at startup and about once a minute while p0code is online. Connectivity failures, an expired token, a changed VM name or label, or stopping the server or plugin can delay or prevent cleanup. If the thread becomes unavailable or cleanup fails, check the dedicated project in the console, verify the server ID, `p0-test-` name and `p0-test-vm` label, delete the matching server and check for remaining billable resources. Confirm cleanup before switching projects, disabling the plugin or revoking its token.
