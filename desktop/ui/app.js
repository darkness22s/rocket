// Rocket desktop UI. Talks to the local daemon's HTTP API and to the Tauri backend.
// Only the daemon and the backend commands (startup_status, api_token, api_base, install_skill, and the
// update_* commands and update://state event) are used. There is no other network access.
(function () {
  'use strict';

  var T = window.__TAURI__.core;
  var $ = function (id) { return document.getElementById(id); };
  var all = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  var base = 'http://127.0.0.1:7878';
  var token = '';
  var vms = [];
  var selected = null;
  var pending = {};             // machine name -> 'create' | 'start' | 'stop' | 'remove' while that action runs
  var lastErr = {};             // machine name -> text of its last failed action; cleared by the next success
  var shotBusy = {};            // machine name -> a desktop screenshot request is in flight
  var profile = 'docker';       // New VM dialog state
  var res = { cpus: 2, memoryMB: 2048 };
  var liveScreenVm = null;      // VM name the live screen is open for (screen.js)
  var pollFailed = false;       // the last GET /vms failed (daemon unreachable)
  var uploading = {};           // machine name -> a file upload to it is in flight

  // ---------- helpers ----------

  // Every DOM write below goes through these guards. Writing the same value again still replaces
  // the node or restarts work, which shows up on screen as flicker and drops the user's selection.
  function setText(el, text) {
    if (el.textContent !== text) el.textContent = text;
  }
  function setHidden(el, hidden) {
    if (el.hidden !== hidden) el.hidden = hidden;
  }
  function setClass(el, cls) {
    if (el.className !== cls) el.className = cls;
  }

  function note(msg, isErr) {
    var n = $('notice');
    setText(n, msg || '');
    n.classList.toggle('err', !!isErr);
  }

  function current() {
    for (var i = 0; i < vms.length; i++) if (vms[i].name === selected) return vms[i];
    return null;
  }

  async function api(method, path, body) {
    var response = await fetch(base + path, {
      method: method,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, 'x-rocket-source': 'ui' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    var data = {};
    try { data = await response.json(); } catch (e) { /* empty body */ }
    if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status));
    return data;
  }

  // ---------- machine state ----------

  // The daemon reports only "running" (its QEMU process is alive). The UI adds the rest:
  // a pending action means starting, stopping or removing; a stopped machine whose last action failed is failed.
  var ACTION_STATE = { create: 'starting', start: 'starting', stop: 'stopping', remove: 'removing' };

  function stateOf(vm) {
    if (pending[vm.name]) return ACTION_STATE[pending[vm.name]];
    if (vm.running) return 'running';
    return lastErr[vm.name] ? 'failed' : 'stopped';
  }

  // ---------- rendering ----------

  // Row elements are kept per machine name and updated in place. Each row remembers the signature it
  // was last drawn with, so a poll that changes nothing writes nothing to the DOM.
  var rowEls = {};

  function makeRow(name) {
    var row = document.createElement('button');
    row.type = 'button';
    row.className = 'vm-row';
    row.addEventListener('click', function () {
      selected = name;
      showDetail(true);
      render();
    });
    var main = document.createElement('span');
    main.className = 'vm-main';
    var title = document.createElement('span');
    title.className = 'vm-title';
    var meta = document.createElement('span');
    meta.className = 'vm-meta';
    var state = document.createElement('span');
    var profileTxt = document.createElement('span');
    meta.appendChild(state);
    meta.appendChild(profileTxt);
    main.appendChild(title);
    main.appendChild(meta);
    row.appendChild(main);
    // Warning dot: a guest migration failed on the last start (see guestUpdateError in the daemon).
    var warn = document.createElement('span');
    warn.className = 'vm-warn';
    warn.hidden = true;
    row.appendChild(warn);
    return { el: row, title: title, state: state, profile: profileTxt, warn: warn, sig: '' };
  }

  function renderList() {
    var box = $('projs');
    var empty = box.querySelector('.side-empty');
    if (!vms.length) {
      Object.keys(rowEls).forEach(function (name) { rowEls[name].el.remove(); delete rowEls[name]; });
      if (!empty) {
        empty = document.createElement('p');
        empty.className = 'side-empty';
        empty.textContent = 'No machines yet. Use New VM below.';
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
      var state = stateOf(vm);
      var on = vm.name === selected;
      var warned = !!vm.guestUpdateError;
      var sig = [state, vm.profile, on ? 1 : 0, i, warned ? 1 : 0].join('|');
      if (entry.sig !== sig) {
        entry.sig = sig;
        entry.el.style.setProperty('--i', String(i));
        setClass(entry.el, 'vm-row' + (on ? ' on' : ''));
        setText(entry.title, vm.name);
        setClass(entry.state, 'vm-state st-' + state);
        setText(entry.state, state);
        setText(entry.profile, vm.profile);
        entry.warn.hidden = !warned;
        entry.warn.title = warned ? 'Guest update failed: ' + vm.guestUpdateError : '';
      }
      if (box.children[i] !== entry.el) box.insertBefore(entry.el, box.children[i] || null);
    });
    Object.keys(rowEls).forEach(function (name) {
      if (seen[name]) return;
      rowEls[name].el.remove();
      delete rowEls[name];
    });
  }

  function showScreen(id) {
    all('.scr').forEach(function (s) {
      var on = s.id === id;
      if (s.classList.contains('on') !== on) s.classList.toggle('on', on);
    });
  }

  // Narrow windows show one pane at a time: the machine list, or the selected machine with a Back button.
  function showDetail(on) {
    $('shell').classList.toggle('show-detail', !!on);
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

    var busy = has && !!pending[vm.name];
    setHidden($('uploadBtn'), !(has && vm.running));
    $('uploadBtn').disabled = has && !!uploading[vm.name];
    setHidden($('liveScreenBtn'), !(has && vm.running && vm.screen));
    setHidden($('stopBtn'), !(has && vm.running));
    setHidden($('rmBtn'), !has);
    setHidden($('sshBtn'), !has);
    $('stopBtn').disabled = busy;
    $('rmBtn').disabled = busy;
    $('startBtn').disabled = busy;

    if (!has) {
      setText($('mainTitle'), 'No machine selected');
      setHidden($('mainState'), true);
      setText($('deadTitle'), 'No machine yet');
      setText($('deadText'), 'Create one with New VM.');
      setClass($('deadText'), '');
      setHidden($('startBtn'), true);
      showScreen('scrDead');
      return;
    }

    var st = stateOf(vm);
    setText($('mainTitle'), vm.name);
    setClass($('mainState'), 'vm-state st-' + st);
    setText($('mainState'), st);
    setHidden($('mainState'), false);
    setText($('sshCmd'), vm.ssh);
    setText($('sshHint'), 'The key for this machine is stored in the Rocket data folder.');
    setText($('liveName'), vm.profile + ' · ' + vm.base + ' · ' + vm.cpus + ' vCPU · ' + vm.memoryMB + ' MB');
    setText($('liveUptime'), 'ssh port ' + vm.sshPort);

    if (st === 'starting') {
      setText($('conText'), 'Starting ' + vm.name + '. The first start can take several minutes.');
      showScreen('scrCon');
      return;
    }
    if (!vm.running) {
      if (st === 'failed') {
        setText($('deadTitle'), 'Last action failed');
        setText($('deadText'), lastErr[vm.name]);
        setClass($('deadText'), 'err');
      } else {
        setText($('deadTitle'), 'Machine is off');
        setText($('deadText'), 'Start it to open a live session.');
        setClass($('deadText'), '');
      }
      setHidden($('startBtn'), false);
      showScreen('scrDead');
      return;
    }
    showScreen('scrLive');
    setHidden($('shot'), vm.profile !== 'desktop');
    if (vm.profile === 'desktop' && !$('shot').getAttribute('src')) showShot(vm.name);
  }

  function render() {
    renderList();
    renderMain();
  }

  // Last machine list fetched, as JSON. A poll that returns the same list leaves the view alone.
  var vmsJson = null;

  // Takes a machine list (from the startup load or a poll) and redraws only if it changed.
  function applyList(list) {
    var json = JSON.stringify(list);
    if (json === vmsJson) return;
    vmsJson = json;
    vms = list;
    if (selected && !vms.some(function (v) { return v.name === selected; })) selected = null;
    if (!selected && vms.length) selected = vms[0].name;
    render();
  }

  async function refresh() {
    var list;
    try {
      // The token is normally set at boot. If the daemon was still starting then, it is read here.
      if (!token) token = await T.invoke('api_token');
      list = await api('GET', '/vms');
    } catch (e) {
      if (!pollFailed) note('Lost contact with the rocket daemon: ' + e.message, true);
      pollFailed = true;
      return;
    }
    if (pollFailed) {
      pollFailed = false;
      note('');
    }
    applyList(list);
  }

  async function showShot(name) {
    if (shotBusy[name]) return;
    shotBusy[name] = true;
    try {
      var r = await api('POST', '/vms/' + name + '/gui/call', { tool: 'get_desktop_state', args: {} });
      var img = (r.content || []).filter(function (c) { return c.type === 'image'; })[0];
      if (img) {
        $('shot').src = 'data:' + (img.mimeType || 'image/png') + ';base64,' + img.data;
        setHidden($('shot'), false);
      }
    } catch (e) {
      note('Screenshot failed: ' + e.message, true);
    } finally {
      shotBusy[name] = false;
    }
  }

  // ---------- actions ----------

  // Runs one machine action. While it runs the machine shows the matching state and its buttons are off.
  // The status line gets the start message, then the done message or "<failLabel>: <error>".
  async function runAction(name, kind, startMsg, doneMsg, failLabel, work) {
    pending[name] = kind;
    note(startMsg);
    render();
    try {
      await work();
      delete lastErr[name];
      note(doneMsg);
    } catch (e) {
      var msg = failLabel + ': ' + (e.message || String(e));
      lastErr[name] = msg;
      note(msg, true);
    } finally {
      delete pending[name];
      await refresh();
      render();
    }
  }

  function startWork(name, prof) {
    return async function () {
      await api('POST', '/vms/' + name + '/start');
      await api('POST', '/vms/' + name + '/wait?timeout=' + (prof === 'desktop' ? 1800 : 900));
    };
  }

  $('startBtn').addEventListener('click', function () {
    var vm = current();
    if (!vm || pending[vm.name]) return;
    runAction(vm.name, 'start', 'Starting ' + vm.name + '. The first start can take several minutes.',
      vm.name + ' is ready.', 'Start failed', startWork(vm.name, vm.profile));
  });

  $('stopBtn').addEventListener('click', function () {
    var vm = current();
    if (!vm || pending[vm.name]) return;
    runAction(vm.name, 'stop', 'Stopping ' + vm.name + '...', vm.name + ' stopped.', 'Stop failed', async function () {
      await api('POST', '/vms/' + vm.name + '/stop');
    });
  });

  $('rmBtn').addEventListener('click', function () {
    var vm = current();
    if (!vm || pending[vm.name]) return;
    if (!window.confirm('Remove ' + vm.name + '? Its disk and keys are deleted and cannot be recovered.')) return;
    runAction(vm.name, 'remove', 'Removing ' + vm.name + '...', vm.name + ' removed.', 'Remove failed', async function () {
      await api('DELETE', '/vms/' + vm.name);
      selected = null;
      showDetail(false);
    });
  });

  $('backBtn').addEventListener('click', function () {
    showDetail(false);
    render();
  });

  $('shotBtn').addEventListener('click', function () {
    var vm = current();
    if (vm && vm.running && vm.profile === 'desktop') showShot(vm.name);
  });

  // ---------- file upload ----------

  // The picked file is the raw request body. The daemon streams it into the machine's home folder
  // and answers with the path it wrote.
  async function uploadFile(name, file) {
    var url = base + '/vms/' + encodeURIComponent(name) + '/files?to=' + encodeURIComponent('~/') +
      '&name=' + encodeURIComponent(file.name);
    var response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', authorization: 'Bearer ' + token },
      body: file,
    });
    var data = {};
    try { data = await response.json(); } catch (e) { /* empty body */ }
    if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status));
    return data;
  }

  $('uploadBtn').addEventListener('click', function () {
    var vm = current();
    if (!vm || !vm.running || uploading[vm.name]) return;
    $('uploadInput').value = '';
    $('uploadInput').dataset.vm = vm.name;
    $('uploadInput').click();
  });

  $('uploadInput').addEventListener('change', async function () {
    var input = $('uploadInput');
    var file = input.files && input.files[0];
    var name = input.dataset.vm;
    if (!file || !name || uploading[name]) return;
    uploading[name] = true;
    note('Uploading ' + file.name + ' to ' + name + '...');
    render();
    try {
      var r = await uploadFile(name, file);
      note('Uploaded ' + file.name + ' to ' + r.remotePath + ' on ' + name + '.');
    } catch (e) {
      note('Upload failed: ' + (e.message || String(e)), true);
    } finally {
      delete uploading[name];
      render();
    }
  });

  // ---------- live screen (screen.js) ----------

  function stopLiveScreen() {
    if (window.VmScreen) window.VmScreen.close();
    setHidden($('vmScreen'), true);
    liveScreenVm = null;
  }

  // Closes the live view when its machine is stopped, removed, or no longer selected.
  function syncLiveScreen(vm) {
    if ($('vmScreen').hidden) return;
    if (!vm || !vm.running || vm.name !== liveScreenVm) stopLiveScreen();
  }

  $('liveScreenBtn').addEventListener('click', async function () {
    var vm = current();
    if (!vm || !vm.running || !vm.screen) return;
    if (!$('vmScreen').hidden) { stopLiveScreen(); return; }
    if (!window.VmScreen) { note('The live screen module did not load.', true); return; }
    try {
      var info = await api('GET', '/vms/' + encodeURIComponent(vm.name) + '/screen-info');
      var wsUrl = base.replace(/^http/, 'ws') + '/vms/' + encodeURIComponent(vm.name) +
        '/screen?token=' + encodeURIComponent(token);
      setHidden($('vmScreen'), false);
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
    if (pending[name]) { mkErr(name + ' is already being changed.'); return; }
    var prof = profile;
    var memory = prof === 'desktop' ? Math.max(res.memoryMB, 4096) : res.memoryMB;
    $('mkDone').disabled = true;
    mkErr('');
    note('Creating ' + name + '. The first machine of each kind downloads its base image, which can take several minutes.');
    try {
      await api('POST', '/vms', { name: name, profile: prof, cpus: res.cpus, memoryMB: memory });
    } catch (e) {
      $('mkDone').disabled = false;
      mkErr(e.message);
      note('Create failed: ' + e.message, true);
      return;
    }
    // The machine exists and was started by the create call. Close the dialog now, then wait for it to be ready.
    selected = name;
    showDetail(true);
    $('mkName').value = '';
    setMk(false);
    $('mkDone').disabled = false;
    await refresh();
    await runAction(name, 'start', 'Created ' + name + '. Waiting for it to be ready...',
      name + ' is ready.', 'Not ready', startWait(name, prof));
  });

  function startWait(name, prof) {
    return async function () {
      await api('POST', '/vms/' + name + '/wait?timeout=' + (prof === 'desktop' ? 1800 : 900));
    };
  }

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

  // ---------- app update icon (next to Skills) ----------
  // The backend (update.rs) sends update://state. States: idle (hidden), downloading (ring with progress),
  // ready (click restarts to update), error (red dot; click retries). The label shows on hover (title).

  var RING_LEN = 62.83; // 2 * pi * 10, the ring's radius in the SVG

  function renderUpdate(v) {
    var tab = $('updateTab');
    var st = v && v.state;
    if (!st || st === 'idle') { tab.hidden = true; tab.dataset.state = ''; return; }
    tab.hidden = false;
    tab.dataset.state = st;
    var tip;
    if (st === 'downloading') {
      var p = Math.max(0, Math.min(100, v.percent || 0));
      tab.querySelector('.ut-ring').style.strokeDashoffset = String(RING_LEN * (1 - p / 100));
      tip = 'Downloading update ' + p + '%';
    } else if (st === 'ready') {
      tip = 'Restart to update';
    } else {
      tip = 'Update failed. Click to retry';
    }
    tab.title = tip;
    tab.setAttribute('aria-label', tip);
  }

  $('updateTab').addEventListener('click', async function () {
    var st = $('updateTab').dataset.state;
    try {
      if (st === 'ready') await T.invoke('update_restart');
      else if (st === 'error') await T.invoke('update_retry');
    } catch (e) {
      $('updateTab').title = String(e);
    }
  });

  // ---------- boot ----------

  // The splash shows while the backend starts the daemon and loads the machine list (see startup_status).
  // It gives up after STARTUP_LIMIT_MS. The main UI then shows its normal error state and keeps polling.
  var STARTUP_LIMIT_MS = 20000;

  async function waitForStartup() {
    var began = Date.now();
    for (;;) {
      var st;
      try {
        st = JSON.parse(await T.invoke('startup_status'));
      } catch (e) {
        st = { done: true, error: String(e) };
      }
      if (st.done || Date.now() - began >= STARTUP_LIMIT_MS) return st;
      await new Promise(function (r) { setTimeout(r, 150); });
    }
  }

  async function boot() {
    window.__TAURI__.event.listen('update://state', function (e) { renderUpdate(e.payload); });
    T.invoke('update_state').then(renderUpdate, function () {});
    var st = await waitForStartup();
    if (st.done && st.error) {
      document.body.classList.remove('booting');
      note(st.error, true);
      return;
    }
    if (st.done && st.token && Array.isArray(st.vms)) {
      // The daemon is up and the list is already loaded in the backend. Draw it before the splash lifts.
      token = st.token;
      applyList(st.vms);
      document.body.classList.remove('booting');
    } else {
      // Timed out: show the main UI now. refresh() reads the token and reports any failure as an error note.
      document.body.classList.remove('booting');
      await refresh();
    }
    setInterval(refresh, 4000);
  }

  // ---------- window controls ----------
  // The window has no native title bar, so the caption buttons call the Tauri window API.
  // Close uses the same close request as the native X, so the exit handler in main.rs still stops the daemon.
  function wireTitlebar() {
    var win = window.__TAURI__.window.getCurrentWindow();
    var controls = document.querySelector('.tb-controls');
    var maxBtn = $('winMax');

    // The glyph and label follow the window state: a maximized window shows restore.
    function syncMax() {
      win.isMaximized().then(function (m) {
        controls.classList.toggle('is-max', m);
        maxBtn.setAttribute('aria-label', m ? 'Restore' : 'Maximize');
        maxBtn.title = m ? 'Restore' : 'Maximize';
      }, function () {});
    }

    $('winMin').addEventListener('click', function () { win.minimize(); });
    maxBtn.addEventListener('click', function () { win.toggleMaximize().then(syncMax, syncMax); });
    $('winClose').addEventListener('click', function () { win.close(); });
    win.onResized(syncMax).catch(function () {});
    syncMax();

    // With no bar to grab, the header areas drag the window. Presses on controls are left alone.
    var NO_DRAG = 'button, a, input, .ssh-pop';
    ['.side-head', '.main-head'].forEach(function (sel) {
      var area = document.querySelector(sel);
      if (!area) return;
      area.addEventListener('mousedown', function (e) {
        if (e.button !== 0 || e.target.closest(NO_DRAG)) return;
        win.startDragging().catch(function () {});
      });
      area.addEventListener('dblclick', function (e) {
        if (e.target.closest(NO_DRAG)) return;
        win.toggleMaximize().then(syncMax, syncMax);
      });
    });
  }

  wireTitlebar();
  boot();
})();
