// Rocket desktop UI. Talks to the local daemon's HTTP API and to the Tauri backend.
// Only the daemon and the backend commands (startup_status, api_token, install_skill, and the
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
  var pending = {};      // machine name -> 'create' | 'start' | 'stop' | 'remove' while that action runs
  var lastErr = {};      // machine name -> text of its last failed action; cleared by the next success
  var warnSeen = {};     // machine name -> guest update error the user dismissed
  var startedAt = {};    // machine name -> time the current start began (elapsed time)
  var uploading = {};    // machine name -> { file, pct } while an upload runs
  var uploads = {};      // machine name -> the last five uploads [{ name, remotePath }]
  var recording = {};    // machine name -> { out, startedAt } while the daemon records
  var lastRec = {};      // machine name -> path of the last finished recording
  var shotBusy = {};     // machine name -> a desktop screenshot request is in flight
  var shotFor = null;    // machine the shown screenshot belongs to
  var liveScreenVm = null; // machine name the live view is open for (screen.js)
  var dataDir = null;    // daemon data folder, from GET /health (default recording folder)
  var pollFailed = false; // the last GET /vms failed (daemon unreachable)
  var downMsg = '';
  var profile = 'docker';   // New machine dialog state
  var res = { cpus: 2, memoryMB: 2048 };
  var stack = [];           // open layers, top last. Esc closes only the top one.

  // ---------- helpers ----------

  // Every DOM write goes through these guards. Writing the same value again still replaces
  // the node or restarts work, which shows up on screen as flicker.
  function setText(el, text) {
    if (el.textContent !== text) el.textContent = text;
  }
  function setHidden(el, hidden) {
    if (el.hidden !== hidden) el.hidden = hidden;
  }
  function setClass(el, cls) {
    if (el.className !== cls) el.className = cls;
  }

  // Result messages. Errors go to the alert strip of their machine instead (see alertFor).
  function toast(msg, isErr) {
    var box = $('toasts');
    var t = document.createElement('div');
    t.className = 'toast' + (isErr ? ' err' : '');
    t.textContent = msg;
    box.appendChild(t);
    setTimeout(function () { t.remove(); }, isErr ? 6000 : 3500);
  }

  function current() {
    for (var i = 0; i < vms.length; i++) if (vms[i].name === selected) return vms[i];
    return null;
  }

  function enc(name) { return encodeURIComponent(name); }

  // Joins a folder and parts with the folder's own separator (Windows paths use backslashes).
  function joinPath(dir, parts) {
    var sep = /\\/.test(dir) ? '\\' : '/';
    return dir.replace(/[\\/]+$/, '') + sep + parts.join(sep);
  }

  function clock(ms) {
    var s = Math.floor(ms / 1000);
    var m = Math.floor(s / 60);
    s = s % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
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

  // Busy state on a button: a spinner and no clicks while its action runs.
  function setBtn(btn, label, busy) {
    var sig = label + '|' + (busy ? 1 : 0);
    if (btn.dataset.sig === sig) return;
    btn.dataset.sig = sig;
    btn.disabled = !!busy;
    btn.classList.toggle('busy', !!busy);
    btn.textContent = '';
    if (busy) {
      var sp = document.createElement('span');
      sp.className = 'spin';
      sp.setAttribute('aria-hidden', 'true');
      btn.appendChild(sp);
    }
    btn.appendChild(document.createTextNode(label));
  }

  // ---------- layers (modal dialogs and popovers). Esc closes only the top one. ----------

  function openLayer(id, close) {
    stack = stack.filter(function (l) { return l.id !== id; });
    stack.push({ id: id, close: close });
  }
  function dropLayer(id) {
    stack = stack.filter(function (l) { return l.id !== id; });
  }

  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || !stack.length) return;
    var top = stack.pop();
    top.close();
    e.preventDefault();
  });

  // ---------- machine state ----------

  // The daemon reports only "running" (its QEMU process is alive). The UI adds the rest:
  // a pending action means starting, stopping or removing; a stopped machine whose last action failed is failed.
  var ACTION_STATE = { create: 'starting', start: 'starting', stop: 'stopping', remove: 'removing' };

  function stateOf(vm) {
    if (pending[vm.name]) return ACTION_STATE[pending[vm.name]];
    if (vm.running) return 'running';
    return lastErr[vm.name] ? 'failed' : 'stopped';
  }

  function specOf(vm) {
    var parts = [vm.profile, vm.base];
    if (vm.cpus) parts.push(vm.cpus + ' vCPU');
    if (vm.memoryMB) parts.push(vm.memoryMB + ' MB');
    parts.push(vm.sshPort ? 'ssh port ' + vm.sshPort : 'cloud box');
    return parts.join(' · ');
  }

  // ---------- machine list ----------

  // Rows are kept per machine name and updated in place. Each row remembers the signature it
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
    var empty = box.querySelector('.rail-empty');
    if (!vms.length) {
      Object.keys(rowEls).forEach(function (name) { rowEls[name].el.remove(); delete rowEls[name]; });
      if (!empty) {
        empty = document.createElement('p');
        empty.className = 'rail-empty';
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
      var state = stateOf(vm);
      var on = vm.name === selected;
      var warned = !!vm.guestUpdateError;
      var sig = [state, vm.profile, on ? 1 : 0, i, warned ? 1 : 0].join('|');
      if (entry.sig !== sig) {
        entry.sig = sig;
        setClass(entry.el, 'vm-row' + (on ? ' on' : ''));
        if (on) entry.el.setAttribute('aria-current', 'true'); else entry.el.removeAttribute('aria-current');
        setText(entry.title, vm.name);
        setClass(entry.state, 'badge st-' + state);
        setText(entry.state, state);
        setText(entry.profile, vm.profile);
        entry.warn.hidden = !warned;
        entry.warn.title = warned ? 'Guest update failed: ' + vm.guestUpdateError : '';
        entry.warn.setAttribute('aria-label', warned ? 'Guest update failed' : '');
      }
      if (box.children[i] !== entry.el) box.insertBefore(entry.el, box.children[i] || null);
    });
    Object.keys(rowEls).forEach(function (name) {
      if (seen[name]) return;
      rowEls[name].el.remove();
      delete rowEls[name];
    });
  }

  // Narrow windows show one pane at a time: the machine list, or the selected machine with a Back button.
  function showDetail(on) {
    $('shell').classList.toggle('show-detail', !!on);
  }

  // ---------- main view ----------

  // Resource charts poll the daemon's stats for the selected machine (charts.js).
  function syncCharts(vm) {
    if (!window.VmCharts) return;
    if (!vm) return window.VmCharts.update(null);
    window.VmCharts.update(vm.name, vm.running, function () {
      return api('GET', '/vms/' + enc(vm.name) + '/stats');
    });
  }

  // Closes the live view when its machine is stopped, removed, or no longer selected.
  function syncLiveScreen(vm) {
    if ($('vmScreen').hidden) return;
    if (!vm || !vm.running || vm.name !== liveScreenVm) stopLiveScreen();
  }

  function stopLiveScreen() {
    if (window.VmScreen) window.VmScreen.close();
    setHidden($('vmScreen'), true);
    liveScreenVm = null;
  }

  function showShot(name) {
    if (shotBusy[name]) return;
    shotBusy[name] = true;
    return api('POST', '/vms/' + enc(name) + '/gui/call', { tool: 'get_desktop_state', args: {} })
      .then(function (r) {
        var img = (r.content || []).filter(function (c) { return c.type === 'image'; })[0];
        if (img && shotFor === name) {
          $('shot').src = 'data:' + (img.mimeType || 'image/png') + ';base64,' + img.data;
        }
      })
      .catch(function (e) {
        lastErr[name] = 'Screenshot failed: ' + e.message;
        render();
      })
      .finally(function () { shotBusy[name] = false; });
  }

  // The screen panel shows one of: starting, failed, off, live (desktop and box), or headless (ssh).
  function renderScreen(vm, st) {
    var target;
    if (st === 'starting' || st === 'stopping' || st === 'removing') target = 'scrStart';
    else if (st === 'failed') target = 'scrFail';
    else if (!vm.running) target = 'scrOff';
    else if (vm.screen) target = 'scrLive';
    else target = 'scrHeadless';
    all('#scrBox > .scr').forEach(function (s) { setHidden(s, s.id !== target); });

    if (target === 'scrStart') {
      var verb = st === 'starting' ? 'Starting ' : st === 'stopping' ? 'Stopping ' : 'Removing ';
      setText($('startTitle'), verb + vm.name);
      var began = startedAt[vm.name];
      setText($('startElapsed'), began ? 'Elapsed ' + clock(Date.now() - began) : '');
      setText($('startHint'), st === 'starting' ? 'The first start can take several minutes.' : '');
    } else if (target === 'scrFail') {
      setText($('failText'), lastErr[vm.name] || '');
    } else if (target === 'scrHeadless') {
      setText($('sshCmd'), vm.ssh || '');
      $('sshCopy').disabled = !vm.ssh;
    } else if (target === 'scrLive') {
      renderLive(vm);
    }
  }

  function renderLive(vm) {
    var isDesktop = vm.profile === 'desktop';
    var live = !$('vmScreen').hidden && liveScreenVm === vm.name;
    setText($('liveName'), vm.name);
    var lb = $('liveScreenBtn');
    setText(lb, live ? 'Close live screen' : 'Open live screen');
    lb.setAttribute('aria-pressed', String(live));
    setHidden($('shotBtn'), !isDesktop);
    if (shotFor !== vm.name) {
      shotFor = vm.name;
      $('shot').removeAttribute('src');
    }
    var hasShot = !!$('shot').getAttribute('src');
    setHidden($('shot'), live || !isDesktop || !hasShot);
    setHidden($('liveHint'), live || (isDesktop && hasShot));
    if (!live && isDesktop && !hasShot && !shotBusy[vm.name]) showShot(vm.name);
  }

  // The alert strip shows the last error (dismissable) or a guest update warning, for this machine only.
  function renderAlert(vm) {
    var box = $('alert');
    var err = lastErr[vm.name];
    var warn = !err && vm.guestUpdateError && warnSeen[vm.name] !== vm.guestUpdateError ? vm.guestUpdateError : '';
    setHidden(box, !err && !warn);
    box.classList.toggle('warn', !err && !!warn);
    // A new message starts at the top; a re-render with the same text keeps the reader's scroll position.
    var text = err || (warn ? 'Guest update failed: ' + warn : '');
    var alertText = $('alertText');
    if (alertText.textContent !== text) {
      setText(alertText, text);
      alertText.scrollTop = 0;
    }
  }

  function renderSession(vm) {
    var busyUp = !!uploading[vm.name];
    var up = uploading[vm.name];
    $('uploadBtn').disabled = !vm.running || busyUp;
    $('destInput').disabled = busyUp;
    setText($('filesEmpty'), vm.running ? '' : 'Start the machine to copy files into it.');
    setHidden($('upRow'), !busyUp);
    if (busyUp) {
      setText($('upName'), 'Uploading ' + up.file);
      setText($('upPct'), Math.round(up.pct * 100) + '%');
      $('upBar').style.width = Math.round(up.pct * 100) + '%';
    }

    var list = uploads[vm.name] || [];
    setHidden($('uploadsBox'), !list.length);
    var sig = JSON.stringify(list);
    if ($('uploadList').dataset.sig !== sig) {
      $('uploadList').dataset.sig = sig;
      var ul = $('uploadList');
      ul.textContent = '';
      list.forEach(function (u) {
        var li = document.createElement('li');
        li.textContent = u.name;
        var sp = document.createElement('span');
        sp.textContent = ' → ' + u.remotePath;
        li.appendChild(sp);
        ul.appendChild(li);
      });
    }

    var desktop = vm.profile === 'desktop';
    setHidden($('recCard'), !desktop);
    if (desktop) renderRecording(vm);
  }

  // The daemon has no endpoint for recording state, so the UI tracks what it started. A recording still
  // running when its machine stops is finalised by the daemon: the UI moves it to "last recording".
  function renderRecording(vm) {
    var rec = recording[vm.name];
    if (rec && !vm.running) {
      lastRec[vm.name] = rec.out;
      delete recording[vm.name];
      rec = null;
    }
    var btn = $('recBtn');
    setText(btn, rec ? 'Stop recording' : 'Start recording');
    btn.disabled = !vm.running || !!pending[vm.name];
    setText($('recTime'), rec ? 'Recording ' + clock(Date.now() - rec.startedAt) : 'Not recording');
    var path = rec ? rec.out : lastRec[vm.name];
    setHidden($('recPathBox'), !path);
    setText($('recPath'), path || '');
    setText($('recPathLabel'), rec ? 'Output file' : 'Last recording');
    setText($('recLast'), rec ? 'Saves to the file above when you stop.' : '');
    setHidden($('recLast'), !rec);
    $('recCopy').dataset.path = path || '';
  }

  function renderMain() {
    var vm = current();
    var down = pollFailed;
    setText($('daemonDownText'), 'The app cannot reach the Rocket daemon' + (downMsg ? ' (' + downMsg + ')' : '') + '. It keeps retrying.');
    setHidden($('daemonDown'), !down);
    setHidden($('emptyState'), down || vms.length > 0);
    setHidden($('noSelection'), down || !vms.length || !!vm);
    setHidden($('detail'), down || !vm);
    syncLiveScreen(vm);
    syncCharts(down ? null : vm);
    if (down || !vm) return;

    var st = stateOf(vm);
    var busy = !!pending[vm.name];
    setText($('mainTitle'), vm.name);
    setClass($('mainState'), 'badge st-' + st);
    setText($('mainState'), st);
    setText($('specLine'), specOf(vm));

    var primaryLabel = busy ? (st === 'stopping' ? 'Stopping…' : 'Starting…') : vm.running ? 'Stop' : 'Start';
    setBtn($('primaryBtn'), primaryLabel, busy);
    $('rmBtn').disabled = busy;
    $('copySshBtn').disabled = !vm.ssh;

    renderAlert(vm);
    renderScreen(vm, st);
    renderSession(vm);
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
      downMsg = e.message || String(e);
      pollFailed = true;
      render();
      return;
    }
    var wasDown = pollFailed;
    pollFailed = false;
    downMsg = '';
    if (wasDown) render();
    applyList(list);
  }

  // ---------- actions ----------

  // Runs one machine action. While it runs the machine shows the matching state and its buttons are busy.
  // A success is a toast. A failure is kept for this machine and shown in its alert strip.
  async function runAction(name, kind, doneMsg, failLabel, work) {
    pending[name] = kind;
    if (kind === 'start' || kind === 'create') startedAt[name] = Date.now();
    render();
    try {
      await work();
      delete lastErr[name];
      toast(doneMsg);
    } catch (e) {
      lastErr[name] = failLabel + ': ' + (e.message || String(e));
    } finally {
      delete pending[name];
      delete startedAt[name];
      await refresh();
      render();
    }
  }

  function startWork(name, prof) {
    return async function () {
      await api('POST', '/vms/' + enc(name) + '/start');
      await api('POST', '/vms/' + enc(name) + '/wait?timeout=' + (prof === 'desktop' ? 1800 : 900));
    };
  }

  function startMachine(vm) {
    if (!vm || pending[vm.name]) return;
    runAction(vm.name, 'start', vm.name + ' is ready.', 'Start failed', startWork(vm.name, vm.profile));
  }

  function stopMachine(vm) {
    if (!vm || pending[vm.name]) return;
    runAction(vm.name, 'stop', vm.name + ' stopped.', 'Stop failed', async function () {
      await api('POST', '/vms/' + enc(vm.name) + '/stop');
    });
  }

  $('primaryBtn').addEventListener('click', function () {
    var vm = current();
    if (!vm) return;
    if (vm.running) stopMachine(vm); else startMachine(vm);
  });

  $('retryBtn').addEventListener('click', function () { startMachine(current()); });

  // Destructive actions ask first. The confirm button names the machine.
  function confirmBox(title, text, okLabel) {
    return new Promise(function (resolve) {
      var scrim = $('cfmScrim');
      var prev = document.activeElement;
      setText($('cfmTitle'), title);
      setText($('cfmText'), text);
      setText($('cfmOk'), okLabel);
      var done = function (ok) {
        dropLayer('cfm');
        scrim.classList.remove('on');
        scrim.setAttribute('aria-hidden', 'true');
        if (prev && prev.focus) prev.focus();
        resolve(ok);
      };
      openLayer('cfm', function () { done(false); });
      $('cfmOk').onclick = function () { done(true); };
      $('cfmCancel').onclick = function () { done(false); };
      scrim.classList.add('on');
      scrim.setAttribute('aria-hidden', 'false');
      $('cfmCancel').focus();
    });
  }

  // ---------- the More menu ----------

  function setMenu(open) {
    var menu = $('moreMenu');
    menu.hidden = !open;
    $('moreBtn').setAttribute('aria-expanded', String(open));
    if (open) openLayer('menu', function () { setMenu(false); });
    else dropLayer('menu');
  }

  $('moreBtn').addEventListener('click', function (e) {
    e.stopPropagation();
    setMenu($('moreMenu').hidden);
  });
  document.addEventListener('click', function (e) {
    if (!$('moreMenu').hidden && !e.target.closest('.menu-wrap')) setMenu(false);
  });

  function copyText(text, doneMsg) {
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text).then(function () { toast(doneMsg); }, function () { toast('Copy failed.', true); });
    } else {
      toast('Copy is not available here.', true);
    }
  }

  $('copySshBtn').addEventListener('click', function () {
    var vm = current();
    setMenu(false);
    if (vm && vm.ssh) copyText(vm.ssh, 'SSH command copied.');
  });
  $('sshCopy').addEventListener('click', function () {
    var vm = current();
    if (vm && vm.ssh) copyText(vm.ssh, 'SSH command copied.');
  });

  $('rmBtn').addEventListener('click', async function () {
    var vm = current();
    setMenu(false);
    if (!vm || pending[vm.name]) return;
    var ok = await confirmBox('Remove ' + vm.name + '?',
      'Its disk and keys are deleted and cannot be recovered.', 'Remove ' + vm.name);
    if (!ok) return;
    runAction(vm.name, 'remove', vm.name + ' removed.', 'Remove failed', async function () {
      await api('DELETE', '/vms/' + enc(vm.name));
      selected = null;
      showDetail(false);
    });
  });

  $('alertDismiss').addEventListener('click', function () {
    var vm = current();
    if (!vm) return;
    if (lastErr[vm.name]) delete lastErr[vm.name];
    else if (vm.guestUpdateError) warnSeen[vm.name] = vm.guestUpdateError;
    render();
  });

  $('backBtn').addEventListener('click', function () {
    showDetail(false);
    render();
  });

  $('daemonRetry').addEventListener('click', function () {
    refresh();
  });

  // ---------- live screen (screen.js) ----------

  function alertFor(name, msg, isErr) {
    if (isErr) {
      lastErr[name] = msg;
      render();
    } else {
      toast(msg, false);
    }
  }

  $('liveScreenBtn').addEventListener('click', async function () {
    var vm = current();
    if (!vm || !vm.running || !vm.screen) return;
    if (liveScreenVm === vm.name && !$('vmScreen').hidden) { stopLiveScreen(); render(); return; }
    if (!window.VmScreen) { toast('The live screen module did not load.', true); return; }
    try {
      var info = await api('GET', '/vms/' + enc(vm.name) + '/screen-info');
      var wsUrl = base.replace(/^http/, 'ws') + '/vms/' + enc(vm.name) + '/screen?token=' + encodeURIComponent(token);
      liveScreenVm = vm.name;
      window.VmScreen.open($('vmScreen'), {
        wsUrl: wsUrl,
        password: info.vncPassword,
        onStatus: function (msg, isErr) { alertFor(vm.name, msg, isErr); },
      });
      render();
    } catch (e) {
      lastErr[vm.name] = 'Live screen failed: ' + (e.message || String(e));
      render();
    }
  });

  $('shotBtn').addEventListener('click', function () {
    var vm = current();
    if (vm && vm.running && vm.profile === 'desktop') showShot(vm.name);
  });

  // ---------- files ----------

  // The picked file is the raw request body. The daemon streams it into the chosen folder and answers
  // with the path it wrote. XHR is used so the progress row can show the upload.
  function uploadFile(name, file, dest, onProgress) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', base + '/vms/' + enc(name) + '/files?to=' + encodeURIComponent(dest) +
        '&name=' + encodeURIComponent(file.name));
      xhr.setRequestHeader('content-type', 'application/octet-stream');
      xhr.setRequestHeader('authorization', 'Bearer ' + token);
      xhr.upload.onprogress = function (e) { if (e.lengthComputable) onProgress(e.loaded / e.total); };
      xhr.onload = function () {
        var data = {};
        try { data = JSON.parse(xhr.responseText || '{}'); } catch (e) { /* empty body */ }
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(new Error(data.error || ('HTTP ' + xhr.status)));
      };
      xhr.onerror = function () { reject(new Error('the daemon did not answer')); };
      xhr.send(file);
    });
  }

  async function uploadTo(vm, file) {
    if (!vm || !vm.running) { toast('Start the machine first.', true); return; }
    if (uploading[vm.name]) return;
    var dest = $('destInput').value.trim() || '~/';
    uploading[vm.name] = { file: file.name, pct: 0 };
    render();
    try {
      var r = await uploadFile(vm.name, file, dest, function (p) {
        if (uploading[vm.name]) uploading[vm.name].pct = p;
        if (selected === vm.name) renderSession(vm);
      });
      uploads[vm.name] = [{ name: file.name, remotePath: r.remotePath }].concat(uploads[vm.name] || []).slice(0, 5);
      toast('Uploaded ' + file.name + ' to ' + r.remotePath);
    } catch (e) {
      lastErr[vm.name] = 'Upload failed: ' + (e.message || String(e));
    } finally {
      delete uploading[vm.name];
      render();
    }
  }

  $('uploadBtn').addEventListener('click', function () {
    var vm = current();
    if (!vm || !vm.running || uploading[vm.name]) return;
    $('uploadInput').value = '';
    $('uploadInput').click();
  });

  $('uploadInput').addEventListener('change', function () {
    var file = $('uploadInput').files && $('uploadInput').files[0];
    if (file) uploadTo(current(), file);
  });

  var drop = $('dropZone');
  drop.addEventListener('dragover', function (e) {
    e.preventDefault();
    var vm = current();
    if (vm && vm.running && !uploading[vm.name]) drop.classList.add('over');
  });
  drop.addEventListener('dragleave', function () { drop.classList.remove('over'); });
  drop.addEventListener('drop', function (e) {
    e.preventDefault();
    drop.classList.remove('over');
    var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) uploadTo(current(), file);
  });

  // ---------- recording (desktop only) ----------

  $('recBtn').addEventListener('click', async function () {
    var vm = current();
    if (!vm || !vm.running || vm.profile !== 'desktop') return;
    if (recording[vm.name]) {
      try {
        var r = await api('POST', '/vms/' + enc(vm.name) + '/record/stop');
        lastRec[vm.name] = r.file || recording[vm.name].out;
        delete recording[vm.name];
        toast('Recording saved.');
      } catch (e) {
        lastErr[vm.name] = 'Stop recording failed: ' + (e.message || String(e));
      }
      render();
      return;
    }
    if (!dataDir) {
      lastErr[vm.name] = 'Recording needs the Rocket data folder, which the app could not read.';
      render();
      return;
    }
    var stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    var out = joinPath(dataDir, ['recordings', vm.name + '-' + stamp + '.mp4']);
    try {
      await api('POST', '/vms/' + enc(vm.name) + '/record/start', { out: out, fps: 10 });
      recording[vm.name] = { out: out, startedAt: Date.now() };
      toast('Recording started.');
    } catch (e) {
      lastErr[vm.name] = 'Start recording failed: ' + (e.message || String(e));
    }
    render();
  });

  $('recCopy').addEventListener('click', function () {
    var p = $('recCopy').dataset.path;
    if (p) copyText(p, 'Path copied.');
  });

  // ---------- New machine dialog ----------

  function setMk(open) {
    var scrim = $('mkScrim');
    scrim.classList.toggle('on', open);
    scrim.setAttribute('aria-hidden', String(!open));
    if (open) {
      setText($('mkErr'), '');
      openLayer('mk', function () { setMk(false); });
      $('mkName').focus();
    } else {
      dropLayer('mk');
    }
  }
  function mkErr(msg) { setText($('mkErr'), msg || ''); }

  $('newVm').addEventListener('click', function () { setMk(true); });
  $('emptyNew').addEventListener('click', function () { setMk(true); });
  $('mkCancel').addEventListener('click', function () { setMk(false); });
  $('mkScrim').addEventListener('click', function (e) { if (e.target === $('mkScrim')) setMk(false); });

  // The native selects are keyboard accessible. Choosing a desktop type raises memory to its minimum.
  $('mkProf').addEventListener('change', function () {
    profile = $('mkProf').value;
    if (profile === 'desktop' && res.memoryMB < 4096) {
      res = { cpus: 2, memoryMB: 4096 };
      $('mkRes').value = '2:4096';
    }
  });
  $('mkRes').addEventListener('change', function () {
    var parts = $('mkRes').value.split(':');
    res = { cpus: Number(parts[0]), memoryMB: Number(parts[1]) };
  });

  $('mkDone').addEventListener('click', async function () {
    var name = $('mkName').value.trim();
    if (!name) { mkErr('Give the machine a name.'); return; }
    if (pending[name]) { mkErr(name + ' is already being changed.'); return; }
    var prof = $('mkProf').value;
    var memory = prof === 'desktop' ? Math.max(res.memoryMB, 4096) : res.memoryMB;
    $('mkDone').disabled = true;
    mkErr('');
    pending[name] = 'create';
    render();
    try {
      await api('POST', '/vms', { name: name, profile: prof, cpus: res.cpus, memoryMB: memory });
    } catch (e) {
      delete pending[name];
      $('mkDone').disabled = false;
      mkErr(e.message);
      render();
      return;
    }
    delete pending[name];
    // The machine exists and was started by the create call. Close the dialog, then wait for it to be ready.
    selected = name;
    showDetail(true);
    $('mkName').value = '';
    setMk(false);
    $('mkDone').disabled = false;
    await refresh();
    runAction(name, 'start', name + ' is ready.', 'Not ready', async function () {
      await api('POST', '/vms/' + enc(name) + '/wait?timeout=' + (prof === 'desktop' ? 1800 : 900));
    });
  });

  // ---------- theme, skills ----------

  $('themeTgl').addEventListener('click', function () {
    var dark = document.documentElement.classList.toggle('dark');
    try { localStorage.setItem('rocket.theme', dark ? 'dark' : 'light'); } catch (e) { /* no storage */ }
  });

  function setSkills(open) {
    var panel = $('skPanel');
    panel.hidden = !open;
    $('skillsTab').setAttribute('aria-expanded', String(open));
    if (open) openLayer('sk', function () { setSkills(false); });
    else dropLayer('sk');
  }
  $('skillsTab').addEventListener('click', function () { setSkills($('skPanel').hidden); });
  $('skClose').addEventListener('click', function () { setSkills(false); });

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

  // ---------- app update icon (in the rail footer) ----------
  // The backend (update.rs) sends update://state. States: idle (hidden), downloading (ring with progress),
  // ready (click restarts to update), error (click retries). The label shows on hover (title).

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

  // ---------- clock: elapsed time for starts and recordings ----------

  setInterval(function () {
    var vm = current();
    if (!vm || pending[vm.name] || recording[vm.name]) {
      if (vm && recording[vm.name]) renderRecording(vm);
      if (vm && pending[vm.name]) renderScreen(vm, stateOf(vm));
    }
  }, 1000);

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

  // The daemon's data folder (GET /health needs no token). Used as the default recording folder.
  async function loadDataDir() {
    try {
      var r = await fetch(base + '/health');
      var d = await r.json();
      dataDir = d.dataDir || null;
    } catch (e) {
      dataDir = null;
    }
  }

  async function boot() {
    window.__TAURI__.event.listen('update://state', function (e) { renderUpdate(e.payload); });
    T.invoke('update_state').then(renderUpdate, function () {});
    var st = await waitForStartup();
    if (st.done && st.error) {
      document.body.classList.remove('booting');
      pollFailed = true;
      downMsg = st.error;
      render();
      return;
    }
    if (st.done && st.token && Array.isArray(st.vms)) {
      // The daemon is up and the list is already loaded in the backend. Draw it before the splash lifts.
      token = st.token;
      applyList(st.vms);
      document.body.classList.remove('booting');
    } else {
      // Timed out: show the main UI now. refresh() reads the token and reports any failure as the daemon-down state.
      document.body.classList.remove('booting');
      await refresh();
    }
    loadDataDir();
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
    var NO_DRAG = 'button, a, input, select, .menu';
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

  // Theme from localStorage was applied before the first paint (index.html). Nothing to do here.
  wireTitlebar();
  boot();
})();
