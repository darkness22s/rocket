'use strict';
// cloud-init user-data for each profile. Served over HTTP to the guest on first boot.
//
//   docker  - Alpine base (tiny, headless). Access as user "alpine".
//   android - Alpine base plus JDK 17 for headless builds. Access as user "alpine".
//   desktop - Ubuntu base with a real X display, AT-SPI accessibility, Docker and CUA Driver,
//             so agents can drive real GUI apps. Access as user "ubuntu".
//   box     - Alpine with sshd and sudo, a small GUI (Xorg, openbox, tint2, xterm, pcmanfm) and Chromium.
//             No Docker. Sized so one host runs up to 10 at once (see the memory budget in vm.js).
//             Access as user "alpine". The screen streams over VNC, like desktop.
//   android-emu - Ubuntu with the X display and VNC of desktop, plus the Android emulator's packages and KVM access.
//             No Docker. The SDK and AVD are installed on the first start (android.js), after the licence is accepted.
//             Access as user "ubuntu". Needs nested KVM on the host (Linux x86_64 only).

const look = require('./look');
const { WALLPAPER_PNG_BASE64 } = require('./wallpaper');

const ALPINE_COMMON = ['openssh', 'sudo', 'docker', 'docker-cli-compose', 'git', 'curl', 'bash'];

// Box GUI: Alpine packages for an X session with a taskbar, desktop icons, a terminal and a browser.
const BOX_GUI_PACKAGES = [
  'xorg-server', 'xf86-video-dummy', 'mesa-dri-gallium', 'font-dejavu', 'adwaita-icon-theme',
  'openbox', 'tint2', 'pcmanfm', 'xterm', 'chromium', 'x11vnc',
];

const PROFILES = {
  docker: {
    base: 'alpine',
    user: 'alpine',
    description: 'Docker, git, curl, bash (Alpine, headless)',
    packages: ALPINE_COMMON,
  },
  android: {
    base: 'alpine',
    user: 'alpine',
    description: 'Docker plus JDK 17 for headless Gradle/Android builds (Android Studio GUI is NOT included)',
    packages: [...ALPINE_COMMON, 'openjdk17-jdk', 'unzip', 'wget'],
  },
  desktop: {
    base: 'ubuntu',
    user: 'ubuntu',
    description: 'Ubuntu 24.04 desktop (Xorg + openbox, tint2 taskbar, pcmanfm Files, Google Chrome, AT-SPI) with Docker and CUA Driver',
    memoryMB: 4096,
    diskGB: 25,
    screen: true, // Live screen in the app
  },
  'android-emu': {
    kind: 'vm', // not a box: it does not count against the box limits
    base: 'ubuntu',
    user: 'ubuntu',
    description: 'Ubuntu with an Android emulator (SDK, API 34 google_apis x86_64 image, AVD "rocket"), Live screen. Needs nested KVM on a Linux x86_64 host',
    cpus: 4,
    memoryMB: 8192,
    diskGB: 30,
    noDocker: true, // ready means the packages are installed; there is no Docker
    requiresNestedKvm: true,
    packages: ['openjdk-17-jre-headless', 'libpulse0', 'libnss3', 'libxcomposite1', 'libxcursor1', 'libgl1', 'unzip',
      'xserver-xorg-core', 'xserver-xorg-video-dummy', 'xinit', 'x11vnc', 'curl', 'wget', 'ca-certificates'],
    screen: true, // Live screen in the app
  },
  box: {
    kind: 'box', // lightweight: no Docker, small defaults, counted against the host budget
    base: 'alpine',
    user: 'alpine',
    description: 'Alpine box with a small GUI (openbox, tint2, xterm) and Chromium, plus sshd and sudo. No Docker. 2 vCPU, 2 GB RAM by default',
    cpus: 2,
    memoryMB: 2048,
    diskGB: 5,
    packages: ['openssh', 'sudo', ...BOX_GUI_PACKAGES],
    screen: true, // Live screen in the app
  },
};

// True for profiles whose guest runs an X display that the app can show live over VNC.
function hasScreen(profile) {
  return Boolean(PROFILES[profile] && PROFILES[profile].screen);
}

// Guest migrations. cloud-init runs once per VM, so a change to the seed above never reaches a VM that
// already exists. Put the same change in a migration instead: an idempotent shell script that runs once
// per VM with sudo (see applyGuestMigrations in vm.js). `version` only goes up. A new VM is created with
// every migration already marked as applied, because its cloud-init already contains the change.
// The script runs as `sh -s -- <user>`, so $1 is the VM's login user (ubuntu on desktop, alpine on box).
// `script` is a function of the profile that returns the script text. Its steps must be idempotent:
// they write whole files with `install` and skip a file whose sha256 already matches.
const MIGRATIONS = [
  { version: 1, profiles: ['desktop', 'box'], script: migration1Script },
];

function migrationsFor(profile) {
  return MIGRATIONS.filter((m) => m.profiles.includes(profile));
}
function latestGuestVersion(profile) {
  return migrationsFor(profile).reduce((max, m) => Math.max(max, m.version), 0);
}
// Migrations this guest has not had yet, with `script` resolved to the text for this profile.
// A missing guestVersion counts as 0.
function pendingMigrations(profile, guestVersion) {
  return migrationsFor(profile)
    .filter((m) => m.version > (guestVersion || 0))
    .sort((a, b) => a.version - b.version)
    .map((m) => ({ version: m.version, script: m.script(profile) }));
}

function sha256(text) {
  return require('crypto').createHash('sha256').update(text).digest('hex');
}

const ALPINE_USER = PROFILES.docker.user;

function alpineUserData({ name, profile, sshPublicKey }) {
  const pkgs = PROFILES[profile].packages.join(' ');
  return [
    '#cloud-config',
    `hostname: ${name}`,
    'ssh_pwauth: false',
    'ssh_authorized_keys:',
    `  - ${sshPublicKey}`,
    'write_files:',
    '  - path: /etc/sudoers.d/vmctl',
    "    permissions: '0440'",
    '    content: |',
    `      ${ALPINE_USER} ALL=(ALL) NOPASSWD: ALL`,
    'runcmd:',
    `  - ["sh", "-c", "apk update && apk add --no-cache ${pkgs}"]`,
    `  - ["sh", "-c", "addgroup ${ALPINE_USER} docker"]`,
    '  - ["rc-update", "add", "sshd", "default"]',
    '  - ["rc-service", "sshd", "restart"]',
    '  - ["rc-update", "add", "cgroups", "boot"]',
    '  - ["rc-service", "cgroups", "start"]',
    '  - ["rc-update", "add", "docker", "default"]',
    '  - ["rc-service", "docker", "start"]',
    '  - ["sh", "-c", "for i in $(seq 1 30); do docker info >/dev/null 2>&1 && break; sleep 2; done; touch /var/lib/vmctl-ready"]',
    '',
  ].join('\n');
}

// Indents a multi-line file body for a cloud-config "content: |" block.
function block(text, indent) {
  return text.split('\n').map((l) => (l ? indent + l : '')).join('\n');
}

const XORG_CONF = `Section "Monitor"
  Identifier "Monitor0"
  HorizSync 28.0-80.0
  VertRefresh 48.0-75.0
EndSection
Section "Device"
  Identifier "Card0"
  Driver "dummy"
  VideoRam 256000
EndSection
Section "Screen"
  Identifier "Screen0"
  Device "Card0"
  Monitor "Monitor0"
  DefaultDepth 24
  SubSection "Display"
    Depth 24
    Modes "1280x800"
  EndSubSection
EndSection
`;

const XORG_UNIT = `[Unit]
Description=vmctl virtual X display :0
After=network.target

[Service]
ExecStart=/usr/bin/Xorg :0 -config /etc/X11/xorg-vmctl.conf -noreset -nolisten tcp
Restart=always

[Install]
WantedBy=multi-user.target
`;

// The desktop session owns one D-Bus session bus and one AT-SPI bus. Every agent-driven
// process (cua-driver, apps) reads the same fixed address, so they all see the same desktop.
const SESSION_UNIT = `[Unit]
Description=vmctl desktop session (D-Bus, AT-SPI, openbox, pcmanfm, xterm)
After=vmctl-xorg.service
Requires=vmctl-xorg.service

[Service]
User=ubuntu
RuntimeDirectory=vmctl
Environment=DISPLAY=:0
Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/vmctl/bus
Environment=GTK_MODULES=gail:atk-bridge
Environment=ACCESSIBILITY_ENABLED=1
Environment=NO_AT_BRIDGE=0
Environment=HOME=/home/ubuntu
ExecStart=/bin/sh -c 'dbus-daemon --session --address=$DBUS_SESSION_BUS_ADDRESS --nofork --nopidfile & sleep 1; /usr/libexec/at-spi-bus-launcher --launch-immediately & sleep 1; openbox & sleep 2; pcmanfm --desktop & xterm -fa Monospace -fs 11 & wait'
Restart=always

[Install]
WantedBy=multi-user.target
`;

// The taskbar is its own unit instead of a background child of the session shell. Inside the session
// a tint2 that exits is never restarted and leaves no unit state behind, so the bar just disappears.
// As a unit it waits for openbox, restarts on exit, and shows up in systemctl status.
const TASKBAR_UNIT = `[Unit]
Description=vmctl taskbar (tint2)
After=vmctl-session.service
Requires=vmctl-session.service
PartOf=vmctl-session.service

[Service]
User=ubuntu
Environment=DISPLAY=:0
Environment=HOME=/home/ubuntu
ExecStartPre=/bin/sh -c 'n=0; until pgrep -x openbox >/dev/null || [ $n -ge 30 ]; do n=$((n+1)); sleep 1; done'
ExecStart=/usr/bin/tint2 -c /home/ubuntu/.config/tint2/tint2rc
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
`;

// Live screen stream for the desktop app. x11vnc serves the same :0 display that CUA Driver uses.
// It is only reachable through the QEMU port forward, which is bound to 127.0.0.1 on the host.
const VNC_UNIT = `[Unit]
Description=vmctl screen stream (x11vnc on :0)
After=vmctl-session.service
Requires=vmctl-xorg.service

[Service]
Environment=DISPLAY=:0
ExecStart=/usr/bin/x11vnc -display :0 -rfbport 5900 -forever -shared -noxdamage -quiet -passwdfile /etc/vmctl-vnc.pass
Restart=always

[Install]
WantedBy=multi-user.target
`;

// Background keyboard input on X11 needs a virtual keyboard fed through /dev/uinput.
const UINPUT_RULE = 'KERNEL=="uinput", GROUP="input", MODE="0660"\n';

// ---- Box GUI (Alpine uses OpenRC, not systemd) ----
// The dummy driver allocates its framebuffer from guest RAM, so a box gets a much smaller video memory than desktop.
const BOX_XORG_CONF = XORG_CONF.replace('VideoRam 256000', 'VideoRam 32768');

const BOX_XORG_INIT = [
  '#!/sbin/openrc-run',
  '# vmctl virtual X display :0 for box guests (dummy driver, no GPU). The session and VNC services start after it.',
  'description="vmctl virtual X display :0"',
  'command=/usr/bin/Xorg',
  'command_args=":0 -config /etc/X11/xorg-vmctl.conf -noreset -nolisten tcp"',
  'command_background=true',
  'pidfile=/run/vmctl-xorg.pid',
  '',
  'depend() {',
  '  need localmount',
  '}',
  '',
].join('\n');

// The desktop session for user alpine: window manager, taskbar, desktop icons and a terminal.
const BOX_SESSION_INIT = [
  '#!/sbin/openrc-run',
  '# vmctl desktop session for box guests, run as user alpine (see /usr/local/bin/vmctl-session).',
  'description="vmctl desktop session (openbox, tint2, pcmanfm, xterm)"',
  'command=/usr/local/bin/vmctl-session',
  'command_user="alpine:alpine"',
  'command_background=true',
  'pidfile=/run/vmctl-session.pid',
  '',
  'depend() {',
  '  need vmctl-xorg',
  '}',
  '',
].join('\n');

// Screen stream for the app: x11vnc on :0. The same password file and port as the desktop profile.
const BOX_VNC_INIT = [
  '#!/sbin/openrc-run',
  '# vmctl screen stream: x11vnc on :0, reached through the QEMU port forward on 127.0.0.1.',
  'description="vmctl screen stream (x11vnc on :0)"',
  'command=/usr/bin/x11vnc',
  'command_args="-display :0 -rfbport 5900 -forever -shared -noxdamage -quiet -passwdfile /etc/vmctl-vnc.pass"',
  'command_background=true',
  'pidfile=/run/vmctl-vnc.pid',
  '',
  'depend() {',
  '  need vmctl-xorg',
  '}',
  '',
  'start_pre() {',
  '  # x11vnc exits at once if the display is not up yet, so wait for the X socket first.',
  '  for i in $(seq 1 30); do [ -S /tmp/.X11-unix/X0 ] && break; sleep 1; done',
  '  return 0',
  '}',
  '',
].join('\n');

const BOX_SESSION = [
  '#!/bin/sh',
  '# Box desktop session, run by OpenRC as user alpine. Waits for the X display, then starts the',
  '# window manager, the taskbar, the desktop icons and a terminal.',
  'export DISPLAY=:0 HOME=/home/alpine',
  'for i in $(seq 1 30); do [ -S /tmp/.X11-unix/X0 ] && break; sleep 1; done',
  'openbox &',
  'tint2 &',
  'pcmanfm --desktop &',
  'xterm -fa Monospace -fs 11 &',
  'wait',
  '',
].join('\n');

// Chromium comes from the Alpine repository. The binary is chromium-browser on some releases, chromium on others.
const BOX_BROWSER = [
  '#!/bin/sh',
  '# Starts Chromium from the Alpine repository.',
  'bin=$(command -v chromium-browser || command -v chromium) || { echo "chromium is not installed" >&2; exit 1; }',
  'exec "$bin" "$@"',
  '',
].join('\n');

const BOX_TERMINAL_DESKTOP = [
  '[Desktop Entry]',
  'Type=Application',
  'Name=Terminal',
  'Exec=xterm -fa Monospace -fs 11',
  `Icon=${look.iconPath('rocket-terminal')}`,
  'Terminal=false',
  'Categories=System;TerminalEmulator;',
  '',
].join('\n');

const BOX_BROWSER_DESKTOP = [
  '[Desktop Entry]',
  'Type=Application',
  'Name=Chromium',
  'Exec=/usr/local/bin/vmctl-browser',
  `Icon=${look.iconPath('rocket-browser')}`,
  'Terminal=false',
  'Categories=Network;WebBrowser;',
  '',
].join('\n');

const INSTALL_CUA = `#!/bin/sh
# Installs CUA Driver for the ubuntu user. Official installer: https://cua.ai/driver/install.sh
set -eu
curl -fsSL https://cua.ai/driver/install.sh | sudo -u ubuntu -H bash -s -- --no-connect --no-test
# Telemetry is on by default upstream. Rocket ships with it off; flip it with: cua-driver telemetry enable
sudo -u ubuntu -H /home/ubuntu/.local/bin/cua-driver telemetry disable || true
`;

// Taskbar look: tint2 at the bottom with app launchers, one button per running window, tray and clock.
// Shared by desktop and box. The launchers differ: desktop has the full set in /usr/local/share, box has two.
const TINT2_LAUNCHERS = {
  desktop: [
    '/usr/local/share/applications/vmctl-apps.desktop',
    '/usr/local/share/applications/vmctl-browser.desktop',
    '/usr/local/share/applications/vmctl-terminal.desktop',
    '/usr/local/share/applications/vmctl-files.desktop',
  ],
  box: [
    '/usr/share/applications/vmctl-terminal.desktop',
    '/usr/share/applications/vmctl-browser.desktop',
  ],
};

// Background definitions are numbered in order: 1 panel, 2 task, 3 active task, 4 iconified task, 5 clock.
// Colours and sizes follow DESIGN.md (Rocket VM look). Returns the file with a trailing newline.
function tint2Rc(profile) {
  return [
    '# vmctl taskbar (tint2)',
    '# Background definitions, numbered in order: 1 panel, 2 task, 3 active task, 4 iconified task, 5 clock',
    'rounded = 0',
    'border_width = 0',
    'background_color = #0A0A0A 100',
    'border_color = #0A0A0A 100',
    '',
    'rounded = 8',
    'border_width = 0',
    'background_color = #171717 100',
    'border_color = #171717 100',
    '',
    'rounded = 8',
    'border_width = 0',
    'background_color = #262626 100',
    'border_color = #262626 100',
    '',
    'rounded = 8',
    'border_width = 1',
    'background_color = #0A0A0A 100',
    'border_color = #262626 100',
    '',
    'rounded = 0',
    'border_width = 0',
    'background_color = #0A0A0A 0',
    'border_color = #0A0A0A 0',
    '',
    '# Panel',
    'panel_monitor = all',
    'panel_position = bottom center horizontal',
    'panel_size = 100% 44',
    'panel_margin = 0 0',
    'panel_padding = 6 2 6',
    'panel_background_id = 1',
    'panel_dock = 0',
    'panel_layer = normal',
    'panel_items = LTSC',
    'wm_menu = 1',
    '',
    '# Launchers (.desktop files)',
    'launcher_padding = 8 4 8',
    'launcher_background_id = 0',
    'launcher_icon_size = 28',
    ...TINT2_LAUNCHERS[profile].map((p) => `launcher_item_app = ${p}`),
    '',
    '# Taskbar: running windows',
    'taskbar_mode = single_desktop',
    'taskbar_padding = 4 2 4',
    'taskbar_background_id = 0',
    'task_icon = 1',
    'task_text = 1',
    'task_centered = 1',
    'task_maximum_size = 200 44',
    'task_padding = 8 4 8',
    'task_background_id = 2',
    'task_active_background_id = 3',
    'task_iconified_background_id = 4',
    'task_font = Sans 9',
    'task_font_color = #FFFFFF 100',
    'task_active_font_color = #FFFFFF 100',
    'task_iconified_font_color = #A3A3A3 100',
    '',
    '# Tray and clock',
    'systray = 1',
    'systray_padding = 4 2 4',
    'systray_background_id = 0',
    'systray_icon_size = 22',
    'time1_format = %H:%M',
    'time2_format = %a %d %b',
    'time1_font = Sans 10',
    'time2_font = Sans 8',
    'clock_font_color = #FFFFFF 100',
    'clock_padding = 8 0',
    'clock_background_id = 5',
    '',
  ].join('\n');
}

// Migration 1 steps. Each step takes the profile and returns shell text that runs after the header in
// migration1Script (which sets U, the login user, and H, its home). Other steps are appended to this list.
const MIGRATION_1_STEPS = [tint2Step, lookStep];

function migration1Script(profile) {
  return [
    '#!/bin/sh',
    '# Rocket VM look, migration 1. Run once per VM as root: sh -s -- <login user>. Safe to run again.',
    'set -eu',
    'U="${1:?usage: sh -s -- <login user>}"',
    'H="/home/$U"',
    ...MIGRATION_1_STEPS.map((step) => step(profile)),
    '',
  ].join('\n');
}

// Taskbar step: writes the whole tint2rc. A file that differs from the new one is first copied to
// tint2rc.bak-<time> (the user may have edited it), then replaced. A file that already matches is left alone.
// The content is checked with sha256sum after it is staged and again before it is installed.
// tint2 reloads its config on SIGUSR1, so the new look shows without a restart.
function tint2Step(profile) {
  const rc = tint2Rc(profile);
  const sum = sha256(rc);
  return [
    '',
    '# Taskbar: tint2rc',
    'N=$(mktemp)',
    'trap \'rm -f "$N"\' EXIT',
    "cat > \"$N\" <<'VMCTL_TINT2RC'",
    rc.replace(/\n$/, ''),
    'VMCTL_TINT2RC',
    `echo "${sum}  $N" | sha256sum -c >/dev/null`,
    'T="$H/.config/tint2/tint2rc"',
    // install -d applies -o/-g only to the last argument, so pass every directory explicitly.
    'install -d -o "$U" -g "$U" "$H/.config" "$H/.config/tint2"',
    `if echo "${sum}  $T" | sha256sum -c >/dev/null 2>&1; then`,
    '  echo "tint2rc: already current"',
    'else',
    '  if [ -f "$T" ]; then',
    '    cp -p "$T" "$T.bak-$(date +%Y%m%d%H%M%S)"',
    '    echo "tint2rc: backed up the existing file"',
    '  fi',
    '  install -o "$U" -g "$U" -m 0644 "$N" "$T"',
    'fi',
    'pkill -USR1 tint2 || true',
    '',
  ].join('\n');
}

// Look step (part A): the wallpaper, the flat icons, the pcmanfm desktop config, the taskbar launcher files
// that point at the icons, and removal of the ~/Desktop launcher copies. Each file is checked with
// sha256sum first, so a re-run changes nothing. The live wallpaper apply is best effort: pcmanfm reads
// its config when it starts anyway.
function lookStep(profile) {
  const box = profile === 'box';
  const appsDir = box ? '/usr/share/applications' : '/usr/local/share/applications';
  const launchers = box
    ? [['vmctl-terminal', BOX_TERMINAL_DESKTOP], ['vmctl-browser', BOX_BROWSER_DESKTOP]]
    : [['vmctl-browser', DESKTOP_BROWSER], ['vmctl-terminal', DESKTOP_TERMINAL],
      ['vmctl-files', DESKTOP_FILES], ['vmctl-apps', DESKTOP_APPS]];
  const dbus = box ? '' : 'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/vmctl/bus ';
  const out = ['', '# Look: wallpaper, flat icons, pcmanfm config, launcher files, ~/Desktop cleanup'];
  out.push(installPngSh(look.WALLPAPER_PATH));
  for (const [name, svg] of Object.entries(look.ICON_SVGS)) out.push(installFileSh(look.iconPath(name), svg));
  out.push('install -d -o "$U" -g "$U" "$H/.config" "$H/.config/pcmanfm" "$H/.config/pcmanfm/default"');
  out.push(installFileSh('$H/.config/pcmanfm/default/desktop-items-0.conf', PCMANFM_DESKTOP, { owner: true }));
  for (const [name, content] of launchers) out.push(installFileSh(`${appsDir}/${name}.desktop`, content));
  for (const f of look.DESKTOP_LAUNCHER_FILES) out.push(`rm -f "$H/Desktop/${f}"`);
  out.push(`sudo -u "$U" env ${dbus}DISPLAY=:0 pcmanfm --set-wallpaper=${look.WALLPAPER_PATH} --wallpaper-mode=fit >/dev/null 2>&1 || echo "wallpaper: live apply skipped (no session)"`);
  return out.join('\n');
}

// Shell that installs one text file, unless sha256sum says it already matches. Writes the whole file, never appends.
function installFileSh(target, content, { mode = '0644', owner = false } = {}) {
  const own = owner ? ' -o "$U" -g "$U"' : '';
  return [
    'N=$(mktemp)',
    "cat > \"$N\" <<'VMCTL_FILE'",
    content.replace(/\n$/, ''),
    'VMCTL_FILE',
    `if echo "${sha256(content)}  ${target}" | sha256sum -c >/dev/null 2>&1; then echo "${target}: already current"; `
      + `else install -D${own} -m ${mode} "$N" "${target}" && echo "${target}: installed"; fi`,
    'rm -f "$N"',
  ].join('\n');
}

// The wallpaper is binary, so it travels as base64 and is decoded into a temporary file first.
function installPngSh(target) {
  const png = Buffer.from(WALLPAPER_PNG_BASE64, 'base64');
  return [
    'N=$(mktemp)',
    `printf '%s' '${WALLPAPER_PNG_BASE64}' | base64 -d > "$N"`,
    `if echo "${sha256(png)}  ${target}" | sha256sum -c >/dev/null 2>&1; then echo "${target}: already current"; `
      + `else install -D -m 0644 "$N" "${target}" && echo "${target}: installed"; fi`,
    'rm -f "$N"',
  ].join('\n');
}

// Application menu. Right-click the desktop, or click the Applications launcher on the taskbar.
const OPENBOX_MENU = `<?xml version="1.0" encoding="UTF-8"?>
<openbox_menu xmlns="http://openbox.org/3.4/menu">
<menu id="root-menu" label="Applications">
  <item label="Google Chrome">
    <action name="Execute"><execute>/usr/local/bin/vmctl-browser</execute></action>
  </item>
  <item label="Terminal">
    <action name="Execute"><execute>xterm -fa Monospace -fs 11</execute></action>
  </item>
  <item label="Files">
    <action name="Execute"><execute>pcmanfm</execute></action>
  </item>
  <separator />
  <item label="Reconfigure">
    <action name="Reconfigure" />
  </item>
  <item label="Log out">
    <action name="Exit" />
  </item>
</menu>
</openbox_menu>
`;

// pcmanfm draws the desktop: the Rocket wallpaper (fit mode) and no icons. The launchers live on the taskbar only.
const PCMANFM_DESKTOP = look.PCMANFM_DESKTOP_ITEMS;

const DESKTOP_BROWSER = `[Desktop Entry]
Type=Application
Name=Google Chrome
Comment=Web browser
Exec=/usr/local/bin/vmctl-browser %U
Icon=${look.iconPath('rocket-browser')}
Terminal=false
Categories=Network;WebBrowser;
`;

const DESKTOP_TERMINAL = `[Desktop Entry]
Type=Application
Name=Terminal
Comment=Terminal emulator
Exec=xterm -fa Monospace -fs 11
Icon=${look.iconPath('rocket-terminal')}
Terminal=false
Categories=System;TerminalEmulator;
`;

// File manager (pcmanfm, from the apt list above). Shown on the taskbar.
const DESKTOP_FILES = `[Desktop Entry]
Type=Application
Name=Files
Comment=Browse files in the home folder
Exec=pcmanfm %U
Icon=${look.iconPath('rocket-files')}
Terminal=false
Categories=System;FileTools;FileManager;
`;

// Taskbar launcher that opens the openbox root menu (the application menu).
const DESKTOP_APPS = `[Desktop Entry]
Type=Application
Name=Applications
Comment=Open the application menu
Exec=openbox --menu root-menu
Icon=${look.iconPath('rocket-apps')}
Terminal=false
Categories=System;
`;

// Opens Google Chrome. Falls back to Chromium (snap) where the Chrome package is not installed.
const BROWSER_WRAPPER = `#!/bin/sh
# Opens the browser installed by vmctl-install-browser.
if command -v google-chrome-stable >/dev/null 2>&1; then
  exec google-chrome-stable "$@"
fi
exec /snap/bin/chromium "$@"
`;

const INSTALL_BROWSER = `#!/bin/sh
# Installs Google Chrome from Google's apt repository (amd64 only). Chromium from snap is the
# fallback: it is used on arm64 guests and whenever the Chrome install fails. Runs as root.
set -u
if [ "$(dpkg --print-architecture)" = amd64 ]; then
  if curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg \\
    && echo 'deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main' > /etc/apt/sources.list.d/google-chrome.list \\
    && DEBIAN_FRONTEND=noninteractive apt-get update \\
    && DEBIAN_FRONTEND=noninteractive apt-get install -y google-chrome-stable; then
    exit 0
  fi
  echo 'vmctl: Google Chrome install failed, falling back to Chromium' >&2
  rm -f /etc/apt/sources.list.d/google-chrome.list
fi
snap install chromium
`;

// Copies the desktop config into the ubuntu home. The desktop stays empty: launchers are on the taskbar only.
// Runs as root before the session starts. write_files runs before the ubuntu user exists on first boot,
// so the files are staged under /etc/vmctl and copied here.
const SETUP_DESKTOP = `#!/bin/sh
# Copies the vmctl desktop config into /home/ubuntu. Runs as root before the session starts.
set -eu
H=/home/ubuntu
# install -d only applies -o/-g to the final argument; parents it creates are root-owned.
# Pass every directory explicitly so ~/.config (used by Chrome) stays writable by ubuntu.
install -d -o ubuntu -g ubuntu "$H/.config" "$H/.config/tint2" "$H/.config/openbox" "$H/.config/pcmanfm" "$H/.config/pcmanfm/default" "$H/Desktop"
install -o ubuntu -g ubuntu -m 0644 /etc/vmctl/desktop/tint2rc "$H/.config/tint2/tint2rc"
install -o ubuntu -g ubuntu -m 0644 /etc/vmctl/desktop/openbox-menu.xml "$H/.config/openbox/menu.xml"
install -o ubuntu -g ubuntu -m 0644 /etc/vmctl/desktop/pcmanfm-desktop-items-0.conf "$H/.config/pcmanfm/default/desktop-items-0.conf"
`;

// cloud-init entries for the look (part A): the wallpaper PNG (base64) and the monochrome app icons.
function lookFilesYaml() {
  const out = [];
  for (const f of look.wallpaperWriteFiles()) {
    out.push(`  - path: ${f.path}`, `    permissions: "${f.permissions}"`, `    encoding: ${f.encoding}`, `    content: "${f.content}"`);
  }
  for (const f of look.iconWriteFiles()) {
    out.push(`  - path: ${f.path}`, `    permissions: "${f.permissions}"`, '    content: |', block(f.content, '      '));
  }
  return out;
}

function ubuntuUserData({ name, sshPublicKey, vncPassword }) {
  const pkgs = [
    'xserver-xorg-core', 'xserver-xorg-video-dummy', 'xinit', 'openbox', 'xterm',
    'tint2', 'pcmanfm', 'gnupg',
    'at-spi2-core', 'dbus-x11', 'dbus-user-session', 'libxi6', 'x11-utils', 'xdotool',
    'x11vnc', 'docker.io', 'git', 'curl', 'ca-certificates', 'jq',
  ].join(' ');
  return [
    '#cloud-config',
    `hostname: ${name}`,
    'ssh_pwauth: false',
    'ssh_authorized_keys:',
    `  - ${sshPublicKey}`,
    'write_files:',
    '  - path: /etc/X11/xorg-vmctl.conf',
    '    permissions: "0644"',
    '    content: |',
    block(XORG_CONF, '      '),
    '  - path: /etc/systemd/system/vmctl-xorg.service',
    '    permissions: "0644"',
    '    content: |',
    block(XORG_UNIT, '      '),
    '  - path: /etc/systemd/system/vmctl-session.service',
    '    permissions: "0644"',
    '    content: |',
    block(SESSION_UNIT, '      '),
    '  - path: /etc/systemd/system/vmctl-vnc.service',
    '    permissions: "0644"',
    '    content: |',
    block(VNC_UNIT, '      '),
    '  - path: /etc/systemd/system/vmctl-taskbar.service',
    '    permissions: "0644"',
    '    content: |',
    block(TASKBAR_UNIT, '      '),
    '  - path: /etc/vmctl-vnc.pass',
    '    permissions: "0600"',
    `    content: "${vncPassword}"`, // quoted: a base64url value must stay a string in YAML
    '  - path: /usr/local/bin/vmctl-install-cua',
    '    permissions: "0755"',
    '    content: |',
    block(INSTALL_CUA, '      '),
    '  - path: /etc/udev/rules.d/60-vmctl-uinput.rules',
    '    permissions: "0644"',
    '    content: |',
    block(UINPUT_RULE, '      '),
    '  - path: /etc/vmctl/desktop/tint2rc',
    '    permissions: "0644"',
    '    content: |',
    block(tint2Rc('desktop'), '      '),
    '  - path: /etc/vmctl/desktop/openbox-menu.xml',
    '    permissions: "0644"',
    '    content: |',
    block(OPENBOX_MENU, '      '),
    '  - path: /etc/vmctl/desktop/pcmanfm-desktop-items-0.conf',
    '    permissions: "0644"',
    '    content: |',
    block(PCMANFM_DESKTOP, '      '),
    ...lookFilesYaml(),
    '  - path: /usr/local/share/applications/vmctl-browser.desktop',
    '    permissions: "0644"',
    '    content: |',
    block(DESKTOP_BROWSER, '      '),
    '  - path: /usr/local/share/applications/vmctl-terminal.desktop',
    '    permissions: "0644"',
    '    content: |',
    block(DESKTOP_TERMINAL, '      '),
    '  - path: /usr/local/share/applications/vmctl-files.desktop',
    '    permissions: "0644"',
    '    content: |',
    block(DESKTOP_FILES, '      '),
    '  - path: /usr/local/share/applications/vmctl-apps.desktop',
    '    permissions: "0644"',
    '    content: |',
    block(DESKTOP_APPS, '      '),
    '  - path: /usr/local/bin/vmctl-browser',
    '    permissions: "0755"',
    '    content: |',
    block(BROWSER_WRAPPER, '      '),
    '  - path: /usr/local/bin/vmctl-install-browser',
    '    permissions: "0755"',
    '    content: |',
    block(INSTALL_BROWSER, '      '),
    '  - path: /usr/local/bin/vmctl-setup-desktop',
    '    permissions: "0755"',
    '    content: |',
    block(SETUP_DESKTOP, '      '),
    'runcmd:',
    `  - ["sh", "-c", "DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y ${pkgs}"]`,
    '  - ["sh", "-c", "usermod -aG docker,input ubuntu; echo uinput > /etc/modules-load.d/vmctl-uinput.conf; modprobe uinput || true; udevadm control --reload; udevadm trigger /dev/uinput || true; systemctl enable --now docker"]',
    '  - ["/usr/local/bin/vmctl-setup-desktop"]',
    '  - ["sh", "-c", "systemctl daemon-reload && systemctl enable --now vmctl-xorg.service && sleep 3 && systemctl enable --now vmctl-session.service && systemctl enable --now vmctl-vnc.service"]',
    '  - ["sh", "-c", "systemctl enable --now vmctl-taskbar.service || true"]',
    '  - ["sh", "-c", "/usr/local/bin/vmctl-install-cua"]',
    '  - ["/usr/local/bin/vmctl-install-browser"]',
    '  - ["sh", "-c", "for i in $(seq 1 30); do docker info >/dev/null 2>&1 && break; sleep 2; done; touch /var/lib/vmctl-ready"]',
    '',
  ].join('\n');
}

// Box: same access model as the docker profile, but no Docker and no addgroup. A small GUI runs
// on the same X display model as desktop (dummy driver, :0, x11vnc), so the app's Live screen works.
// Ready once sshd is up and the GUI services are started.
function boxUserData({ name, sshPublicKey, vncPassword }) {
  const user = PROFILES.box.user;
  return [
    '#cloud-config',
    `hostname: ${name}`,
    'ssh_pwauth: false',
    'ssh_authorized_keys:',
    `  - ${sshPublicKey}`,
    'write_files:',
    '  - path: /etc/sudoers.d/vmctl',
    "    permissions: '0440'",
    '    content: |',
    `      ${user} ALL=(ALL) NOPASSWD: ALL`,
    '  - path: /etc/X11/xorg-vmctl.conf',
    '    permissions: "0644"',
    '    content: |',
    block(BOX_XORG_CONF, '      '),
    '  - path: /etc/init.d/vmctl-xorg',
    '    permissions: "0755"',
    '    content: |',
    block(BOX_XORG_INIT, '      '),
    '  - path: /etc/init.d/vmctl-session',
    '    permissions: "0755"',
    '    content: |',
    block(BOX_SESSION_INIT, '      '),
    '  - path: /etc/init.d/vmctl-vnc',
    '    permissions: "0755"',
    '    content: |',
    block(BOX_VNC_INIT, '      '),
    '  - path: /etc/vmctl-vnc.pass',
    '    permissions: "0600"',
    `    content: "${vncPassword}"`, // quoted: a base64url value must stay a string in YAML
    '  - path: /usr/local/bin/vmctl-session',
    '    permissions: "0755"',
    '    content: |',
    block(BOX_SESSION, '      '),
    '  - path: /usr/local/bin/vmctl-browser',
    '    permissions: "0755"',
    '    content: |',
    block(BOX_BROWSER, '      '),
    '  - path: /home/alpine/.config/tint2/tint2rc',
    '    permissions: "0644"',
    '    content: |',
    block(tint2Rc('box'), '      '),
    '  - path: /usr/share/applications/vmctl-terminal.desktop',
    '    permissions: "0644"',
    '    content: |',
    block(BOX_TERMINAL_DESKTOP, '      '),
    '  - path: /usr/share/applications/vmctl-browser.desktop',
    '    permissions: "0644"',
    '    content: |',
    block(BOX_BROWSER_DESKTOP, '      '),
    ...lookFilesYaml(),
    '  - path: /home/alpine/.config/pcmanfm/default/desktop-items-0.conf',
    '    permissions: "0644"',
    '    content: |',
    block(PCMANFM_DESKTOP, '      '),
    'runcmd:',
    `  - ["sh", "-c", "apk update && apk add --no-cache ${PROFILES.box.packages.join(' ')}"]`,
    '  - ["rc-update", "add", "sshd", "default"]',
    '  - ["rc-service", "sshd", "restart"]',
    '  - ["sh", "-c", "mkdir -p /home/alpine/Desktop && chown -R alpine:alpine /home/alpine"]',
    '  - ["sh", "-c", "rc-update add vmctl-xorg default && rc-update add vmctl-session default && rc-update add vmctl-vnc default"]',
    '  - ["sh", "-c", "rc-service vmctl-xorg start && rc-service vmctl-session start && rc-service vmctl-vnc start"]',
    '  - ["sh", "-c", "touch /var/lib/vmctl-ready"]',
    '',
  ].join('\n');
}

// Android emulator: the X display and VNC of the desktop profile (same units), the emulator's packages and
// KVM access for the user. The SDK is not downloaded here: the licence must be accepted first (see android.js).
function androidEmuUserData({ name, sshPublicKey, vncPassword }) {
  const pkgs = PROFILES['android-emu'].packages.join(' ');
  return [
    '#cloud-config',
    `hostname: ${name}`,
    'ssh_pwauth: false',
    'ssh_authorized_keys:',
    `  - ${sshPublicKey}`,
    'write_files:',
    '  - path: /etc/X11/xorg-vmctl.conf',
    '    permissions: "0644"',
    '    content: |',
    block(XORG_CONF, '      '),
    '  - path: /etc/systemd/system/vmctl-xorg.service',
    '    permissions: "0644"',
    '    content: |',
    block(XORG_UNIT, '      '),
    '  - path: /etc/systemd/system/vmctl-vnc.service',
    '    permissions: "0644"',
    '    content: |',
    block(VNC_UNIT, '      '),
    '  - path: /etc/vmctl-vnc.pass',
    '    permissions: "0600"',
    `    content: "${vncPassword}"`, // quoted: a base64url value must stay a string in YAML
    'runcmd:',
    `  - ["sh", "-c", "DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y ${pkgs}"]`,
    '  - ["sh", "-c", "usermod -aG kvm ubuntu; mkdir -p /opt/android-sdk && chown ubuntu:ubuntu /opt/android-sdk"]',
    '  - ["sh", "-c", "systemctl daemon-reload && systemctl enable --now vmctl-xorg.service && sleep 3 && systemctl enable --now vmctl-vnc.service"]',
    '  - ["sh", "-c", "touch /var/lib/vmctl-ready"]',
    '',
  ].join('\n');
}

// Cloud box (Hetzner, Debian 12): Docker for the docker profile. The ssh host key is generated by Rocket and
// installed here, so the client can pin it (no trust-on-first-use). The same key survives hibernation through the snapshot.
function hetznerUserData({ name, sshPublicKey, hostKey }) {
  return [
    '#cloud-config',
    `hostname: ${name}`,
    'disable_root: false',
    'ssh_pwauth: false',
    'ssh_authorized_keys:',
    `  - ${sshPublicKey}`,
    'ssh_keys:',
    '  ed25519_private: |',
    block(hostKey.private, '    '),
    `  ed25519_public: ${hostKey.public}`,
    'package_update: true',
    'packages:',
    '  - docker.io',
    '  - git',
    '  - curl',
    '  - ca-certificates',
    'runcmd:',
    '  - ["sh", "-c", "systemctl enable --now docker; for i in $(seq 1 30); do docker info >/dev/null 2>&1 && break; sleep 2; done; touch /var/lib/vmctl-ready"]',
    '',
  ].join('\n');
}

function userData(vm) {
  const profile = PROFILES[vm.profile];
  if (!profile) throw new Error(`unknown profile ${vm.profile}`);
  if (profile.kind === 'box') return boxUserData(vm);
  if (vm.profile === 'android-emu') return androidEmuUserData(vm);
  return profile.base === 'ubuntu' ? ubuntuUserData(vm) : alpineUserData(vm);
}

module.exports = { PROFILES, userData, hetznerUserData, hasScreen, latestGuestVersion, pendingMigrations, tint2Rc, sha256 };
