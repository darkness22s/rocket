'use strict';
// Rocket VM look, part A: the wallpaper, the monochrome flat app icons, and the ~/Desktop cleanup.
// Used by seed.js (cloud-init for new VMs) and by the guest migration (see MIGRATIONS in seed.js).
// This file must not require seed.js: seed.js requires it.

const { WALLPAPER_PNG_BASE64 } = require('./wallpaper');

const WALLPAPER_PATH = '/usr/share/backgrounds/rocket/wallpaper.png';
const ICON_DIR = '/usr/share/icons/hicolor/scalable/apps';

// Monochrome flat icons, white on the dark taskbar. 24x24 viewBox.
const ICON_SVGS = {
  'rocket-apps': '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">'
    + '<g fill="#FFFFFF"><rect x="3" y="3" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="2"/>'
    + '<rect x="3" y="13.5" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2"/></g></svg>\n',
  'rocket-browser': '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">'
    + '<g fill="none" stroke="#FFFFFF" stroke-width="2"><circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/>'
    + '<path d="M3 12h18"/></g></svg>\n',
  'rocket-terminal': '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">'
    + '<g fill="none" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
    + '<rect x="2.5" y="3.5" width="19" height="17" rx="2.5"/><path d="M6.5 9.5l3 2.5-3 2.5"/><path d="M12.5 15.5h5"/></g></svg>\n',
  'rocket-files': '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">'
    + '<path fill="#FFFFFF" d="M2.5 6.5A2 2 0 0 1 4.5 4.5H9.8L11.8 6.8H19.5A2 2 0 0 1 21.5 8.8V17.5A2 2 0 0 1 19.5 19.5H4.5A2 2 0 0 1 2.5 17.5Z"/></svg>\n',
};

function iconPath(name) {
  return `${ICON_DIR}/${name}.svg`;
}

// pcmanfm draws the desktop: the wallpaper (fit to the screen, any size) and no desktop icons.
const PCMANFM_DESKTOP_ITEMS = `[*]
wallpaper_mode=fit
wallpaper_common=1
wallpaper=${WALLPAPER_PATH}
desktop_bg=#0A0A0A
desktop_fg=#ffffff
desktop_shadow=#000000
desktop_font=Sans 11
show_wm_menu=0
sort=name;ascending;
show_documents=0
show_trash=0
show_mounts=0
`;

// The taskbar launchers. Their copies in ~/Desktop are removed (Q30): the apps stay on the taskbar.
const DESKTOP_LAUNCHER_FILES = ['vmctl-apps.desktop', 'vmctl-browser.desktop', 'vmctl-terminal.desktop', 'vmctl-files.desktop'];

// Cloud-init write_files entries for the look: [{ path, permissions, encoding?, content }].
// The PNG is base64 (cloud-init encoding: b64); the icons are plain text.
function wallpaperWriteFiles() {
  return [
    { path: WALLPAPER_PATH, permissions: '0644', encoding: 'b64', content: WALLPAPER_PNG_BASE64 },
  ];
}

function iconWriteFiles() {
  return Object.keys(ICON_SVGS).map((name) => ({ path: iconPath(name), permissions: '0644', content: ICON_SVGS[name] }));
}

// Shell for the guest migration. Writes whole files with install (never appends), so a re-run is harmless.
// `user` is the login user that owns the session, `home` its home folder, `desktopFiles` the rewritten
// .desktop files as [{ path, content }]. The live apply is best effort: pcmanfm reads the config on start anyway.
function lookShell({ user, home, desktopFiles = [] }) {
  const lines = [];
  const writeFile = (target, content, mode) => {
    const tmp = `$(mktemp)`;
    lines.push(`t=${tmp}`);
    lines.push(`cat > "$t" <<'ROCKET_EOF'`);
    lines.push(content.replace(/\n$/, ''));
    lines.push('ROCKET_EOF');
    lines.push(`install -D -m ${mode} "$t" ${target}`);
    lines.push('rm -f "$t"');
  };
  const writePng = (target, b64) => {
    lines.push('t=$(mktemp)');
    lines.push(`printf '%s' '${b64}' | base64 -d > "$t"`);
    lines.push(`install -D -m 0644 "$t" ${target}`);
    lines.push('rm -f "$t"');
  };

  lines.push('set -eu');
  writePng(WALLPAPER_PATH, WALLPAPER_PNG_BASE64);
  for (const name of Object.keys(ICON_SVGS)) writeFile(iconPath(name), ICON_SVGS[name], '0644');
  writeFile(`${home}/.config/pcmanfm/default/desktop-items-0.conf`, PCMANFM_DESKTOP_ITEMS, '0644');
  for (const f of desktopFiles) writeFile(f.path, f.content, '0644');
  for (const f of DESKTOP_LAUNCHER_FILES) lines.push(`rm -f "${home}/Desktop/${f}"`);
  lines.push(`chown -R ${user}:${user} "${home}/.config/pcmanfm" "${home}/Desktop" 2>/dev/null || true`);
  lines.push(`sudo -u ${user} env DISPLAY=:0 pcmanfm --set-wallpaper=${WALLPAPER_PATH} --wallpaper-mode=fit >/dev/null 2>&1 || true`);
  return lines.join('\n') + '\n';
}

module.exports = {
  WALLPAPER_PATH, ICON_DIR, ICON_SVGS, PCMANFM_DESKTOP_ITEMS, DESKTOP_LAUNCHER_FILES,
  iconPath, wallpaperWriteFiles, iconWriteFiles, lookShell,
};
