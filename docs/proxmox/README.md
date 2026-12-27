# Restricted Proxmox account for p0code

`setup.sh` creates the Proxmox VE account, token and permissions for the **Proxmox LXC** plugin,
and writes the plugin's `config.json`. It supports Proxmox VE 8 and 9. What the plugin can do is
described in [Proxmox LXC](../user/proxmox.md).

## Prepare the host

Create these yourself first. The script checks them and refuses anything shared with other guests.

- **Guest storage** for `images,rootdir` only. Proxmox has no quota for an account, so give this
  storage a fixed size, such as its own thin pool or a ZFS dataset with a quota.
- **Template storage** for `vztmpl,iso,import` only, with one Debian and one Alpine template. For
  example:

  ```sh
  pvesm add dir p0-templates --path /var/lib/p0-templates --content vztmpl,iso
  pveam update
  pveam download p0-templates debian-13-standard_13.1-2_amd64.tar.zst
  ```

- **Two plain Linux bridges** (or VNets) that are not VLAN aware: one with DHCP for deployments, one
  isolated for test guests. Filter their traffic on the router or host, not only on the guest.
- **Unused VMIDs** for deployments, test containers and, if you want them, test VMs.
- In a cluster, limit both storages to the one node: `pvesm set p0-guests --nodes pve`.

## Optional Debian VMs

Leave `VM_SLOTS` and `VM_IMAGE` empty for containers only. For VMs, use Proxmox VE with support for [QEMU disk imports](https://github.com/proxmox/qemu-server/blob/master/src/PVE/API2/Qemu.pm) from `import` storage. The account needs `Pool.Audit` on the test pool to confirm VM membership before cleanup.

1. Allow `images` on the guest storage and `import` on the template storage. Supply a trusted, uncompressed Debian generic cloud **raw** image with cloud-init, SSH and a fresh host key on first boot. Verify the image against the distributor's signed checksums. Never rename a qcow2 file to `.raw`.
2. Set `VM_IMAGE` to its exact Proxmox volume ID, for example `p0-templates:import/debian-13-genericcloud-amd64.raw`. The plugin copies this image for each VM. Its size must fit `DISK_GIB`. Allow room for cloud-init and storage overhead as well.
3. Set `VM_SLOTS` in `setup.conf`, for example `451=10.80.0.30 452=10.80.0.31`. Use 1–16 dedicated slots, avoiding all other IDs and addresses. The test bridge must let the p0code server reach each address on TCP 22. VMs use a /24 with no default gateway and the same test key, TTL, core count and memory limit as test containers.
4. After setup, use the [agent's VM workflow](../user/proxmox.md#disposable-debian-vms). Reserve the test pool exclusively for these guests. Proxmox checks and mutations are separate requests, so avoid concurrent changes to the same guests.

## Run it

Copy this folder to the Proxmox host, then as root:

```sh
cp setup.conf.example setup.conf   # edit it; it holds no secrets
bash setup.sh plan setup.conf      # checks everything, prints each command, changes nothing
bash setup.sh apply setup.conf
```

`apply` can be repeated. It only adds what is missing and stops if the account has any other rights.

On the p0code server, move the config over and delete the copy on the host. The path is for a
default install.

```sh
dir=~/.p0code/userdata/plugins/proxmox-lxc
mkdir -p "$dir" && chmod 700 "$dir"
(umask 077 && scp root@pve.example.com:/root/p0code-proxmox/config.json "$dir/config.json")
chmod 600 "$dir/config.json"
ssh root@pve.example.com rm /root/p0code-proxmox/config.json
```

Turn **Proxmox LXC** off and on in **Settings → Plugins**. If something is missing, the plugin's
status names the file or the settings to fix. If Proxmox uses a private certificate authority, start
the p0code server with `NODE_EXTRA_CA_CERTS` set to its certificate. Do not turn off TLS checks.

The token is never printed or passed on a command line. Anyone who can read `config.json` can use
it, including agents running as the same user with Full access.

## What the account can do

`p0code@pve` has no password and is in no group. Its token is privilege separated. Every grant is
limited to one path and does not propagate.

| Path                       | Role             | Privileges                                                                                  |
| -------------------------- | ---------------- | ------------------------------------------------------------------------------------------- |
| `/pool/` both pools        | `P0codeGuest`    | `VM.Allocate`, `VM.Audit`, `VM.PowerMgmt`, `VM.Config.` CPU, Disk, Memory, Network, Options |
| `/pool/` test pool         | `P0codeTestVM`   | `Pool.Audit` and `VM.Config.` CDROM, Cloudinit, HWType. Only when `VM_SLOTS` is set         |
| `/storage/` guest storage  | `P0codeStorage`  | `Datastore.AllocateSpace`                                                                   |
| `/storage/` template store | `P0codeTemplate` | `Datastore.Audit`, which is enough to read templates                                        |
| `/sdn/zones/…` two bridges | `P0codeNetwork`  | `SDN.Use`                                                                                   |

It has no `Sys.*`, `Permissions.Modify`, `User.*`, `Pool.Allocate`, `Datastore.Allocate`, console,
guest agent, backup, snapshot, clone or migration rights. So it cannot manage the host, change
permissions, reach guests outside its pools, pull other guests into them, or create privileged
containers.

## What Proxmox cannot enforce

The plugin adds these limits. Someone using the token directly could pass them.

- **VMIDs.** The token can create a guest under any unused VMID, but only in its own pools. A grant on
  `/vms/{vmid}` would be tighter, but Proxmox deletes it when the guest is destroyed, so the slot
  would work only once.
- **CPU, memory and number of guests.** Only the storage size is a hard limit.
- **Guest type.** `VM.Allocate` covers containers and VMs, so leaving `VM_SLOTS` empty removes VM
  hardware, CD and cloud-init rights but not basic VM creation.
- **Firewall and addresses.** The token can change its own guests' network settings, including the
  firewall switch. The bridge itself must be isolated.
- **Existence of VMIDs.** Any signed-in Proxmox account can check whether a VMID is in use.

If the datacenter's `next-id` option has `enforce` and `unique` set, a VMID cannot be used twice.
Turn off `unique`, or reusing a slot will fail.

## Change or remove it

- **New slots or limits:** edit `setup.conf`, run `apply`, and make the same edit in the server's
  `config.json`. If you change a pool, storage or bridge, `apply` prints the command that removes
  the old grant.
- **Replace the token:** run `bash setup.sh rotate setup.conf` and move the new `config.json` over.
  The old token stops working at once.
- **Expire the token:** `pveum user token modify p0code@pve automation --expire UNIX_TIME`.
- **Remove access:** `bash setup.sh remove setup.conf`. Guests, pools and storage stay.
- **Review it:** `pveum user token permissions p0code@pve automation`.

Privileges follow the [Proxmox user management guide](https://pve.proxmox.com/pve-docs/chapter-pveum.html)
and the checks in the [API viewer](https://pve.proxmox.com/pve-docs/api-viewer/).
