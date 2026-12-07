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
    description: 'Ubuntu 24.04 desktop session (Xorg + openbox + AT-SPI) with Docker and CUA Driver',
    memoryMB: 4096,
    diskGB: 25,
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
Description=vmctl desktop session (D-Bus, AT-SPI, openbox, xterm)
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
ExecStart=/bin/sh -c 'dbus-daemon --session --address=$DBUS_SESSION_BUS_ADDRESS --nofork --nopidfile & sleep 1; /usr/libexec/at-spi-bus-launcher --launch-immediately & sleep 1; openbox & xterm -fa Monospace -fs 11 & wait'
Restart=always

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

// Taskbar: a launcher with the terminal and browser, the task list, the system tray and a clock.
const BOX_TINT2RC = [
  '# vmctl taskbar (tint2)',
  '# Background 1: panel and launcher',
  'rounded = 0',
  'border_width = 0',
  'background_color = #1e1e1e 100',
  'border_color = #000000 100',
  '',
  '# Background 2: task buttons',
  'rounded = 0',
  'border_width = 0',
  'background_color = #3a3a3a 100',
  'border_color = #000000 100',
  '',
  'panel_monitor = all',
  'panel_position = bottom center horizontal',
  'panel_size = 100% 36',
  'panel_margin = 0 0',
  'panel_padding = 6 2 6',
  'panel_background_id = 1',
  'wm_menu = 1',
  'panel_items = LTSC',
  '',
  'launcher_padding = 4 2 4',
  'launcher_background_id = 0',
  'launcher_icon_size = 24',
  'launcher_item_app = /usr/share/applications/vmctl-terminal.desktop',
  'launcher_item_app = /usr/share/applications/vmctl-browser.desktop',
  '',
  'taskbar_mode = single_desktop',
  'taskbar_padding = 4 2 4',
  'taskbar_background_id = 0',
  'task_background_id = 2',
  'task_icon = 1',
  'task_text = 1',
  'task_maximum_size = 180 35',
  'task_centered = 1',
  'task_font = sans 9',
  'task_font_color = #dddddd 100',
  '',
  'systray = 1',
  'systray_padding = 4 2 4',
  'systray_background_id = 0',
  '',
  'time1_format = %H:%M',
  'time1_font = sans 9',
  'clock_font_color = #dddddd 100',
  'clock_padding = 6 0',
  'clock_background_id = 0',
  '',
].join('\n');

const BOX_TERMINAL_DESKTOP = [
  '[Desktop Entry]',
  'Type=Application',
  'Name=Terminal',
  'Exec=xterm -fa Monospace -fs 11',
  'Icon=utilities-terminal',
  'Terminal=false',
  'Categories=System;TerminalEmulator;',
  '',
].join('\n');

const BOX_BROWSER_DESKTOP = [
  '[Desktop Entry]',
  'Type=Application',
  'Name=Chromium',
  'Exec=/usr/local/bin/vmctl-browser',
  'Icon=web-browser',
  'Terminal=false',
  'Categories=Network;WebBrowser;',
  '',
].join('\n');

const INSTALL_CUA = `#!/bin/sh
# Installs CUA Driver for the ubuntu user. Official installer: https://cua.ai/driver/install.sh
set -eu
curl -fsSL https://cua.ai/driver/install.sh | sudo -u ubuntu -H bash -s -- --no-connect --no-test
# Telemetry is on by default upstream. vmctl ships with it off; flip it with: cua-driver telemetry enable
sudo -u ubuntu -H /home/ubuntu/.local/bin/cua-driver telemetry disable || true
`;

function ubuntuUserData({ name, sshPublicKey, vncPassword }) {
  const pkgs = [
    'xserver-xorg-core', 'xserver-xorg-video-dummy', 'xinit', 'openbox', 'xterm',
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
    'runcmd:',
    `  - ["sh", "-c", "DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y ${pkgs}"]`,
    '  - ["sh", "-c", "usermod -aG docker,input ubuntu; echo uinput > /etc/modules-load.d/vmctl-uinput.conf; modprobe uinput || true; udevadm control --reload; udevadm trigger /dev/uinput || true; systemctl enable --now docker"]',
    '  - ["sh", "-c", "systemctl daemon-reload && systemctl enable --now vmctl-xorg.service && sleep 3 && systemctl enable --now vmctl-session.service && systemctl enable --now vmctl-vnc.service"]',
    '  - ["sh", "-c", "/usr/local/bin/vmctl-install-cua"]',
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
    block(BOX_TINT2RC, '      '),
    '  - path: /usr/share/applications/vmctl-terminal.desktop',
    '    permissions: "0644"',
    '    content: |',
    block(BOX_TERMINAL_DESKTOP, '      '),
    '  - path: /usr/share/applications/vmctl-browser.desktop',
    '    permissions: "0644"',
    '    content: |',
    block(BOX_BROWSER_DESKTOP, '      '),
    'runcmd:',
    `  - ["sh", "-c", "apk update && apk add --no-cache ${PROFILES.box.packages.join(' ')}"]`,
    '  - ["rc-update", "add", "sshd", "default"]',
    '  - ["rc-service", "sshd", "restart"]',
    '  - ["sh", "-c", "mkdir -p /home/alpine/Desktop && cp /usr/share/applications/vmctl-*.desktop /home/alpine/Desktop/ && chmod 0755 /home/alpine/Desktop/*.desktop && chown -R alpine:alpine /home/alpine"]',
    '  - ["sh", "-c", "rc-update add vmctl-xorg default && rc-update add vmctl-session default && rc-update add vmctl-vnc default"]',
    '  - ["sh", "-c", "rc-service vmctl-xorg start && rc-service vmctl-session start && rc-service vmctl-vnc start"]',
    '  - ["sh", "-c", "touch /var/lib/vmctl-ready"]',
    '',
  ].join('\n');
}

function userData(vm) {
  const profile = PROFILES[vm.profile];
  if (!profile) throw new Error(`unknown profile ${vm.profile}`);
  if (profile.kind === 'box') return boxUserData(vm);
  return profile.base === 'ubuntu' ? ubuntuUserData(vm) : alpineUserData(vm);
}

module.exports = { PROFILES, userData, hasScreen };
