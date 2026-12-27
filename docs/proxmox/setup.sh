#!/usr/bin/env bash
# Create a restricted Proxmox VE account for p0code. Run as root on a Proxmox VE 8 or 9 node:
#
#   bash setup.sh plan   setup.conf          check everything and print the commands, change nothing
#   bash setup.sh apply  setup.conf          run them and write the plugin's config.json
#   bash setup.sh rotate setup.conf          replace the API token and write a new config.json
#   bash setup.sh remove setup.conf          delete the account, token and roles; keep guests and pools
#
# Every command that changes Proxmox goes through run(), which prints it first. The API token is
# never printed, passed as an argument or stored in a shell variable. See README.md for the limits
# of what Proxmox can enforce.
set -euo pipefail
set +x # A caller's `bash -x` must not trace anything here.
umask 077

ACCOUNT="p0code@pve"
TOKEN_ID="automation"
TOKEN="$ACCOUNT!$TOKEN_ID"
OUT_DIR="${P0CODE_PROXMOX_OUT:-/root/p0code-proxmox}"

# The complete set of rights. Anything not listed is not granted.
ROLE_GUEST="P0codeGuest"       # on both pools
ROLE_VM="P0codeTestVM"         # added on the test pool, only when VM_SLOTS is set
ROLE_STORAGE="P0codeStorage"   # on the guest disk storage
ROLE_TEMPLATE="P0codeTemplate" # on the template storage
ROLE_NETWORK="P0codeNetwork"   # on the two bridges
ROLES="$ROLE_GUEST $ROLE_VM $ROLE_STORAGE $ROLE_TEMPLATE $ROLE_NETWORK"
role_privs() {
  case "$1" in
    "$ROLE_GUEST") echo "VM.Allocate,VM.Audit,VM.Config.CPU,VM.Config.Disk,VM.Config.Memory,VM.Config.Network,VM.Config.Options,VM.PowerMgmt" ;;
    "$ROLE_VM") echo "Pool.Audit,VM.Config.CDROM,VM.Config.Cloudinit,VM.Config.HWType" ;;
    "$ROLE_STORAGE") echo "Datastore.AllocateSpace" ;;
    "$ROLE_TEMPLATE") echo "Datastore.Audit" ;;
    "$ROLE_NETWORK") echo "SDN.Use" ;;
  esac
}

say() { printf '==> %s\n' "$*"; }
die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}
run() {
  printf '+'
  printf ' %q' "$@"
  printf '\n'
  [ "$MODE" = plan ] || "$@"
}
# Read JSON on stdin as $d and run a fixed Perl snippet. JSON::PP ships with Proxmox VE.
json() {
  local code=$1
  shift
  perl -MJSON::PP -e 'my $d = decode_json(do { local $/; <STDIN> }); '"$code" -- "$@"
}
get() { pvesh get "$@" --output-format json; }
has() { case " $1 " in *" $2 "*) return 0 ;; *) return 1 ;; esac }

# --- Settings ---------------------------------------------------------------------------------

MODE="${1:-}"
CONF="${2:-}"
case "$MODE" in plan | apply | rotate | remove) ;; *) die "Usage: setup.sh plan|apply|rotate|remove setup.conf" ;; esac
[ -f "$CONF" ] || die "Settings file not found. Copy setup.conf.example to setup.conf and edit it."
[ "$(id -u)" -eq 0 ] || die "Run as root on the Proxmox host."
for tool in pveum pvesh pveversion perl; do
  command -v "$tool" >/dev/null || die "$tool not found. Run this on a Proxmox VE host."
done
pveversion | grep -Eq '^pve-manager/(8|9)\.' || die "Only Proxmox VE 8 and 9 are supported."

KEYS="ORIGIN NODE STORAGE TEMPLATE_STORAGE DEBIAN ALPINE POOL BRIDGE VMIDS PUBLIC_KEY TEST_POOL TEST_BRIDGE TEST_SLOTS TEST_PUBLIC_KEY TEST_TTL_MINUTES VM_SLOTS VM_IMAGE CORES MEMORY_MIB DISK_GIB"
for key in $KEYS; do printf -v "$key" '%s' ""; done
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in "" | "#"*) continue ;; esac
  key="${line%%=*}"
  [ "$key" != "$line" ] && has "$KEYS" "$key" || die "Unknown setting in $CONF: $key"
  printf -v "$key" '%s' "${line#*=}"
done <"$CONF"

need() { [[ "${!1}" =~ $2 ]] || die "$1 is missing or invalid."; }
between() {
  [[ "${!1}" =~ ^[1-9][0-9]{0,5}$ ]] && [ "${!1}" -ge "$2" ] && [ "${!1}" -le "$3" ] ||
    die "$1 must be from $2 to $3."
}
need ORIGIN '^https://[a-zA-Z0-9.-]+(:[0-9]+)?$'
for key in NODE STORAGE TEMPLATE_STORAGE POOL BRIDGE TEST_POOL TEST_BRIDGE; do
  need "$key" '^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$'
done
need DEBIAN '^[a-zA-Z0-9_.-]+:vztmpl/debian-[a-zA-Z0-9_.-]+\.tar\.(zst|gz|xz)$'
need ALPINE '^[a-zA-Z0-9_.-]+:vztmpl/alpine-[a-zA-Z0-9_.-]+\.tar\.(zst|gz|xz)$'
for key in PUBLIC_KEY TEST_PUBLIC_KEY; do
  need "$key" '^ssh-ed25519 AAAA[A-Za-z0-9+/]+=*( .+)?$'
done
need VMIDS '^[0-9]+( [0-9]+)*$'
need TEST_SLOTS '^[0-9]+=[0-9.]+( [0-9]+=[0-9.]+)*$'
if [ -n "$VM_SLOTS$VM_IMAGE" ]; then
  need VM_SLOTS '^[0-9]+=[0-9.]+( [0-9]+=[0-9.]+)*$'
  need VM_IMAGE '^[a-zA-Z0-9_.-]+:import/debian-[a-zA-Z0-9_.-]+\.raw$'
  [ "${VM_IMAGE%%:*}" = "$TEMPLATE_STORAGE" ] || die "VM_IMAGE must be on TEMPLATE_STORAGE."
fi
between TEST_TTL_MINUTES 5 120
between CORES 1 16
between MEMORY_MIB 256 65536
between DISK_GIB 2 512
[ "$POOL" != "$TEST_POOL" ] || die "POOL and TEST_POOL must differ."
[ "$BRIDGE" != "$TEST_BRIDGE" ] || die "BRIDGE and TEST_BRIDGE must differ."
[ "$STORAGE" != "$TEMPLATE_STORAGE" ] || die "STORAGE and TEMPLATE_STORAGE must differ."

TEST_IDS=""
ADDRESSES=""
for slots in "$TEST_SLOTS" "$VM_SLOTS"; do
  count=0
  for slot in $slots; do
    count=$((count + 1))
    [ "$count" -le 16 ] || die "Use at most 16 slots per guest type."
    ip="${slot#*=}"
    perl -MSocket -e 'my $ip = shift; die unless $ip =~ /^(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./ && $ip !~ /\.(0|255)$/ && Socket::inet_pton(Socket::AF_INET(), $ip)' "$ip" 2>/dev/null ||
      die "Expected a private IPv4 host address in slot $slot."
    ! has "$ADDRESSES" "$ip" || die "Duplicate test slot address $ip."
    ADDRESSES="$ADDRESSES $ip"
    TEST_IDS="$TEST_IDS ${slot%%=*}"
  done
done
RESERVED=""
for vmid in $VMIDS $TEST_IDS; do
  [[ "$vmid" =~ ^[1-9][0-9]{2,8}$ ]] || die "VMID $vmid is out of range."
  ! has "$RESERVED" "$vmid" || die "VMID $vmid is listed twice."
  RESERVED="$RESERVED $vmid"
done

# --- Current state, read only -----------------------------------------------------------------

# Assigning before use makes a failed read stop the script instead of looking like "nothing there".
ROLE_JSON="$(get /access/roles)"
ACL_JSON="$(get /access/acl)"
USER_JSON="$(get /access/users)"
POOL_JSON="$(get /pools)"

ROLES_NOW="$(json 'print "$_->{roleid} $_->{privs}\n" for @$d' <<<"$ROLE_JSON")"
USERS_NOW="$(json 'print "$_->{userid}\n" for @$d' <<<"$USER_JSON")"
POOLS_NOW="$(json 'print "$_->{poolid}\n" for @$d' <<<"$POOL_JSON")"
# "path role propagate" lines for one user or token.
acls_of() { json 'print "$_->{path} $_->{roleid} $_->{propagate}\n" for grep { $_->{type} eq $ARGV[0] && $_->{ugid} eq $ARGV[1] } @$d' "$1" "$2" <<<"$ACL_JSON"; }
listed() { grep -Fxq -- "$2" <<<"$1"; }

ACCOUNT_EXISTS=""
TOKEN_EXISTS=""
if listed "$USERS_NOW" "$ACCOUNT"; then
  ACCOUNT_EXISTS=1
  ACCOUNT_JSON="$(get "/access/users/$ACCOUNT")"
  [ -z "$(json 'print @{$d->{groups} // []}' <<<"$ACCOUNT_JSON")" ] ||
    die "$ACCOUNT is in a group, which can add rights. Remove it from all groups."
  for token in $(json 'print "$_=", ($d->{tokens}{$_}{privsep} // 1) ? 1 : 0, "\n" for sort keys %{$d->{tokens} // {}}' <<<"$ACCOUNT_JSON"); do
    [ "$token" = "$TOKEN_ID=1" ] ||
      die "$ACCOUNT has an unexpected or unrestricted token: ${token%=*}. Delete it with: pveum user token delete $ACCOUNT ${token%=*}"
    TOKEN_EXISTS=1
  done
fi

# The roles are ours: changing one that somebody else was given would change their rights too.
OTHERS="$(json 'my %r = map { $_ => 1 } split / /, shift @ARGV; my %own = map { $_ => 1 } @ARGV;
  print "$_->{type} $_->{ugid} on $_->{path}\n" for grep { $r{$_->{roleid}} && !$own{$_->{ugid}} } @$d' \
  "$ROLES" "$ACCOUNT" "$TOKEN" <<<"$ACL_JSON")"
[ -z "$OTHERS" ] || die "The p0code roles are also granted to someone else: $OTHERS"

if [ "$MODE" = remove ]; then
  if [ -n "$TOKEN_EXISTS" ]; then run pveum user token delete "$ACCOUNT" "$TOKEN_ID"; fi
  if [ -n "$ACCOUNT_EXISTS" ]; then run pveum user delete "$ACCOUNT"; fi
  for role in $ROLES; do
    if grep -q "^$role " <<<"$ROLES_NOW"; then run pveum role delete "$role"; fi
  done
  rm -f "$OUT_DIR/config.json"
  say "Removed the account. Guests, pools and storage were not touched."
  exit 0
fi

# --- Isolation checks, read only --------------------------------------------------------------

NODE_LIST="$(get /nodes | json 'print "$_->{node}\n" for @$d')"
listed "$NODE_LIST" "$NODE" || die "Node $NODE not found."

# A pool grant covers every guest in the pool, so each pool may only hold its reserved IDs.
check_pool() { # pool reserved-ids
  local members member
  listed "$POOLS_NOW" "$1" || return 0
  members="$(get "/pools/$1" | json 'print $_->{vmid} // $_->{id}, "\n" for @{$d->{members}}')"
  for member in $members; do
    has "$2" "$member" || die "Pool $1 contains $member, which is not reserved for it. Use a dedicated pool."
    IN_POOL="$IN_POOL $member"
  done
}
IN_POOL=""
check_pool "$POOL" "$VMIDS"
check_pool "$TEST_POOL" "$TEST_IDS"
for vmid in $RESERVED; do
  has "$IN_POOL" "$vmid" || get /cluster/nextid --vmid "$vmid" >/dev/null ||
    die "VMID $vmid is taken by an unrelated guest or blocked by the datacenter's next-id setting."
done

check_storage() { # storage allowed-content required-content
  local info content kind nodes
  info="$(get "/storage/$1")" || die "Storage $1 not found."
  content="$(json 'print join " ", split /,/, $d->{content} // ""' <<<"$info")"
  for kind in $content; do
    has "$2" "$kind" || die "Storage $1 also holds '$kind'. Use a dedicated storage with only: $2."
  done
  for kind in $3; do has "$content" "$kind" || die "Storage $1 must allow '$kind'."; done
  # Rights are not tied to a node, so in a cluster the storage has to be.
  nodes="$(json 'print $d->{nodes} // ""' <<<"$info")"
  [ "$NODE_LIST" = "$NODE" ] || [ "$nodes" = "$NODE" ] ||
    die "This is a cluster. Limit storage $1 to one node with: pvesm set $1 --nodes $NODE"
}
check_storage "$STORAGE" "images rootdir" "rootdir${VM_SLOTS:+ images}"
check_storage "$TEMPLATE_STORAGE" "vztmpl iso import" "vztmpl${VM_SLOTS:+ import}"
OWNERS="$(get "/nodes/$NODE/storage/$STORAGE/content" | json 'print $_->{vmid} // $_->{volid}, "\n" for @$d')"
for owner in $OWNERS; do
  has "$RESERVED" "$owner" || die "Storage $STORAGE holds a disk of unrelated guest $owner. Use a dedicated storage."
done
TEMPLATE_CONTENT="$(get "/nodes/$NODE/storage/$TEMPLATE_STORAGE/content")"
TEMPLATES="$(json 'print "$_->{volid}\n" for @$d' <<<"$TEMPLATE_CONTENT")"
if [ -n "$VM_IMAGE" ]; then
  json 'exit !grep { $_->{volid} eq $ARGV[0] && $_->{size} > 0 && $_->{size} <= $ARGV[1] * 1024**3 } @$d' "$VM_IMAGE" "$DISK_GIB" <<<"$TEMPLATE_CONTENT" ||
    die "VM_IMAGE is missing, empty or larger than DISK_GIB."
fi
for volume in "$DEBIAN" "$ALPINE"; do
  listed "$TEMPLATES" "$volume" || die "Template $volume is not on storage $TEMPLATE_STORAGE. Download it with pveam."
done

BRIDGES_JSON="$(get "/nodes/$NODE/network" --type any_bridge)"
VNETS_JSON="$(get /cluster/sdn/vnets)"
bridge_path() { # bridge
  local vnet
  vnet="$(json 'print "$_->{zone} ", $_->{vlanaware} ? 1 : 0 for grep { $_->{vnet} eq $ARGV[0] } @$d' "$1" <<<"$VNETS_JSON")"
  if [ -z "$vnet" ]; then
    vnet="$(json 'print "localnetwork ", $_->{bridge_vlan_aware} || $_->{type} eq "OVSBridge" ? 1 : 0 for grep { $_->{iface} eq $ARGV[0] } @$d' "$1" <<<"$BRIDGES_JSON")"
  fi
  [ -n "$vnet" ] || die "Bridge $1 not found on $NODE."
  # Without a tag on its interface, a guest on a VLAN-aware or OVS bridge can still send tagged frames.
  [ "${vnet#* }" = 0 ] || die "Bridge $1 passes VLAN tags, so guests could reach other VLANs. Use a plain Linux bridge."
  echo "/sdn/zones/${vnet% *}/$1"
}
BRIDGE_PATH="$(bridge_path "$BRIDGE")"
TEST_BRIDGE_PATH="$(bridge_path "$TEST_BRIDGE")"

GRANTS="/pool/$POOL $ROLE_GUEST
/pool/$TEST_POOL $ROLE_GUEST
/storage/$STORAGE $ROLE_STORAGE
/storage/$TEMPLATE_STORAGE $ROLE_TEMPLATE
$BRIDGE_PATH $ROLE_NETWORK
$TEST_BRIDGE_PATH $ROLE_NETWORK"
[ -z "$VM_SLOTS" ] || GRANTS="$GRANTS
/pool/$TEST_POOL $ROLE_VM"

# Extra grants are reported, never kept quietly. They may come from older settings.
check_grants() { # user|token id
  local path role propagate acls
  acls="$(acls_of "$1" "$2")"
  while read -r path role propagate; do
    [ -n "$path" ] || continue
    listed "$GRANTS" "$path $role" && [ "$propagate" = 0 ] ||
      die "$2 has a grant these settings do not allow. Remove it with: pveum acl delete $path --${1}s '$2' --roles $role"
  done <<<"$acls"
}
check_grants user "$ACCOUNT"
check_grants token "$TOKEN"
say "Checks passed: pools, IDs, storage and bridges are isolated."

# --- Changes ----------------------------------------------------------------------------------

for role in $ROLES; do
  [ "$role" != "$ROLE_VM" ] || [ -n "$VM_SLOTS" ] || continue
  want="$(role_privs "$role")"
  now="$(sed -n "s/^$role //p" <<<"$ROLES_NOW" | tr ',' '\n' | LC_ALL=C sort | paste -sd, -)"
  if ! grep -q "^$role " <<<"$ROLES_NOW"; then
    run pveum role add "$role" --privs "$want"
  elif [ "$now" != "$want" ]; then
    run pveum role modify "$role" --privs "$want"
  fi
done
for pool in "$POOL" "$TEST_POOL"; do
  listed "$POOLS_NOW" "$pool" || run pveum pool add "$pool" --comment "p0code automation only"
done
# No password is set, so the account cannot sign in to the web interface.
[ -n "$ACCOUNT_EXISTS" ] || run pveum user add "$ACCOUNT" --comment "p0code automation"

grant() { # user|token id
  local path role acls
  acls="$(acls_of "$1" "$2")"
  # Deleting a token deletes its grants.
  [ "$1" = user ] || [ -n "$TOKEN_EXISTS" ] || acls=""
  while read -r path role; do
    # No propagation: rights stop at exactly this pool, storage or bridge.
    listed "$acls" "$path $role 0" ||
      run pveum acl modify "$path" "--${1}s" "$2" --roles "$role" --propagate 0
  done <<<"$GRANTS"
}
grant user "$ACCOUNT"

if [ "$MODE" = rotate ] && [ -n "$TOKEN_EXISTS" ]; then
  run pveum user token delete "$ACCOUNT" "$TOKEN_ID"
  TOKEN_EXISTS=""
fi

# Turns the token response on stdin into config.json without the secret leaving the pipe.
write_config() {
  ORIGIN="$ORIGIN" NODE="$NODE" POOL="$POOL" STORAGE="$STORAGE" BRIDGE="$BRIDGE" VMIDS="$VMIDS" \
    DEBIAN="$DEBIAN" ALPINE="$ALPINE" PUBLIC_KEY="$PUBLIC_KEY" CORES="$CORES" \
    MEMORY_MIB="$MEMORY_MIB" DISK_GIB="$DISK_GIB" TEST_POOL="$TEST_POOL" \
    TEST_BRIDGE="$TEST_BRIDGE" TEST_PUBLIC_KEY="$TEST_PUBLIC_KEY" \
    TEST_TTL_MINUTES="$TEST_TTL_MINUTES" TEST_SLOTS="$TEST_SLOTS" VM_SLOTS="$VM_SLOTS" VM_IMAGE="$VM_IMAGE" \
    json 'die "no token\n" unless ($d->{value} // "") =~ /^[\w-]+$/;
      sub slots { [map { my ($id, $ip) = split /=/; { vmid => $id + 0, ipv4 => $ip } } split / /, shift] }
      print JSON::PP->new->pretty->canonical->encode({
        origin => $ENV{ORIGIN}, token => "$ARGV[0]=$d->{value}", node => $ENV{NODE},
        pool => $ENV{POOL}, storage => $ENV{STORAGE}, bridge => $ENV{BRIDGE},
        ids => [map { $_ + 0 } split / /, $ENV{VMIDS}],
        debian => $ENV{DEBIAN}, alpine => $ENV{ALPINE}, publicKey => $ENV{PUBLIC_KEY},
        cores => $ENV{CORES} + 0, memoryMiB => $ENV{MEMORY_MIB} + 0, diskGiB => $ENV{DISK_GIB} + 0,
        testBoxes => {
          pool => $ENV{TEST_POOL}, bridge => $ENV{TEST_BRIDGE}, publicKey => $ENV{TEST_PUBLIC_KEY},
          ttlMinutes => $ENV{TEST_TTL_MINUTES} + 0,
          slots => slots($ENV{TEST_SLOTS}),
          ($ENV{VM_SLOTS} ? (vms => { image => $ENV{VM_IMAGE}, slots => slots($ENV{VM_SLOTS}) }) : ()),
        },
      });' "$TOKEN" >"$OUT_DIR/config.json.new" && mv "$OUT_DIR/config.json.new" "$OUT_DIR/config.json"
}

CREATED=""
if [ -z "$TOKEN_EXISTS" ]; then
  if [ "$MODE" = plan ]; then
    run pveum user token add "$ACCOUNT" "$TOKEN_ID" --privsep 1 --output-format json
  else
    mkdir -p "$OUT_DIR"
    chmod 700 "$OUT_DIR"
    say "Creating token $TOKEN and writing it to $OUT_DIR/config.json"
    if ! pveum user token add "$ACCOUNT" "$TOKEN_ID" --privsep 1 --output-format json | write_config; then
      rm -f "$OUT_DIR/config.json.new"
      pveum user token delete "$ACCOUNT" "$TOKEN_ID" || true
      die "Could not create the token or write config.json. The token was deleted; run apply again."
    fi
    CREATED=1
  fi
fi
grant token "$TOKEN"

if [ "$MODE" = plan ]; then
  say "Nothing was changed. Run apply to make these changes."
  exit 0
fi
say "Rights the token now has:"
pveum user token permissions "$ACCOUNT" "$TOKEN_ID"
if [ -n "$CREATED" ]; then
  say "Move $OUT_DIR/config.json to the p0code server, then delete it here. See README.md."
else
  say "The token was kept, so config.json was not rewritten. Edit it on the p0code server, or use rotate."
fi
