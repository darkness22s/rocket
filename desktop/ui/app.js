// vmctl desktop UI. Talks to the local daemon's HTTP API and to the Tauri backend.
// Only the daemon and the three backend commands (ensure_daemon, api_token, install_skill)
// are used. There is no other network access.
(function () {
  'use strict';

  var T = window.__TAURI__.core;
  var $ = function (id) { return document.getElementById(id); };
  var all = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  var base = 'http://127.0.0.1:7878';
  var token = '';
  var vms = [];
  var selected = null;
  var phase = 'idle';           // 'idle' | 'connecting'
  var output = {};              // per-VM text shown in the terminal area
  var profile = 'docker';       // New VM dialog state
  var res = { cpus: 2, memoryMB: 2048 };
  var liveScreenVm = null;      // VM name the live screen is open for (screen.js)

  // ---------- helpers ----------

  // Writes text only when it changed. Re-assigning the same text rebuilds the text node, which drops
  // the user's selection and can move the scroll position of the terminal output.
  function setText(el, text) {
    if (el.textContent !== text) el.textContent = text;
  }

  function note(msg, isErr) {
    var n = $('notice');
    setText(n, msg || '');
    n.classList.toggle('err', !!isErr);
  }

  function textOf(result) {
    return (result.content || []).filter(function (c) { return c.type === 'text'; })
      .map(function (c) { return c.text; }).join('\n');
  }

  function current() {
    for (var i = 0; i < vms.length; i++) if (vms[i].name === selected) return vms[i];
    return null;
  }

  async function api(method, path, body) {
    var response = await fetch(base + path, {
      method: method,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    var data = {};
    try { data = await response.json(); } catch (e) { /* empty body */ }
    if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status));
    return data;
  }

  // ---------- rendering ----------

  // Row elements are kept per machine name and updated in place on every poll. Rebuilding them
  // would replay the row entrance animation (.settled .vm-row in index.html), which flickers.
  var rowEls = {};

  function makeRow(name) {
    var row = document.createElement('button');
    row.type = 'button';
    row.className = 'vm-row';
    row.addEventListener('click', function () {
      selected = name;
      renderList();
      renderMain();
    });
    var main = document.createElement('span');
    main.className = 'vm-main';
    var title = document.createElement('span');
    title.className = 'vm-title';
    var meta = document.createElement('span');
    meta.className = 'vm-meta';
    main.appendChild(title);
    main.appendChild(meta);
    row.appendChild(main);
    return { el: row, title: title, meta: meta };
  }

  function renderList() {
    var box = $('projs');
    var empty = box.querySelector('.side-empty');
    if (!vms.length) {
      Object.keys(rowEls).forEach(function (name) { rowEls[name].el.remove(); delete rowEls[name]; });
      if (!empty) {
        empty = document.createElement('p');
        empty.className = 'side-empty';
        empty.textContent = 'No machines yet.';
        box.appendChild(empty);
      }
      return;
    }
    if (empty) empty.remove();

    var seen = {};
    vms.forEach(function (vm, i) {
      var entry = rowEls[vm.name];
      if (!entry) {
        entry = makeRow(vm.name);
        rowEls[vm.name] = entry;
      }
      seen[vm.name] = true;
      entry.el.style.setProperty('--i', String(i));
      entry.el.className = 'vm-row' + (vm.name === selected ? ' on' : '');
      if (entry.title.textContent !== vm.name) entry.title.textContent = vm.name;
      var meta = vm.profile + ' · ' + (vm.running ? 'running' : 'stopped');
      if (entry.meta.textContent !== meta) entry.meta.textContent = meta;
      if (box.children[i] !== entry.el) box.insertBefore(entry.el, box.children[i] || null);
    });
    Object.keys(rowEls).forEach(function (name) {
      if (seen[name]) return;
      rowEls[name].el.remove();
      delete rowEls[name];
    });
  }

  function showScreen(id) {
    all('.scr').forEach(function (s) { s.classList.toggle('on', s.id === id); });
  }

  // Resource charts poll the daemon's stats for the selected machine (charts.js).
  function syncCharts(vm) {
    if (!window.VmCharts) return;
    if (!vm) return window.VmCharts.update(null);
    window.VmCharts.update(vm.name, vm.running, function () {
      return api('GET', '/vms/' + encodeURIComponent(vm.name) + '/stats');
    });
  }

  function renderMain() {
    var vm = current();
    var has = !!vm;
    syncLiveScreen(vm);
    syncCharts(vm);
    $('liveScreenBtn').hidden = !(has && vm.running && vm.profile === 'desktop');
    $('stopBtn').hidden = !(has && vm.running);
    $('rmBtn').hidden = !has;
    $('sshBtn').hidden = !has;
    $('cmdForm').hidden = !(has && vm.running);

    if (!has) {
      setText($('mainTitle'), 'No machine selected');
      setText($('deadTitle'), 'No machine yet');
      setText($('deadText'), 'Create one with New VM.');
      $('startBtn').hidden = true;
      showScreen('scrDead');
      return;
    }

    setText($('mainTitle'), vm.name);
    setText($('sshCmd'), vm.ssh);
    setText($('sshHint'), 'The key for this machine is stored in the vmctl data folder.');
    setText($('liveName'), vm.profile + ' · ' + vm.base + ' · ' + vm.cpus + ' vCPU · ' + vm.memoryMB + ' MB');
    setText($('liveUptime'), 'ssh port ' + vm.sshPort);

    if (phase === 'connecting') {
      showScreen('scrCon');
      return;
    }
    if (!vm.running) {
      setText($('deadTitle'), 'Machine is off');
      setText($('deadText'), 'Start it to open a live session.');
      $('startBtn').hidden = false;
      showScreen('scrDead');
      return;
    }
    showScreen('scrLive');
    $('shot').hidden = vm.profile !== 'desktop';
    setText($('out'), output[vm.name] || (vm.profile === 'desktop'
      ? 'Type a line below to type it into the desktop. Use Refresh to take a screenshot.'
      : 'Run a command below. Output appears here.'));
    if (vm.profile === 'desktop' && !$('shot').getAttribute('src')) showShot(vm.name);
  }

  // Last machine list rendered, as JSON. A poll that returns the same list leaves the view alone.
  var vmsJson = null;

  async function refresh() {
    var list;
    try {
      list = await api('GET', '/vms');
    } catch (e) {
      note(e.message, true);
      return;
    }
    var json = JSON.stringify(list);
    if (json === vmsJson) return;
    vmsJson = json;
    vms = list;
    if (selected && !vms.some(function (v) { return v.name === selected; })) selected = null;
    if (!selected && vms.length) selected = vms[0].name;
    renderList();
    renderMain();
  }

  async function showShot(name) {
    try {
      var r = await api('POST', '/vms/' + name + '/gui/call', { tool: 'get_desktop_state', args: {} });
      var img = (r.content || []).filter(function (c) { return c.type === 'image'; })[0];
      if (img) {
        $('shot').src = 'data:' + (img.mimeType || 'image/png') + ';base64,' + img.data;
        $('shot').hidden = false;
      }
    } catch (e) {
      note(e.message, true);
    }
  }

  function appendOut(name, text) {
    output[name] = ((output[name] || '') + text + '\n').slice(-20000);
    if (selected === name) $('out').textContent = output[name];
  }

  // ---------- actions ----------

  $('startBtn').addEventListener('click', async function () {
    var vm = current();
    if (!vm) return;
    phase = 'connecting';
    renderMain();
    note('Starting ' + vm.name + '...');
    try {
      await api('POST', '/vms/' + vm.name + '/start');
      await api('POST', '/vms/' + vm.name + '/wait?timeout=' + (vm.profile === 'desktop' ? 1800 : 900));
      note(vm.name + ' is ready.');
    } catch (e) {
      note(e.message, true);
    }
    phase = 'idle';
    await refresh();
  });

  $('stopBtn').addEventListener('click', async function () {
    var vm = current();
    if (!vm) return;
    note('Stopping ' + vm.name + '...');
    try {
      await api('POST', '/vms/' + vm.name + '/stop');
      note(vm.name + ' stopped.');
    } catch (e) {
      note(e.message, true);
    }
    await refresh();
  });

  $('rmBtn').addEventListener('click', async function () {
    var vm = current();
    if (!vm) return;
    if (!window.confirm('Remove ' + vm.name + '? Its disk and keys are deleted and cannot be recovered.')) return;
    note('Removing ' + vm.name + '...');
    try {
      await api('DELETE', '/vms/' + vm.name);
      delete output[vm.name];
      selected = null;
      note(vm.name + ' removed.');
    } catch (e) {
      note(e.message, true);
    }
    await refresh();
  });

  $('cmdForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    var vm = current();
    var text = $('cmdIn').value.trim();
    if (!vm || !text || !vm.running) return;
    $('cmdIn').value = '';

    if (vm.profile === 'desktop') {
      try {
        var st = await api('POST', '/vms/' + vm.name + '/gui/call', { tool: 'get_desktop_state', args: {} });
        var m = textOf(st).match(/pid=(\d+) window_id=(\d+)/);
        if (!m) throw new Error('no window found on the desktop');
        await api('POST', '/vms/' + vm.name + '/gui/call', {
          tool: 'type_text',
          args: { pid: Number(m[1]), window_id: Number(m[2]), text: text + '\n' },
        });
        appendOut(vm.name, '> typed into desktop: ' + text);
        await showShot(vm.name);
      } catch (err) {
        note(err.message, true);
      }
      return;
    }

    appendOut(vm.name, '$ ' + text);
    try {
      var r = await api('POST', '/vms/' + vm.name + '/exec', { command: text });
      appendOut(vm.name, (r.stdout || '') + (r.stderr || '') + '[exit ' + r.exitCode + ']');
    } catch (err) {
      appendOut(vm.name, 'error: ' + err.message);
    }
  });

  $('shotBtn').addEventListener('click', function () {
    var vm = current();
    if (vm && vm.running && vm.profile === 'desktop') showShot(vm.name);
  });

  // ---------- live screen (screen.js) ----------

  function stopLiveScreen() {
    if (window.VmScreen) window.VmScreen.close();
    $('vmScreen').hidden = true;
    $('term').hidden = false;
    liveScreenVm = null;
  }

  // Closes the live view when its machine is stopped, removed, or no longer selected.
  function syncLiveScreen(vm) {
    if ($('vmScreen').hidden) return;
    if (!vm || !vm.running || vm.name !== liveScreenVm) stopLiveScreen();
  }

  $('liveScreenBtn').addEventListener('click', async function () {
    var vm = current();
    if (!vm || !vm.running || vm.profile !== 'desktop') return;
    if (!$('vmScreen').hidden) { stopLiveScreen(); return; }
    if (!window.VmScreen) { note('The live screen module did not load.', true); return; }
    try {
      var info = await api('GET', '/vms/' + encodeURIComponent(vm.name) + '/screen-info');
      var wsUrl = base.replace(/^http/, 'ws') + '/vms/' + encodeURIComponent(vm.name) +
        '/screen?token=' + encodeURIComponent(token);
      $('term').hidden = true;
      $('vmScreen').hidden = false;
      liveScreenVm = vm.name;
      window.VmScreen.open($('vmScreen'), {
        wsUrl: wsUrl,
        password: info.vncPassword,
        onStatus: function (msg, isErr) { note(msg, isErr); },
      });
    } catch (e) {
      note(e.message || String(e), true);
    }
  });

  // ---------- New VM dialog ----------

  function setMk(open) {
    $('mkScrim').classList.toggle('on', open);
    $('mkScrim').setAttribute('aria-hidden', String(!open));
    if (open) { $('mkErr').textContent = ''; $('mkName').focus(); }
  }
  function mkErr(msg) { $('mkErr').textContent = msg || ''; }

  $('newVm').addEventListener('click', function () { setMk(true); });
  $('mkScrim').addEventListener('click', function (e) { if (e.target === $('mkScrim')) setMk(false); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') setMk(false); });

  // Dropdowns: one trigger opens its list; picking an option sets it and closes the list.
  function dropdown(ddId, onPick) {
    var dd = $(ddId);
    dd.querySelector('.mk-trig').addEventListener('click', function () {
      all('.mk-dd.open').forEach(function (o) { if (o !== dd) o.classList.remove('open'); });
      dd.classList.toggle('open');
    });
    all('.mk-opt', dd).forEach(function (opt) {
      opt.addEventListener('click', function () {
        all('.mk-opt', dd).forEach(function (o) { o.removeAttribute('data-on'); });
        opt.setAttribute('data-on', '');
        dd.classList.remove('open');
        onPick(opt);
      });
    });
  }

  dropdown('mkProfDd', function (opt) {
    profile = opt.dataset.profile;
    $('mkProfVal').textContent = opt.querySelector('span').textContent;
    if (profile === 'desktop' && res.memoryMB < 4096) {
      res = { cpus: 2, memoryMB: 4096 };
      $('mkResVal').textContent = '2 vCPU · 4 GB';
    }
  });
  dropdown('mkResDd', function (opt) {
    res = { cpus: Number(opt.dataset.cpu), memoryMB: Number(opt.dataset.mem) };
    $('mkResVal').textContent = opt.querySelector('span').textContent;
  });

  $('mkDone').addEventListener('click', async function () {
    var name = $('mkName').value.trim();
    if (!name) { mkErr('Give the machine a name.'); return; }
    var memory = profile === 'desktop' ? Math.max(res.memoryMB, 4096) : res.memoryMB;
    $('mkDone').disabled = true;
    mkErr('Creating ' + name + '. The first machine of each kind downloads its base image, which can take several minutes.');
    try {
      await api('POST', '/vms', { name: name, profile: profile, cpus: res.cpus, memoryMB: memory });
      selected = name;
      $('mkName').value = '';
      setMk(false);
      note('Created ' + name + '.');
    } catch (e) {
      mkErr(e.message);
    } finally {
      $('mkDone').disabled = false;
      await refresh();
    }
  });

  // ---------- theme, ssh popover, skills ----------

  $('themeTgl').addEventListener('click', function () {
    document.documentElement.classList.toggle('dark');
  });

  $('sshBtn').addEventListener('click', function () {
    var open = $('sshPop').classList.toggle('open');
    $('sshBtn').setAttribute('aria-expanded', String(open));
    $('sshPop').setAttribute('aria-hidden', String(!open));
  });
  $('sshCopy').addEventListener('click', function () {
    var text = $('sshCmd').textContent;
    if (navigator.clipboard) navigator.clipboard.writeText(text).catch(function () {});
    $('sshCopyTxt').textContent = 'Copied';
    setTimeout(function () { $('sshCopyTxt').textContent = 'Copy'; }, 1400);
  });

  $('skillsTab').addEventListener('click', function () {
    var panel = $('skPanel');
    var open = panel.hasAttribute('hidden');
    if (open) panel.removeAttribute('hidden'); else panel.setAttribute('hidden', '');
    $('skillsTab').setAttribute('aria-expanded', String(open));
  });
  all('.sk-opt').forEach(function (opt) {
    opt.addEventListener('click', function () {
      opt.setAttribute('aria-pressed', opt.getAttribute('aria-pressed') === 'true' ? 'false' : 'true');
    });
  });
  $('skInstall').addEventListener('click', async function () {
    var keys = all('.sk-opt[aria-pressed="true"]').map(function (o) { return o.dataset.key; });
    if (!keys.length) { $('skStatus').textContent = 'Pick at least one target.'; return; }
    $('skInstall').disabled = true;
    var lines = [];
    for (var i = 0; i < keys.length; i++) {
      try {
        var p = await T.invoke('install_skill', { target: keys[i] });
        lines.push('Installed: ' + p);
      } catch (e) {
        lines.push(keys[i] + ' failed: ' + e);
      }
    }
    $('skStatus').textContent = lines.join('\n');
    $('skInstall').disabled = false;
  });

  // ---------- boot ----------

  async function boot() {
    note('Starting the vmctl daemon...');
    try {
      await T.invoke('ensure_daemon');
      base = await T.invoke('api_base');
    } catch (e) {
      note(String(e), true);
      return;
    }
    for (var i = 0; i < 40 && !token; i++) {
      try { token = await T.invoke('api_token'); } catch (e) { await new Promise(function (r) { setTimeout(r, 500); }); }
    }
    if (!token) { note('Could not read the daemon token.', true); return; }
    note('');
    await refresh();
    setInterval(refresh, 4000);
  }

  boot();
})();
