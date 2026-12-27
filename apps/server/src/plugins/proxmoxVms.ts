import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { type Config, error, type makeProxmoxApi, task } from "./proxmoxApi.ts";

type Request = ReturnType<typeof makeProxmoxApi>["request"];
type Boxes = NonNullable<Config["testBoxes"]>;
type Guest = { vmid: number; ipv4: string; name: string; description: string };
const flag = Schema.Union([Schema.Boolean, Schema.Literals([0, 1])]);
const isVm = Schema.is(
  Schema.Struct({
    name: Schema.String,
    description: Schema.String,
    net0: Schema.String,
    ipconfig0: Schema.String,
    ciuser: Schema.String,
    scsi0: Schema.String,
    ide2: Schema.String,
    onboot: Schema.optionalKey(flag),
    protection: Schema.optionalKey(flag),
    template: Schema.optionalKey(flag),
  }),
);

// Import storage reports file length. Only raw images have a matching virtual disk size.
export const checkVmImage = Effect.fn("proxmox.checkVmImage")(function* (
  request: Request,
  image: string,
  diskGiB: number,
) {
  const volumes = yield* request(
    "/storage/" + image.split(":")[0] + "/content?content=import",
    Schema.Array(Schema.Struct({ volid: Schema.String, size: Schema.optionalKey(Schema.Number) })),
  );
  const bytes = volumes.find((v) => v.volid === image)?.size;
  if (!bytes || bytes < 0 || bytes > diskGiB * 1024 ** 3)
    return yield* error(
      "Check the Debian raw image on import storage and its size against diskGiB.",
    );
});

export function createVm(request: Request, c: Config, boxes: Boxes, image: string, guest: Guest) {
  return request(
    "/qemu",
    task,
    new URLSearchParams({
      vmid: String(guest.vmid),
      name: guest.name,
      description: guest.description,
      pool: boxes.pool,
      cores: String(c.cores),
      memory: String(c.memoryMiB),
      ostype: "l26",
      scsihw: "virtio-scsi-pci",
      scsi0: c.storage + ":0,import-from=" + image,
      ide2: c.storage + ":cloudinit,media=cdrom",
      boot: "order=scsi0",
      ciuser: "debian",
      sshkeys: encodeURIComponent(boxes.publicKey),
      net0: "virtio,bridge=" + boxes.bridge + ",firewall=1",
      ipconfig0: "ip=" + guest.ipv4 + "/24",
      start: "1",
      onboot: "0",
    }),
  );
}

export const ownsVm = Effect.fn("proxmox.ownsVm")(function* (
  request: Request,
  c: Config,
  boxes: Boxes,
  guest: Guest,
) {
  const members = yield* request(
    "/cluster/resources?type=vm",
    Schema.Array(
      Schema.Struct({
        vmid: Schema.Int,
        node: Schema.String,
        type: Schema.String,
        pool: Schema.optionalKey(Schema.String),
      }),
    ),
  );
  if (
    !members.some(
      (m) =>
        m.vmid === guest.vmid && m.type === "qemu" && m.node === c.node && m.pool === boxes.pool,
    )
  )
    return false;
  const vm = yield* request(
    "/qemu/" + guest.vmid + "/config",
    Schema.Record(Schema.String, Schema.Unknown),
  );
  if (
    !isVm(vm) ||
    vm.name !== guest.name ||
    vm.description.trim() !== guest.description ||
    vm.onboot ||
    vm.protection ||
    vm.template ||
    vm.lock ||
    vm.ciuser !== "debian"
  )
    return false;
  const net = vm.net0.split(",");
  const disk = (drive: string, suffix: string) => {
    const volume = drive.replace(/^file=/, "").split(",")[0] ?? "";
    const prefix = "vm-" + guest.vmid + "-" + suffix;
    return (
      volume.startsWith(c.storage + ":" + prefix) ||
      volume.startsWith(c.storage + ":" + guest.vmid + "/" + prefix)
    );
  };
  return (
    net.includes("bridge=" + boxes.bridge) &&
    net.includes("firewall=1") &&
    vm.ipconfig0 === "ip=" + guest.ipv4 + "/24" &&
    disk(vm.scsi0, "disk-") &&
    disk(vm.ide2, "cloudinit") &&
    !Object.keys(vm).some(
      (key) =>
        /^(?:net|ide|virtio|scsi|sata|efidisk|tpmstate|unused)\d+$/.test(key) &&
        !["net0", "scsi0", "ide2"].includes(key),
    )
  );
});
