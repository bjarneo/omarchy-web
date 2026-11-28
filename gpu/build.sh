#!/usr/bin/env bash
# Builds real Omarchy 4.5 for a browser tab:
#   1. gpu/arch.ext4   - Arch Linux ARM base rootfs (ro, label kwroot) with
#                        unkernel's /usr/lib/kw-distro + kwtty.service baked in.
#   2. gpu/omarchy.img - 8 GiB sparse persistent ext4 overlay disk (label kwdata)
#                        populated by booting Arch under Node and running setup.sh.
set -euo pipefail
DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ALARM=http://os.archlinuxarm.org/os/ArchLinuxARM-aarch64-latest.tar.gz
mkdir -p "$DIR/cache" "$DIR/web/distros"

# 1. Build arch.ext4 with unkernel distro metadata + kwtty.service + hvc0 autologin.
if [[ ! -f $DIR/arch.ext4 || ${REBUILD_BASE:-0} == 1 ]]; then
  [[ -f $DIR/cache/alarm.tar.gz ]] || curl -fL "$ALARM" -o "$DIR/cache/alarm.tar.gz"
  curl -fsSL "$ALARM.md5" | awk '{print $1"  '"$DIR"'/cache/alarm.tar.gz"}' | md5sum -c -
  rm -rf "$DIR/cache/root" && mkdir "$DIR/cache/root"
  fakeroot -- bash -euo pipefail -c "
    bsdtar -xpf '$DIR/cache/alarm.tar.gz' -C '$DIR/cache/root'

    # Unkernel overlay identification (required by bundled /init to persist to kwdata)
    printf 'omarchy\n' > '$DIR/cache/root/usr/lib/kw-distro'
    printf 'alarm-2026\n' > '$DIR/cache/root/usr/lib/kw-image'

    # Enable kwtty.service so unkernel --mount / vm.exec / vm.spawn work on first boot
    install -m 0644 '$DIR/guest/kwtty.service' '$DIR/cache/root/etc/systemd/system/kwtty.service'
    mkdir -p '$DIR/cache/root/etc/systemd/system/multi-user.target.wants'
    ln -sf /etc/systemd/system/kwtty.service '$DIR/cache/root/etc/systemd/system/multi-user.target.wants/kwtty.service'

    # Autologin root on serial console hvc0 for diagnostics
    mkdir -p '$DIR/cache/root/etc/systemd/system/serial-getty@hvc0.service.d'
    install -m 0644 '$DIR/guest/hvc0-autologin.conf' '$DIR/cache/root/etc/systemd/system/serial-getty@hvc0.service.d/autologin.conf'

    mkfs.ext4 -q -F -L kwroot -d '$DIR/cache/root' '$DIR/arch.ext4' 3G
  "
  rm -rf "$DIR/cache/root"
fi
ln -sf "../../arch.ext4" "$DIR/web/distros/arch.ext4"

# 2. Create a fresh 8 GiB sparse ext4 data disk (label kwdata) unless reusing one.
if [[ ! -f $DIR/omarchy.img || ${REBUILD_DATA:-0} == 1 ]]; then
  rm -f "$DIR/omarchy.img" "$DIR/.omarchy-ready"
  truncate -s 8G "$DIR/omarchy.img"
  mkfs.ext4 -q -F -L kwdata -m 1 "$DIR/omarchy.img"
fi

# 3. Stage package lists and guest install glue.
rm -rf "$DIR/stage" && mkdir -p "$DIR/stage"
cp /usr/share/omarchy/install/omarchy-base.packages /usr/share/omarchy/install/omarchy-aarch64.packages "$DIR/stage/"
cp "$DIR"/guest/{setup.sh,tune-browser.sh,skip.packages,seatd.service,omarchy-desktop,omarchy-desktop.service} "$DIR/stage/"

# 4. Boot Arch under Node and install Omarchy 4.5 onto omarchy.img.
node "$DIR/install.mjs"

if grep -q "setup done" "$DIR/build.log"; then
  date -Iseconds > "$DIR/.omarchy-ready"
  echo "Ready: node $DIR/serve.mjs, then open http://127.0.0.1:8640/"
fi
