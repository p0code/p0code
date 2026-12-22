# Proxmox LXC

Enable **Proxmox LXC** in Settings → Plugins on the p0code machine that can reach Proxmox VE. Set up the file below first. The plugin provisions unprivileged Linux containers, not full virtual machines. It has no delete, overwrite, shell or arbitrary template tool.

## Operator setup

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

Disable and re-enable the plugin after editing. Disabling leaves existing containers running. Manage their lifecycle and free slots in Proxmox.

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
