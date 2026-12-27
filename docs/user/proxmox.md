# Proxmox LXC

Enable **Proxmox LXC** in Settings → Plugins on the p0code machine that can reach Proxmox VE. Set up the file below first. The plugin provisions unprivileged Debian and Alpine containers. Deployments stay in Proxmox until you remove them. You can also opt in to disposable test containers and Debian virtual machines that the plugin cleans up automatically.

## Operator setup

Use the [restricted account setup script](../proxmox/README.md) on your Proxmox host to check the pools, bridges and storage, create the token and write the configuration. Run `plan` first to review the proposed changes. To set up manually, follow the steps below.

1. Download Debian and Alpine container templates to the chosen node. Copy their exact volume IDs from `pveam list local`. Create a resource pool, reserve unused VM IDs exclusively for this plugin, and select storage that supports container root disks. Use a bridge with DHCP and appropriate firewall rules.
2. Create a dedicated, privilege-separated Proxmox API token. Scope the user and token to the intended pool, storage and network for container allocation, configuration, start and audit. Check the [Proxmox API viewer](https://pve.proxmox.com/pve-docs/api-viewer/) for your version. Keep TLS verification on. For a private CA, configure the p0code server with `NODE_EXTRA_CA_CERTS` pointing to its PEM certificate before starting.
3. Create `plugins/proxmox-lxc/config.json` under the server state directory (normally `~/.p0code/userdata`). Restrict the directory to the server user and the file to mode 0600. Replace the sample values below. Supply only the public half of the deployment key. A full-access local process with the same OS user can read this file, so use a trusted host and isolate it from untrusted agents.

```json
{
  "origin": "https://pve.example.com:8006",
  "token": "deploy@pve!lxc=REPLACE",
  "node": "pve",
  "pool": "apps",
  "storage": "local-lvm",
  "bridge": "vmbr1",
  "ids": [301, 302],
  "debian": "local:vztmpl/debian-13-standard_13.1-2_amd64.tar.zst",
  "alpine": "local:vztmpl/alpine-3.22-default_20250617_amd64.tar.xz",
  "publicKey": "ssh-ed25519 REPLACE",
  "cores": 1,
  "memoryMiB": 512,
  "diskGiB": 8
}
```

Disable and re-enable the plugin after editing. Disabling leaves containers running and pauses automatic cleanup. Finish test leases before changing slots or disabling the plugin. Manage deployment containers and free their slots directly in Proxmox.

## Ask an agent

In a local Full access thread in Default mode, ask “Create an Alpine LXC named web in slot 301, wait for creation to finish and tell me its IP.” Creation starts immediately and enables boot at host startup. The agent uses these calls in separate `p0_code` snippets.

```js
return await p0.proxmox.options();
```

```js
return await p0.proxmox.create({ vmid: 301, os: "alpine", hostname: "web" });
```

Pass the returned task ID to `p0.proxmox.progress({task})`. Wait for `status` to be `stopped` and `exit` to be `OK`. Check `p0.proxmox.status({vmid: 301})` for the DHCP address. Check Proxmox task history before retrying a timed-out request.

For application deployment, verify the SSH host key and ensure the template runs SSH. Use the matching private key with your existing SSH deployment workflow. The plugin does not install Docker or p0server inside the guest.

## Disposable test boxes

To let agents run tests in temporary containers, add the following top-level field to the same configuration file. Leave it out to keep test boxes disabled. Set the deployment `ids` array to `[]` if you only want test boxes.

```json
{
  "testBoxes": {
    "pool": "agent-tests",
    "bridge": "vmbr2",
    "publicKey": "ssh-ed25519 REPLACE",
    "ttlMinutes": 30,
    "slots": [
      { "vmid": 401, "ipv4": "10.80.0.20" },
      { "vmid": 402, "ipv4": "10.80.0.21" }
    ]
  }
}
```

- Reserve 1–16 unused IDs and private IPv4 addresses exclusively for this p0code server. Use a separate pool and isolated bridge. The plugin uses static /24 addresses with no default gateway. Give the server direct access to port 22. Configure the Proxmox firewall to isolate guests from each other, management services and production networks. The plugin enables the interface firewall flag. The owner supplies the rules.
- Allow the token to check ID availability, read task and guest state, and create, stop and delete containers in the test pool. Keep other users and automation from reassigning these IDs. Proxmox checks and mutations are separate requests.
- Use templates that start SSH, generate fresh host keys and allow root login with the test public key. Make the matching private key available through your normal SSH setup. Never put it in the plugin file or chat. Test boxes use the same template and resource limits as deployments, with boot at host startup disabled. LXC shares the host kernel. Use a stronger isolation boundary for untrusted workloads.

Ask a local Full access agent in Default mode to “Run my tests in a temporary Debian Proxmox box, copy back the results and remove it.” Each thread can lease one box. The owner sets a fixed lifetime of 5–120 minutes starting at reservation. Work does not extend it.

The agent calls these methods in separate `p0_code` snippets.

```js
return await p0.proxmox.createBox({ os: "debian" });
```

```js
return await p0.proxmox.boxStatus();
```

After a timeout, check status before trying to create again. When the result says `ready`, the plugin has checked the guest configuration, the assigned address on eth0 and the SSH banner. Verify the fresh host key through a trusted channel such as the Proxmox console before connecting with the returned SSH host, user and port. The plugin does not sign in. Copy in the files you need and save results elsewhere before expiry.

```js
return await p0.proxmox.destroyBox({ leaseId: "LEASE_ID_FROM_STATUS" });
```

Check `boxStatus()` until it returns `absent`. Cleanup also runs at plugin startup and about every 15 seconds while enabled. It continues across restarts from saved leases. Stopping and deleting are asynchronous, so a box may outlive its lease during an outage or while Proxmox finishes tasks. If cleanup fails, check Settings → Plugins and the node's tasks. A changed hostname, ownership marker or network configuration blocks deletion. Review the guest manually before freeing its slot. Never copy a leased guest's identity onto another guest.

## Disposable Debian VMs

For a separate kernel, enable QEMU guests in the test pool. Follow [the VM setup steps](../proxmox/README.md#optional-debian-vms). The account script adds the following `vms` field inside `testBoxes` when you set `VM_SLOTS` and `VM_IMAGE`.

```json
{
  "vms": {
    "image": "p0-templates:import/debian-13-genericcloud-amd64.raw",
    "slots": [{ "vmid": 451, "ipv4": "10.80.0.30" }]
  }
}
```

Ask the agent to use a temporary Debian VM. `options().testBoxes.vmCapacity` gives the configured number of VM slots. Omit `kind` to keep using containers.

```js
return await p0.proxmox.createBox({ kind: "vm", os: "debian" });
```

Use the same `boxStatus()` and `destroyBox({leaseId})` calls as for containers. Each thread gets one lease across both types. The VM uses the test SSH key and the `debian` account. Readiness means the configured guest matches the lease and an SSH server responds at its reserved address. Verify the SSH host key independently before sending files.

Moving the VM out of the test pool, attaching additional disks or changing its identity or network can prevent automatic cleanup. Restore the original configuration or review and remove the VM manually, then check status again. Finish all leases before changing configuration or disabling the plugin.
