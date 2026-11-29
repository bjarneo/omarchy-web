#!/bin/bash
# Shared browser-VM performance & compatibility tuning for Omarchy 4.5 under
# unkernel (Wasm Linux 7 + kwemu aarch64 + WebGL2 virgl).
# Runs during gpu/build.sh (via setup.sh) and gpu/pack-pages.mjs (snapshot export).
set -euo pipefail

OMARCHY_USER="${OMARCHY_USER:-omarchy}"
OMARCHY_HOME="/home/$OMARCHY_USER"

# 1. Hyprland browser tuning: keep /usr/local/bin first in PATH (default/hypr/envs.lua
#    prepends /usr/share/omarchy/bin), use software cursors, disable unused Xwayland
#    (saves ~60 MiB RAM + 10% boot CPU + xkbcomp), and keep VFR enabled.
mkdir -p "$OMARCHY_HOME/.config/hypr"
cat > "$OMARCHY_HOME/.config/hypr/browser.lua" <<'EOF'
-- Keep lightweight browser shims in /usr/local/bin ahead of /usr/share/omarchy/bin
hl.env("PATH", "/usr/local/bin:/usr/share/omarchy/bin:/usr/bin")

hl.config({
  cursor = {
    no_hardware_cursors = 1,
  },
  xwayland = {
    enabled = false,
  },
  opengl = {
    nvidia_anti_flicker = false,
  },
  misc = {
    disable_hyprland_logo = true,
    disable_splash_rendering = true,
    enable_anr_dialog = false,
    animate_manual_resizes = false,
    animate_mouse_windowdragging = false,
    anr_missed_pings = 10,
  },
  render = {
    direct_scanout = 0,
    cm_enabled = false,
    ctm_animation = 0,
    send_content_type = false,
  },
  debug = {
    disable_logs = true,
    disable_time = true,
  },
})
EOF
chown "$OMARCHY_USER:$OMARCHY_USER" "$OMARCHY_HOME/.config/hypr/browser.lua"
if [ -f "$OMARCHY_HOME/.config/hypr/hyprland.lua" ] && ! grep -q "hypr.browser" "$OMARCHY_HOME/.config/hypr/hyprland.lua"; then
  echo 'require("hypr.browser")' >> "$OMARCHY_HOME/.config/hypr/hyprland.lua"
  chown "$OMARCHY_USER:$OMARCHY_USER" "$OMARCHY_HOME/.config/hypr/hyprland.lua"
fi

# 2. Short-circuit hardware/bare-metal Hyprland Lua modules that burn emulated CPU
#    or hide the pointer for 15s when BackgroundIntro is disabled.
printf -- '-- Skipped in browser virtio-gpu environment\n' > /usr/share/omarchy/default/hypr/nvidia.lua
printf -- '-- Skipped in browser environment\n' > /usr/share/omarchy/default/hypr/dictation-backend.lua
printf -- '-- Skipped in browser environment (pointer visible immediately)\n' > /usr/share/omarchy/default/hypr/startup-cursor.lua

# Streamline Hyprland autostart: launch D-Bus env sync + Omarchy shell, and start
# foot --server lazily after desktop reveal settles so Super+Return uses footclient (~3x faster)
# without competing with boot CPU.
cat > /usr/share/omarchy/default/hypr/autostart.lua <<'EOF'
hl.on("hyprland.start", function()
  hl.exec_cmd("dbus-update-activation-environment --systemd WAYLAND_DISPLAY XDG_CURRENT_DESKTOP")
  hl.exec_cmd("omarchy-launch-shell")
  hl.exec_cmd("bash -c 'sleep 14; sock=\"${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/foot-${WAYLAND_DISPLAY:-wayland-1}.sock\"; [ -S \"$sock\" ] || exec /usr/bin/foot --server'")
end)
EOF

# Enable multi-threaded glyph rendering in foot (Omarchy's default sets workers=0,
# which pegs a single emulated aarch64 vCPU during terminal scrolling/redraws).
for foot_cfg in "$OMARCHY_HOME/.config/foot/foot.ini" /usr/share/omarchy/config/foot/foot.ini; do
  if [ -f "$foot_cfg" ]; then
    sed -i 's/^workers=0$/workers=4/' "$foot_cfg" || true
  fi
done

# 3. Lightweight shims in /usr/local/bin (ahead of /usr/share/omarchy/bin and /usr/bin)
#    so app launches avoid Python uwsm-app-daemon + xdg-terminal-exec desktop scans,
#    and hardware/cloud pollers never burn emulated CPU.
cat > /usr/local/bin/magick <<'EOF'
#!/bin/sh
echo "1280 720"
EOF
chmod 0755 /usr/local/bin/magick

for noop in omarchy-agent-usage-update omarchy-powerprofiles-init omarchy-hyprland-monitor-watch; do
  printf '#!/bin/sh\nexit 0\n' > "/usr/local/bin/$noop"
  chmod 0755 "/usr/local/bin/$noop"
done
printf '#!/bin/sh\nexit 1\n' > /usr/local/bin/omarchy-update-available
chmod 0755 /usr/local/bin/omarchy-update-available

# Direct uwsm-app shim: skips the Python uwsm aux app-daemon (saves ~29% CPU & ~4s per launch)
cat > /usr/local/bin/uwsm-app <<'EOF'
#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    --) shift; break ;;
    -t|-s|-a|-d|-u|-S|--unit-type|--slice|--app-name|--description|--unit-name) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
[ $# -gt 0 ] && exec "$@"
EOF
chmod 0755 /usr/local/bin/uwsm-app

# Direct xdg-terminal-exec shim for foot (avoids scanning every .desktop file on launch,
# and uses pre-warmed footclient when foot --server is running)
cat > /usr/local/bin/xdg-terminal-exec <<'EOF'
#!/bin/bash
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --dir=*) args+=(--working-directory="${1#--dir=}"); shift ;;
    --dir) args+=(--working-directory="$2"); shift 2 ;;
    --app-id=*) args+=(--app-id="${1#--app-id=}"); shift ;;
    --app-id) args+=(--app-id="$2"); shift 2 ;;
    -e) shift; break ;;
    --) shift; break ;;
    *) break ;;
  esac
done
sock="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/foot-${WAYLAND_DISPLAY:-wayland-1}.sock"
if [ -S "$sock" ] && [ -x /usr/bin/footclient ]; then
  exec /usr/bin/footclient -N -E "${args[@]}" "$@"
fi
exec /usr/bin/foot "${args[@]}" "$@"
EOF
chmod 0755 /usr/local/bin/xdg-terminal-exec

# Instant terminal launcher (Super+Return): avoids uwsm-app, hyprctl, and .desktop scans,
# and uses pre-warmed footclient when foot --server is running (~3x faster launch)
cat > /usr/local/bin/omarchy-launch-terminal <<'EOF'
#!/bin/bash
dir="$HOME"
if [[ ${1:-} == --pid=* ]]; then
  pid="${1#--pid=}"
  shift
  shell_pid=""
  for f in /proc/"$pid"/task/*/children; do
    [[ -r $f ]] || continue
    read -ra kids <"$f" || true
    for c in "${kids[@]}"; do
      (( c > ${shell_pid:-0} )) && shell_pid=$c
    done
  done
  if [[ -n $shell_pid ]]; then
    cand=$(readlink -f "/proc/$shell_pid/cwd" 2>/dev/null || true)
    [[ -d $cand ]] && dir="$cand"
  fi
fi
sock="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/foot-${WAYLAND_DISPLAY:-wayland-1}.sock"
if [ -S "$sock" ] && [ -x /usr/bin/footclient ]; then
  exec /usr/bin/footclient -N -E --working-directory="$dir" "$@"
fi
exec setsid /usr/bin/foot --working-directory="$dir" "$@"
EOF
chmod 0755 /usr/local/bin/omarchy-launch-terminal

cat > /usr/local/bin/omarchy-launch-tui <<'EOF'
#!/bin/bash
if [[ ${1:-} == --app-id=* ]]; then
  APP_ID="${1#--app-id=}"
  shift
else
  APP_ID="org.omarchy.$(basename "${1:-tui}")"
fi
sock="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/foot-${WAYLAND_DISPLAY:-wayland-1}.sock"
if [ -S "$sock" ] && [ -x /usr/bin/footclient ]; then
  exec /usr/bin/footclient -N -E --app-id="$APP_ID" "$@"
fi
exec setsid /usr/bin/foot --app-id="$APP_ID" -e "$@"
EOF
chmod 0755 /usr/local/bin/omarchy-launch-tui

# Run Quickshell's Qt6 Quick on its Wayland SHM software renderer straight into
# Hyprland's WebGL2 virgl compositor. Clear QT_QPA_PLATFORMTHEME so Quickshell
# doesn't drag in GTK3, GIO, GVFS, and dconf-service at boot!
cat > /usr/local/bin/quickshell <<'EOF'
#!/bin/sh
exec env -u QT_QPA_PLATFORMTHEME QT_QUICK_BACKEND=software QT_IMAGEIO_MAXALLOC=512 /usr/bin/quickshell "$@"
EOF
chmod 0755 /usr/local/bin/quickshell

# 4. Quickshell browser configuration & QML boot-storm fixes:
#    - Keep the iconic Omarchy bar (menu, workspaces, clock, audio) + wallpaper +
#      Super+Space menu + notifications + OSD + on-demand theme/background picker.
#    - Disable hardware/cloud-only plugins that have no devices in an offline browser tab.
SHELL_JSON='{
  "version": 1,
  "idle": {
    "screensaver": 0,
    "lock": 0
  },
  "bar": {
    "position": "top",
    "background": "opaque",
    "layout": {
      "left": [
        { "id": "omarchy.menu" },
        { "id": "omarchy.workspaces" }
      ],
      "centerBegin": [],
      "center": [
        {
          "id": "omarchy.clock",
          "format": "dddd HH:mm",
          "formatAlt": "d MMMM '\''W'\''ww yyyy",
          "verticalFormat": "HH\n\u2014\nmm"
        }
      ],
      "centerEnd": [],
      "right": [
        { "id": "omarchy.audio" }
      ]
    }
  },
  "disabledPlugins": [
    "omarchy.agents",
    "omarchy.battery",
    "omarchy.bluetooth",
    "omarchy.dev-gallery",
    "omarchy.disk-speedtest",
    "omarchy.dock",
    "omarchy.dropbox",
    "omarchy.elsewhen",
    "omarchy.idle",
    "omarchy.keyboard-layout",
    "omarchy.lock",
    "omarchy.media",
    "omarchy.monitor",
    "omarchy.network",
    "omarchy.nightlight",
    "omarchy.notifications",
    "omarchy.polkit",
    "omarchy.power",
    "omarchy.remote-session",
    "omarchy.speedtest",
    "omarchy.system-update",
    "omarchy.tailscale",
    "omarchy.tray",
    "omarchy.weather",
    "omarchy.wifiqr"
  ],
  "plugins": []
}'
mkdir -p /usr/share/omarchy/config/omarchy "$OMARCHY_HOME/.config/omarchy/plugins"
printf '%s\n' "$SHELL_JSON" > /usr/share/omarchy/config/omarchy/shell.json
printf '%s\n' "$SHELL_JSON" > "$OMARCHY_HOME/.config/omarchy/shell.json"
chown -R "$OMARCHY_USER:$OMARCHY_USER" "$OMARCHY_HOME/.config/omarchy"

# Load menus & secondary overlays lazily on first summon instead of compiling them at boot.
for p in menu osd image-picker emojis clipboard reminders; do
  mf="/usr/share/omarchy/shell/plugins/$p/manifest.json"
  [ -f "$mf" ] && sed -i 's/"keepLoaded": true/"keepLoaded": false/g' "$mf" || true
done

# Keep Bar/Dock surfaces tight and disable the black startup cover.
sed -i 's/implicitHeight: root.vertical ? 0 : (screen ? screen.height : thickness)/implicitHeight: root.vertical ? 0 : thickness/' /usr/share/omarchy/shell/plugins/bar/Bar.qml || true
sed -i 's/implicitWidth: root.vertical ? (screen ? screen.width : thickness) : 0/implicitWidth: root.vertical ? thickness : 0/' /usr/share/omarchy/shell/plugins/bar/Bar.qml || true
sed -i 's/visible: root.startupPending/visible: false/' /usr/share/omarchy/shell/services/BackgroundIntro.qml || true
sed -i 's/visible: !remapGuard.remapping$/visible: !remapGuard.remapping \&\& window.contentShown/' /usr/share/omarchy/shell/plugins/dock/DockWindow.qml || true

# Stop InputMethodState (python3 indicator.py every 5s) and InputDevices (inotifywait /dev/input)
# from spawning useless background watchers in a browser VM.
sed -i 's/running: true/running: false/g' /usr/share/omarchy/shell/Commons/InputMethodState.qml || true
sed -i 's/running: true/running: false/g' /usr/share/omarchy/shell/Commons/InputDevices.qml || true

# Defer AppLibrary icon/desktop-entry scans until the Apps menu actually opens
# (eliminates scanning thousands of icon files & .desktop entries at boot).
python3 - <<'PY'
from pathlib import Path

# 1) AppLibrary.qml: defer startup scans to refreshIcons()
app_lib = Path("/usr/share/omarchy/shell/services/AppLibrary.qml")
if app_lib.exists():
    s = app_lib.read_text()
    s = s.replace(
        "  function refreshIcons() {\n    if (!iconIndexScan.running) iconIndexScan.running = true\n  }",
        "  function refreshIcons() {\n    if (!hiddenEntryScan.running && Object.keys(desktopHiddenEntryIds).length === 0) hiddenEntryScan.running = true\n    if (!iconIndexScan.running) iconIndexScan.running = true\n  }",
    )
    s = s.replace(
        "  Component.onCompleted: {\n    hiddenEntryScan.running = true\n    iconIndexScan.running = true\n  }",
        "  Component.onCompleted: {}",
    )
    s = s.replace(
        "    function onValuesChanged() {\n      hiddenEntryScan.running = true\n      iconIndexDebounce.restart()\n      root.appsChanged()\n    }",
        "    function onValuesChanged() {\n      root.appsChanged()\n    }",
    )
    app_lib.write_text(s)

# 2) Background.qml: lightweight zero-effect wallpaper renderer (drops QtQuick.Effects
#    and QtQuick.Shapes since no-animations is active, and seeds directly from
#    OMARCHY_STARTUP_BACKGROUND on frame 0 without spawning readlink/magick).
bg = Path("/usr/share/omarchy/shell/plugins/background/Background.qml")
if bg.exists():
    bg.write_text("""import Quickshell
import Quickshell.Io
import Quickshell.Wayland
import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui

Item {
  id: root

  property var shell: null
  property bool suspended: false
  readonly property string home: Quickshell.env("HOME")
  readonly property string stateHome: home + "/.local/state"
  readonly property string currentBackgroundLink: stateHome + "/omarchy/current/background"
  readonly property string currentThemeBackgrounds: stateHome + "/omarchy/current/theme/backgrounds"

  property string currentBackground: ""
  property string displayedBackground: ""
  property string incomingBackground: ""
  property string oldBackground: ""
  property string preparedBackground: ""
  property string lastTransitionPath: ""
  property var nativeSizes: ({})
  property int backgroundVersion: 0
  property int reloadVersion: 0
  property real revealProgress: 1
  readonly property bool ready: {
    if (isVideo(displayedBackground)) return true
    if (backgrounds.instances.length === 0) return false
    for (var panel of backgrounds.instances) {
      if (!panel.backgroundReady) return false
    }
    return true
  }

  function isVideo(path) { return Util.isVideoPath(path) }
  function imageUrl(path) { return Util.fileUrl(path) }
  function refreshBackground() { if (!readlinkProc.running) readlinkProc.running = true }

  function setBackground(path, instant) {
    if (instant) reloadVersion += 1
    transitionBackground("", path, path, true, instant)
  }

  function transitionBackground(fromPath, path, finalPath, instant, force) {
    path = String(path || "").trim()
    finalPath = String(finalPath || path).trim()
    if (!path || (!force && finalPath === currentBackground)) return
    lastTransitionPath = path
    var known = Object.assign({}, nativeSizes)
    if (known[finalPath] === undefined) known[finalPath] = { width: 1280, height: 720 }
    nativeSizes = known
    currentBackground = finalPath
    backgroundVersion += 1
    oldBackground = ""
    incomingBackground = ""
    preparedBackground = ""
    displayedBackground = finalPath
    revealProgress = 1
  }

  function setPendingTheme(colorsB64, shellB64) {
    Commons.Color.loadColors(Util.decodeBase64(colorsB64))
    Commons.Color.loadShell(Util.decodeBase64(shellB64))
    Style.scheduleRefresh()
  }

  function applyPendingTheme() {}

  function transitionBackgroundWithTheme(fromPath, path, finalPath, colorsB64, shellB64) {
    transitionBackground(fromPath, path, finalPath, true, true)
    setPendingTheme(colorsB64, shellB64)
  }

  function prepareBackground(path) {
    preparedBackground = String(path || "").trim()
  }

  function openSelector() { if (!bgSwitchProc.running) bgSwitchProc.running = true }
  function openThemeSwitcher() {
    var payload = JSON.stringify({ source: "themes" })
    if (!root.shell || !root.shell.summon("omarchy.image-picker", payload))
      Util.execArgv(["omarchy-shell", "shell", "summon", "omarchy.image-picker", payload])
  }

  Process {
    id: bgSwitchProc
    command: ["bash", "-c", "background=$(omarchy-theme-bg-switcher); [[ -n $background ]] && omarchy-theme-bg-set \\"$background\\""]
    onExited: root.refreshBackground()
  }

  Process {
    id: readlinkProc
    command: ["readlink", "-f", root.currentBackgroundLink]
    stdout: StdioCollector { onStreamFinished: root.setBackground(String(text || "").trim(), false) }
  }

  ShellIpc {
    target: "background"
    function refresh(): void { root.refreshBackground() }
    function set(path: string): void { root.setBackground(path, false) }
    function setInstant(path: string): void { root.setBackground(path, true) }
    function setSuspended(value: string): void { root.suspended = value === "true" }
    function transition(fromPath: string, path: string): void { root.transitionBackground(fromPath, path, path, true, false) }
    function themeTransition(fromPath: string, path: string, finalPath: string, colorsB64: string, shellB64: string): void {
      root.transitionBackgroundWithTheme(fromPath, path, finalPath, colorsB64, shellB64)
    }
    function prepare(path: string): void { root.prepareBackground(path) }
  }

  Component.onCompleted: {
    var sb = Quickshell.env("OMARCHY_STARTUP_BACKGROUND")
    if (sb && !isVideo(sb)) {
      var known = {}
      known[sb] = { width: 1280, height: 720 }
      nativeSizes = known
      currentBackground = sb
      displayedBackground = sb
      lastTransitionPath = sb
      revealProgress = 1
    } else {
      refreshBackground()
    }
  }

  Variants {
    id: backgrounds
    model: Quickshell.screens

    PanelWindow {
      id: panel
      required property var modelData
      screen: modelData
      visible: !root.suspended
      anchors { top: true; bottom: true; left: true; right: true }
      color: "transparent"
      updatesEnabled: true
      readonly property bool backgroundReady: base.ready
      readonly property bool sized: width > 0 && height > 0
      readonly property int decodeWidth: sized ? Math.ceil(width * screen.devicePixelRatio) : 0
      readonly property int decodeHeight: sized ? Math.ceil(height * screen.devicePixelRatio) : 0

      WlrLayershell.namespace: "omarchy-background"
      WlrLayershell.layer: WlrLayer.Background
      WlrLayershell.keyboardFocus: WlrKeyboardFocus.None
      exclusionMode: ExclusionMode.Ignore

      Image {
        id: base
        anchors.fill: parent
        source: root.displayedBackground ? root.imageUrl(root.displayedBackground) + (root.reloadVersion ? "?v=" + root.reloadVersion : "") : ""
        // Decode the packaged still directly, without the asynchronous image loader.
        asynchronous: false
        cache: true
        fillMode: Image.PreserveAspectCrop
        sourceSize: panel.sized ? Qt.size(panel.decodeWidth, panel.decodeHeight) : Qt.size(0, 0)
        readonly property bool ready: status === Image.Ready
      }

      MouseArea {
        anchors.fill: parent
        acceptedButtons: Qt.LeftButton | Qt.RightButton
        onDoubleClicked: function(mouse) {
          if (mouse.button === Qt.RightButton) root.openThemeSwitcher()
          else root.openSelector()
          mouse.accepted = true
        }
      }
    }
  }
}
""")

# 3) PluginRegistry.qml: skip inotifywait/watcherReaper + use prebuilt first-party manifest cache
pr = Path("/usr/share/omarchy/shell/services/PluginRegistry.qml")
if pr.exists():
    s = pr.read_text()
    s = s.replace("Component.onCompleted: ensureUserDir()", "Component.onCompleted: {}")
    old_scan = 'scan_firstparty "$0";'
    new_scan = 'if [[ -f "$0/../firstparty-manifests.cache" ]]; then cat "$0/../firstparty-manifests.cache"; else scan_firstparty "$0"; fi;'
    if old_scan in s and "firstparty-manifests.cache" not in s:
        s = s.replace(old_scan, new_scan, 1)
    pr.write_text(s)

# 4) omarchy.audio: split lightweight BarWidget from 48 KB Panel.qml (which imports
#    QtQuick.Controls + Fusion/Basic styles + Mpris + UntypedInput wpctl timers)
#    so the bar renders the exact speaker icon immediately and lazy-loads the full
#    audio mixer panel on first click!
audio_dir = Path("/usr/share/omarchy/shell/plugins/panels/audio")
if (audio_dir / "Panel.qml").exists():
    (audio_dir / "BarWidget.qml").write_text("""import QtQuick
import Quickshell
import Quickshell.Services.Pipewire
import qs.Ui

BarWidget {
  id: root
  moduleName: "omarchy.audio"

  readonly property var sink: Pipewire.defaultAudioSink
  readonly property bool muted: sink && sink.audio ? sink.audio.muted : false
  readonly property real vol: sink && sink.audio ? sink.audio.volume : 1.0
  property bool panelWanted: false

  implicitWidth: btn.implicitWidth
  implicitHeight: btn.implicitHeight

  function togglePanel() {
    if (!panelLoader.active) {
      panelWanted = true
      panelLoader.active = true
      return
    }
    if (panelLoader.item && typeof panelLoader.item.toggle === "function") panelLoader.item.toggle()
  }

  BarIconButton {
    id: btn
    anchors.fill: parent
    bar: root.bar
    text: (root.muted || root.vol <= 0.001) ? "\U000F0581" : (root.vol < 0.5 ? "\U000F0580" : "\U000F057E")
    onPressed: function(b) {
      if (b === Qt.RightButton && root.sink && root.sink.audio) {
        root.sink.audio.muted = !root.sink.audio.muted
      } else {
        root.togglePanel()
      }
    }
  }

  Loader {
    id: panelLoader
    active: false
    asynchronous: true
    source: "Panel.qml"
    onLoaded: {
      if (!item) return
      if ("bar" in item) item.bar = Qt.binding(function() { return root.bar })
      if ("settings" in item) item.settings = Qt.binding(function() { return root.settings })
      if ("vertical" in item) item.vertical = Qt.binding(function() { return root.vertical })
      if (root.panelWanted && typeof item.open === "function") {
        root.panelWanted = false
        item.open()
      }
    }
  }
}
""")
    mf = audio_dir / "manifest.json"
    if mf.exists():
        mf.write_text(mf.read_text().replace('"barWidget": "Panel.qml"', '"barWidget": "BarWidget.qml"'))

# 5) shell.qml: keep omarchy.menu loaded in memory AFTER its first user summon
#    (zero boot/background CPU cost, while repeat Super+Space opens stay instant!)
shell_qml = Path("/usr/share/omarchy/shell/shell.qml")
if shell_qml.exists():
    s = shell_qml.read_text()
    if "browserMenuLoaded" not in s:
        s = s.replace(
            '  property string home: Quickshell.env("HOME")\n',
            '  property string home: Quickshell.env("HOME")\n'
            '  property bool browserMenuLoaded: false\n',
            1,
        )
        s = s.replace(
            'active: panelEntry.sourceUrl !== "" && (panelEntry.keepLoaded || shell.openPanelIds[panelEntry.pluginId] === true)',
            'active: panelEntry.sourceUrl !== "" && (panelEntry.keepLoaded || shell.openPanelIds[panelEntry.pluginId] === true || (panelEntry.pluginId === "omarchy.menu" && shell.browserMenuLoaded))',
            1,
        )
        s = s.replace(
            '          shell.registerPanelLoader(panelEntry.pluginId, this)\n',
            '          if (panelEntry.pluginId === "omarchy.menu") shell.browserMenuLoaded = true\n'
            '          shell.registerPanelLoader(panelEntry.pluginId, this)\n',
            1,
        )
        shell_qml.write_text(s)
PY

# Pre-generate the first-party plugin manifest cache so PluginRegistry.rescan()
# is a single 1ms cat instead of find + 30 bash reads at startup.
bash -euo pipefail -c '
  dir=/usr/share/omarchy/shell/plugins
  out=/usr/share/omarchy/shell/firstparty-manifests.cache
  : > "$out"
  while IFS= read -r manifest; do
    if [[ ${manifest##*/} == "manifest.json" ]]; then sub="${manifest%/manifest.json}"; else sub="${manifest%/*}"; fi
    printf "===firstparty::%s===\n" "$sub" >> "$out"
    cat "$manifest" >> "$out"
    printf "\n=== EOM ===\n" >> "$out"
  done < <(find "$dir" -mindepth 2 -maxdepth 3 -type f \( -name manifest.json -o -name "*.manifest.json" \) | sort)
'

# 5. Volatile systemd journal (RAM only, 16M cap) -> zero IndexedDB disk writes for logs!
mkdir -p /etc/systemd/journald.conf.d
cat > /etc/systemd/journald.conf.d/volatile.conf <<'EOF'
[Journal]
Storage=volatile
RuntimeMaxUse=16M
EOF

# Remove systemd userdbd merge lookup from nsswitch so group/passwd lookups stay pure files
if [ -f /etc/nsswitch.conf ]; then
  sed -i -E 's/^(passwd|shadow|gshadow):.*/\1: files/; s/^group:.*/group: files/' /etc/nsswitch.conf
fi

# 6. Mask unneeded system services & user services for instant boot & low idle CPU.
mask_sys=(
  alsa-restore.service
  plymouth-start.service
  plymouth-read-write.service
  plymouth-quit.service
  plymouth-quit-wait.service
  systemd-networkd-wait-online.service
  getty@tty1.service
  systemd-journal-flush.service
  systemd-coredump.socket
  systemd-sysupdate.socket
  systemd-update-utmp.service
  systemd-random-seed.service
  systemd-userdbd.service
  systemd-userdbd.socket
  systemd-userdb-load-credentials.service
  proc-sys-fs-binfmt_misc.mount
  sys-fs-fuse-connections.mount
  modprobe@configfs.service
  modprobe@drm.service
  modprobe@fuse.service
  systemd-remount-fs.service
  user@0.service
)
if [ "${OFFLINE_BROWSER:-0}" = "1" ]; then
  mask_sys+=(
    systemd-networkd.service
    systemd-networkd.socket
    systemd-networkd-varlink.socket
    systemd-networkd-varlink-metrics.socket
    systemd-networkd-resolve-hook.socket
    systemd-network-generator.service
    systemd-networkd-persistent-storage.service
    systemd-resolved.service
    systemd-resolved-monitor.socket
    systemd-resolved-varlink.socket
  )
fi
for unit in "${mask_sys[@]}"; do
  ln -sf /dev/null "/etc/systemd/system/$unit"
done

mkdir -p "$OMARCHY_HOME/.config/systemd/user"
for unit in \
  dconf.service \
  gnome-keyring-daemon.socket \
  gnome-keyring-daemon.service \
  gvfs-daemon.service \
  gvfs-metadata.service \
  p11-kit-server.socket \
  xdg-desktop-portal.service \
  xdg-desktop-portal-hyprland.service \
  wayland-wm-app-daemon.service; do
  ln -sf /dev/null "$OMARCHY_HOME/.config/systemd/user/$unit"
done
chown -R "$OMARCHY_USER:$OMARCHY_USER" "$OMARCHY_HOME/.config/systemd"

echo "[tune-browser] applied all browser optimizations"
