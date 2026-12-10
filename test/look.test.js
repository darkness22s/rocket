'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { userData, pendingMigrations } = require('../src/seed');
const look = require('../src/look');
const { WALLPAPER_PNG_BASE64 } = require('../src/wallpaper');

test('look: the wallpaper PNG is a valid PNG of 1920x1080', () => {
  const png = Buffer.from(WALLPAPER_PNG_BASE64, 'base64');
  assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG');
  assert.equal(png.readUInt32BE(16), 1920, 'width');
  assert.equal(png.readUInt32BE(20), 1080, 'height');
});

test('look: desktop and box cloud-init carry the wallpaper and the four icons, with absolute Icon= paths', () => {
  for (const profile of ['desktop', 'box']) {
    const ud = userData({ name: 'vm1', profile, sshPublicKey: 'k', vncPassword: 'p' });
    assert.ok(ud.includes(`path: ${look.WALLPAPER_PATH}`), `${profile}: wallpaper file`);
    assert.ok(ud.includes(`encoding: b64`), `${profile}: wallpaper is base64`);
    for (const name of Object.keys(look.ICON_SVGS)) {
      assert.ok(ud.includes(`path: ${look.iconPath(name)}`), `${profile}: ${name} icon file`);
    }
  }
  const desktop = userData({ name: 'vm1', profile: 'desktop', sshPublicKey: 'k', vncPassword: 'p' });
  assert.ok(desktop.includes('Icon=/usr/share/icons/hicolor/scalable/apps/rocket-browser.svg'));
  assert.ok(desktop.includes('wallpaper_mode=fit'));
});

test('look: no launcher copies are made in ~/Desktop on new VMs', () => {
  for (const profile of ['desktop', 'box']) {
    const ud = userData({ name: 'vm1', profile, sshPublicKey: 'k', vncPassword: 'p' });
    assert.ok(!/cp \/usr\/share\/applications\/vmctl-\*\.desktop/.test(ud), `${profile}: box copy removed`);
    assert.ok(!ud.includes('$H/Desktop/$app.desktop'), `${profile}: desktop copy loop removed`);
  }
});

test('look: migration 1 removes ~/Desktop launchers, installs the look, and applies the wallpaper live', () => {
  for (const profile of ['desktop', 'box']) {
    const [m] = pendingMigrations(profile, 0);
    assert.ok(m, `${profile}: migration 1 is pending for an old VM`);
    const script = m.script; // pendingMigrations resolves the script text for the profile
    assert.ok(script.includes('rm -f "$H/Desktop/vmctl-browser.desktop"'), `${profile}: launcher removal`);
    assert.ok(script.includes(`${look.WALLPAPER_PATH}`), `${profile}: wallpaper install`);
    assert.ok(script.includes('pcmanfm --set-wallpaper=' + look.WALLPAPER_PATH + ' --wallpaper-mode=fit'), `${profile}: live apply`);
    assert.ok(script.includes('sha256sum -c'), `${profile}: checks before install`);
    assert.ok(!script.includes('>>'), `${profile}: never appends`);
  }
});
