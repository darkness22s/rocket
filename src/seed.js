'use strict';
// cloud-init user-data for each profile. Served over HTTP to the guest on first boot.
//
//   docker  - Alpine base (tiny, headless). Access as user "alpine".
//   android - Alpine base plus JDK 17 for headless builds. Access as user "alpine".
//   desktop - Ubuntu base with a real X display, AT-SPI accessibility, Docker and CUA Driver,
//             so agents can drive real GUI apps. Access as user "ubuntu".
//   box     - Minimal Alpine: sshd and sudo only, no Docker, no GUI. Small enough that one host
//             runs up to 10 at once (see the memory budget in vm.js). Access as user "alpine".

const ALPINE_COMMON = ['openssh', 'sudo', 'docker', 'docker-cli-compose', 'git', 'curl', 'bash'];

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
  },
  box: {
    kind: 'box', // lightweight: no Docker, no GUI, small defaults, counted against the host budget
    base: 'alpine',
    user: 'alpine',
    description: 'Minimal Alpine box: sshd and sudo only (no Docker, no GUI). 1 vCPU, 512 MB RAM by default',
    cpus: 1,
    memoryMB: 512,
    diskGB: 5,
    packages: ['openssh', 'sudo'],
  },
};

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

// Box: same access model as the docker profile, but no Docker and no addgroup. Ready as soon as sshd is up.
function boxUserData({ name, sshPublicKey }) {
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
    'runcmd:',
    `  - ["sh", "-c", "apk update && apk add --no-cache ${PROFILES.box.packages.join(' ')}"]`,
    '  - ["rc-update", "add", "sshd", "default"]',
    '  - ["rc-service", "sshd", "restart"]',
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

module.exports = { PROFILES, userData };
