/*
 * Saved requests: store request + response as .json files in
 *   - a folder on this computer (File System Access API — Chrome / Edge desktop)
 *   - the user's own GitHub account as secret gists (personal token)
 *   - plain download / open file (every browser)
 */
(function () {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const App = window.App;
  const PREFS_KEY = 'json-parser-storage-v1';

  let prefs = { store: '', includeAll: true, includeResponse: true, stripSecrets: true, gistToken: '', resultAll: false };
  try { Object.assign(prefs, JSON.parse(localStorage.getItem(PREFS_KEY)) || {}); } catch (e) { /* ignore */ }
  function savePrefs() { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (e) { /* ignore */ } }

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function fileName(name) {
    let n = String(name).trim().replace(/[\\/:*?"<>|\x00-\x1f]/g, '-').replace(/\s+/g, ' ').slice(0, 120) || 'request';
    if (!/\.json$/i.test(n)) n += '.json';
    return n;
  }
  const baseName = (n) => String(n).replace(/\.json$/i, '');
  function formatBytes(n) {
    if (n == null) return '';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(2) + ' MB';
  }
  function formatDate(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    const sameDay = d.toDateString() === new Date().toDateString();
    return sameDay ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
  }
  /** keep the "name" inside a saved snapshot in step with its file name */
  function withName(text, name) {
    try {
      const o = JSON.parse(text);
      if (App.isSnapshot(o)) { o.name = name; return JSON.stringify(o, null, 2); }
    } catch (e) { /* not ours */ }
    return text;
  }

  /* ================= IndexedDB (remembers the chosen folder) ================= */
  function idb() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('json-parser', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  async function idbGet(k) {
    const db = await idb();
    return new Promise((res, rej) => {
      const q = db.transaction('kv').objectStore('kv').get(k);
      q.onsuccess = () => res(q.result);
      q.onerror = () => rej(q.error);
    });
  }
  async function idbSet(k, v) {
    const db = await idb();
    return new Promise((res, rej) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(v, k);
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  }

  /* ================= backend: folder on this computer ================= */
  const Local = {
    id: 'local',
    supported: typeof window.showDirectoryPicker === 'function',
    dir: null,
    granted: false,
    async init() {
      if (!this.supported) return;
      try { this.dir = (await idbGet('dir')) || null; } catch (e) { this.dir = null; }
      if (this.dir) {
        try { this.granted = (await this.dir.queryPermission({ mode: 'readwrite' })) === 'granted'; } catch (e) { this.granted = false; }
      }
    },
    ready() { return !!(this.dir && this.granted); },
    async choose() {
      const dir = await window.showDirectoryPicker({ id: 'json-parser', mode: 'readwrite', startIn: 'documents' });
      this.dir = dir;
      this.granted = true;
      try { await idbSet('dir', dir); } catch (e) { /* remember failed — still usable now */ }
    },
    async reconnect() {
      this.granted = (await this.dir.requestPermission({ mode: 'readwrite' })) === 'granted';
      return this.granted;
    },
    async list() {
      const out = [];
      for await (const [name, h] of this.dir.entries()) {
        if (h.kind !== 'file' || !/\.json$/i.test(name)) continue;
        const f = await h.getFile();
        out.push({ id: name, name: baseName(name), modified: f.lastModified, size: f.size });
      }
      return out;
    },
    async read(id) { return (await (await this.dir.getFileHandle(id)).getFile()).text(); },
    async exists(name) {
      try { await this.dir.getFileHandle(fileName(name)); return true; } catch (e) { return false; }
    },
    async write(id, name, text) {
      const fn = fileName(name);
      const h = await this.dir.getFileHandle(fn, { create: true });
      const w = await h.createWritable();
      await w.write(text);
      await w.close();
      if (id && id !== fn) { try { await this.dir.removeEntry(id); } catch (e) { /* old file already gone */ } }
      return fn;
    },
    async rename(id, name) { return this.write(id, name, withName(await this.read(id), name)); },
    async remove(id) { await this.dir.removeEntry(id); },
  };

  /* ================= backend: GitHub Gist ================= */
  const TAG = '[json-parser] ';
  const Gist = {
    id: 'gist',
    user: null,
    ready() { return !!(prefs.gistToken && this.user); },
    async api(path, opts) {
      opts = opts || {};
      const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
      if (prefs.gistToken && !opts.anonymous) headers.Authorization = 'Bearer ' + prefs.gistToken;
      if (opts.body) headers['Content-Type'] = 'application/json';
      const res = await fetch('https://api.github.com' + path, { method: opts.method || 'GET', headers, body: opts.body, cache: 'no-store' });
      if (!res.ok) {
        let msg = `${res.status} ${res.statusText}`;
        try { const j = await res.json(); if (j.message) msg = `${j.message} (${res.status})`; } catch (e) { /* ignore */ }
        if (res.status === 401) msg = 'The token is invalid or expired (401)';
        if (res.status === 404 && !opts.anonymous && path.startsWith('/gists') && opts.method) msg = 'Gist not found, or the token lacks the gist scope (404)';
        throw new Error('GitHub: ' + msg);
      }
      return res.status === 204 ? null : res.json();
    },
    async connect(token) {
      prefs.gistToken = token.trim();
      try {
        const u = await this.api('/user');
        this.user = u.login;
        savePrefs();
      } catch (e) {
        prefs.gistToken = '';
        this.user = null;
        throw e;
      }
    },
    async verify() {
      if (!prefs.gistToken || this.user) return;
      const u = await this.api('/user');
      this.user = u.login;
    },
    disconnect() { prefs.gistToken = ''; this.user = null; savePrefs(); },
    async list() {
      const out = [];
      for (let page = 1; page <= 10; page++) {
        const arr = await this.api(`/gists?per_page=100&page=${page}`);
        for (const g of arr) {
          if (!(g.description || '').startsWith(TAG)) continue;
          const files = Object.values(g.files || {});
          out.push({
            id: g.id,
            name: g.description.slice(TAG.length),
            modified: Date.parse(g.updated_at),
            size: files.reduce((a, f) => a + (f.size || 0), 0),
            url: g.html_url,
          });
        }
        if (arr.length < 100) break;
      }
      return out;
    },
    async read(id, anonymous) {
      const g = await this.api('/gists/' + id, { anonymous });
      const files = Object.values(g.files || {});
      const f = files.find((x) => /\.json$/i.test(x.filename)) || files[0];
      if (!f) throw new Error('That gist has no files');
      if (f.truncated) {
        const r = await fetch(f.raw_url);
        if (!r.ok) throw new Error('Could not download the gist file');
        return r.text();
      }
      return f.content;
    },
    async write(id, name, text) {
      const fn = fileName(name);
      const body = { description: TAG + baseName(fn), files: {} };
      if (id) {
        const g = await this.api('/gists/' + id);
        const old = Object.keys(g.files || {})[0] || fn;
        body.files[old] = { filename: fn, content: text };
        await this.api('/gists/' + id, { method: 'PATCH', body: JSON.stringify(body) });
        return id;
      }
      body.public = false;
      body.files[fn] = { content: text };
      const g = await this.api('/gists', { method: 'POST', body: JSON.stringify(body) });
      return g.id;
    },
    async rename(id, name) { return this.write(id, name, withName(await this.read(id), name)); },
    async remove(id) { await this.api('/gists/' + id, { method: 'DELETE' }); },
  };

  const backends = { local: Local, gist: Gist };

  /* ================= UI ================= */
  const ui = {
    drawer: $('#drawer'), backdrop: $('#drawerBackdrop'), list: $('#savedList'), filter: $('#listFilter'),
    name: $('#saveName'), current: $('#savedCurrent'),
    localStatus: $('#localStatus'), localChoose: $('#localChoose'), localReconnect: $('#localReconnect'),
    gistStatus: $('#gistStatus'), gistToken: $('#gistToken'), gistConnect: $('#gistConnect'), gistConnected: $('#gistConnected'),
    saveBox: $('#saveBox'), listWrap: $('#listWrap'),
    optResponse: $('#optResponse'), optSecrets: $('#optSecrets'), optAll: $('#optAll'),
  };
  let items = [];
  const CURRENT_KEY = 'json-parser-current' + (document.body && document.body.dataset && document.body.dataset.page && document.body.dataset.page !== '1' ? '-' + document.body.dataset.page : '');
  let current = null; // { store, id, name } — the saved item now loaded in the editor
  try { current = JSON.parse(sessionStorage.getItem(CURRENT_KEY)) || null; } catch (e) { current = null; }

  function setCurrent(c) {
    current = c;
    try { sessionStorage.setItem(CURRENT_KEY, JSON.stringify(c)); } catch (e) { /* ignore */ }
    ui.current.textContent = c ? c.name : '';
    ui.current.title = c ? c.name : '';
  }
  setCurrent(current);

  async function busy(fn) {
    ui.drawer.classList.add('busy');
    try { return await fn(); } catch (e) {
      if (e && e.name === 'AbortError') return undefined; // picker cancelled
      App.toast(e && e.message ? e.message : String(e));
      console.error(e);
      return undefined;
    } finally { ui.drawer.classList.remove('busy'); }
  }

  function openDrawer() {
    ui.drawer.classList.add('open');
    ui.backdrop.classList.add('show');
    if (!ui.name.value) setName(current ? current.name : defaultName());
    setStore(prefs.store || (Local.supported ? 'local' : 'file'));
  }
  function closeDrawer() {
    ui.drawer.classList.remove('open');
    ui.backdrop.classList.remove('show');
  }
  $('#savedBtn').addEventListener('click', openDrawer);
  $('#drawerClose').addEventListener('click', closeDrawer);
  ui.backdrop.addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ui.drawer.classList.contains('open')) closeDrawer();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (!ui.drawer.classList.contains('open')) openDrawer();
      else save(false);
    }
  });

  if (!Local.supported) ui.drawer.classList.add('no-fsa');
  /* ---- names: <input file>_parsed for parsed-only saves ---- */
  let autoName = '';
  function sourceBase() {
    const src = App.getSourceFile();
    return src ? src.replace(/\.[^.]+$/, '') : '';
  }
  function defaultName(all) {
    if (all === undefined) all = prefs.includeAll;
    const src = sourceBase();
    if (!all) return (src || App.suggestName()) + '_parsed';
    return src ? src + ' request' : App.suggestName();
  }
  function setName(n) { ui.name.value = n; autoName = n; }
  function updateAllUI() {
    ui.optAll.checked = prefs.includeAll;
    $('#subOpts').classList.toggle('disabled', !prefs.includeAll);
    ui.optResponse.disabled = ui.optSecrets.disabled = !prefs.includeAll;
    $('#onlyParsedHint').classList.toggle('hidden', prefs.includeAll);
  }
  ui.optAll.addEventListener('change', () => {
    prefs.includeAll = ui.optAll.checked;
    savePrefs();
    updateAllUI();
    // switch the suggested name, unless the user typed their own
    if (!ui.name.value.trim() || ui.name.value === autoName) setName(defaultName());
  });
  updateAllUI();

  ui.optResponse.checked = prefs.includeResponse;
  ui.optSecrets.checked = prefs.stripSecrets;
  ui.optResponse.addEventListener('change', () => { prefs.includeResponse = ui.optResponse.checked; savePrefs(); });
  ui.optSecrets.addEventListener('change', () => { prefs.stripSecrets = ui.optSecrets.checked; savePrefs(); });

  $$('[data-store]').forEach((b) => b.addEventListener('click', () => setStore(b.dataset.store)));
  function setStore(store) {
    prefs.store = store;
    savePrefs();
    $$('[data-store]').forEach((b) => b.classList.toggle('active', b.dataset.store === store));
    $$('[data-store-panel]').forEach((p) => p.classList.toggle('active', p.dataset.storePanel === store));
    const hasList = store !== 'file';
    ui.saveBox.classList.toggle('hidden', !hasList);
    ui.listWrap.classList.toggle('hidden', !hasList);
    $('.save-opts').classList.toggle('hidden', false);
    renderStatus();
    if (hasList) refresh();
  }

  function renderStatus() {
    // local
    ui.localChoose.disabled = !Local.supported;
    if (!Local.supported) ui.localStatus.innerHTML = '';
    else if (!Local.dir) ui.localStatus.innerHTML = '<span class="warn">No folder chosen yet.</span>';
    else if (!Local.granted) ui.localStatus.innerHTML = `Folder <b>${escapeHtml(Local.dir.name)}</b> — <span class="warn">click “Allow access” to use it again.</span>`;
    else ui.localStatus.innerHTML = `<span class="ok">✓</span> Folder <b>${escapeHtml(Local.dir.name)}</b>`;
    ui.localChoose.textContent = Local.dir ? 'Change folder…' : 'Choose folder…';
    ui.localReconnect.classList.toggle('hidden', !(Local.dir && !Local.granted));
    // gist
    const connected = Gist.ready();
    ui.gistConnect.classList.toggle('hidden', connected);
    ui.gistConnected.classList.toggle('hidden', !connected);
    ui.gistStatus.innerHTML = connected
      ? `<span class="ok">✓</span> Connected as <b>${escapeHtml(Gist.user)}</b>`
      : prefs.gistToken ? '<span class="warn">Checking token…</span>' : '';
  }

  function activeBackend() {
    const b = backends[prefs.store];
    return b && b.ready() ? b : null;
  }

  async function refresh() {
    const store = prefs.store;
    if (store === 'gist' && prefs.gistToken && !Gist.user) {
      await busy(() => Gist.verify());
      if (!Gist.user) { Gist.disconnect(); }
      renderStatus();
    }
    const b = activeBackend();
    if (!b) {
      items = [];
      renderList(store === 'gist' ? 'Connect with a GitHub token to see your saved requests.' : Local.supported ? 'Choose a folder to see your saved requests.' : 'Not available in this browser.');
      return;
    }
    const res = await busy(() => b.list());
    if (prefs.store !== store) return; // tab changed meanwhile
    items = (res || []).sort((x, y) => (y.modified || 0) - (x.modified || 0));
    renderList(res ? 'Nothing saved yet — press Save.' : 'Could not load the list.');
  }

  function renderList(emptyText) {
    const f = ui.filter.value.trim().toLowerCase();
    const shown = items.filter((i) => !f || i.name.toLowerCase().includes(f));
    if (!shown.length) {
      ui.list.innerHTML = `<div class="saved-empty">${escapeHtml(items.length ? 'No match.' : emptyText || '')}</div>`;
      return;
    }
    ui.list.innerHTML = '';
    for (const it of shown) {
      const row = document.createElement('div');
      row.className = 'saved-item' + (current && current.store === prefs.store && current.id === it.id ? ' current' : '');
      row.innerHTML = `<div class="info"><div class="name"></div><div class="sub">${escapeHtml(formatDate(it.modified))}${it.size ? ' · ' + formatBytes(it.size) : ''}</div></div>
        <div class="acts">${it.url ? '<button data-a="link" title="Copy gist link">🔗</button>' : ''}<button data-a="rename" title="Rename">✎</button><button data-a="delete" title="Delete">🗑</button></div>`;
      row.querySelector('.name').textContent = it.name;
      row.title = it.name;
      row.addEventListener('click', (e) => {
        const a = e.target.closest('[data-a]');
        if (!a) return load(it);
        e.stopPropagation();
        if (a.dataset.a === 'rename') rename(it);
        else if (a.dataset.a === 'delete') remove(it);
        else if (a.dataset.a === 'link') navigator.clipboard.writeText(it.url).then(() => App.toast('Gist link copied — anyone with it can open it'));
      });
      ui.list.appendChild(row);
    }
  }
  ui.filter.addEventListener('input', () => renderList());

  /* ---- actions ---- */
  function snapshotText(name) {
    return JSON.stringify(App.getSnapshot({ includeResponse: prefs.includeResponse, stripSecrets: prefs.stripSecrets, name }), null, 2);
  }
  /** what to write: everything (a saved request) or only the parsed result */
  function contentFor(name, all) {
    if (all) return snapshotText(name);
    const r = App.getResult();
    return r ? JSON.stringify(r.value, null, 2) : null;
  }

  async function save(asNew) {
    const b = activeBackend();
    if (!b) { App.toast(prefs.store === 'gist' ? 'Connect your GitHub token first' : 'Choose a folder first'); return; }
    const all = prefs.includeAll;
    const text0 = all ? '' : contentFor('', false);
    if (!all && text0 == null) { App.toast('Nothing parsed to save yet'); return; }
    const name = ui.name.value.trim() || defaultName();
    ui.name.value = name;
    // a parsed-only file never replaces the saved request that is open
    const sameItem = all && !asNew && current && current.store === b.id;
    let id = sameItem ? current.id : null;
    if (b === Local && fileName(name) !== id && (await Local.exists(name))) {
      if (!confirm(`"${fileName(name)}" already exists in this folder. Replace it?`)) return;
      if (!id) id = fileName(name);
    }
    const newId = await busy(() => b.write(id, name, all ? snapshotText(name) : text0));
    if (!newId) return;
    if (all) setCurrent({ store: b.id, id: newId, name });
    App.toast(`Saved ${all ? '' : 'parsed result '}“${name}”` + (b === Gist ? ' to GitHub Gist' : ` to ${Local.dir.name}`));
    refresh();
  }
  $('#saveBtn').addEventListener('click', () => save(false));
  $('#saveAsBtn').addEventListener('click', () => save(true));
  $('#refreshBtn').addEventListener('click', refresh);
  ui.name.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(false); });

  async function load(it) {
    const b = activeBackend();
    if (!b) return;
    const text = await busy(() => b.read(it.id));
    if (text == null) return;
    const kind = App.loadText(text);
    if (kind === 'request') {
      setCurrent({ store: b.id, id: it.id, name: it.name });
      ui.name.value = it.name;
    } else {
      // a plain input file: never let "Save" overwrite it with a saved request
      setCurrent(null);
      if (b === Local) App.setSourceFile(it.id);
      setName(defaultName());
    }
    renderList();
    App.toast(kind === 'request' ? `Opened “${it.name}”` : `Loaded “${it.id}” — parsed result can be saved to the folder`);
    if (window.matchMedia('(max-width: 860px)').matches) closeDrawer();
  }

  async function rename(it) {
    const b = activeBackend();
    const name = prompt('New name', it.name);
    if (!b || !name || name.trim() === it.name) return;
    if (b === Local && (await Local.exists(name)) && !confirm(`"${fileName(name)}" already exists. Replace it?`)) return;
    const newId = await busy(() => b.rename(it.id, name.trim()));
    if (!newId) return;
    if (current && current.store === b.id && current.id === it.id) { setCurrent({ store: b.id, id: newId, name: name.trim() }); ui.name.value = name.trim(); }
    refresh();
  }

  async function remove(it) {
    const b = activeBackend();
    if (!b) return;
    const where = b === Gist ? 'from your GitHub gists' : `from the folder ${Local.dir.name}`;
    if (!confirm(`Delete “${it.name}” ${where}? This cannot be undone.`)) return;
    const ok = await busy(async () => { await b.remove(it.id); return true; });
    if (!ok) return;
    if (current && current.store === b.id && current.id === it.id) { setCurrent(null); ui.name.value = App.suggestName(); }
    App.toast(`Deleted “${it.name}”`);
    refresh();
  }

  /* ---- save the parsed result next to its input file ---- */
  const sr = {
    dlg: $('#saveResultDialog'), name: $('#srName'), all: $('#srAll'),
    hint: $('#srHint'), filtered: $('#srFiltered'), where: $('#srWhere'),
  };
  let srAuto = '';
  const srDefault = () => (sourceBase() || App.suggestName()) + (sr.all.checked ? ' request' : '_parsed');
  function srUpdate() {
    const r = App.getResult();
    sr.hint.textContent = sr.all.checked
      ? 'The input, request and response are saved together (auth secrets follow the Storage setting). Open it later from Storage.'
      : 'Only the parsed result will be saved.';
    sr.filtered.classList.toggle('hidden', !(r && r.filtered));
  }
  $('#saveResultBtn').addEventListener('click', async () => {
    const r = App.getResult();
    if (!r || !r.source) return;
    if (!Local.ready()) {
      if (Local.dir) { await busy(() => Local.reconnect()); }
      if (!Local.ready()) { App.toast('Allow access to the folder in Storage first'); return; }
    }
    sr.all.checked = !!prefs.resultAll;
    srAuto = srDefault();
    sr.name.value = srAuto;
    sr.where.innerHTML = `Folder: <b>${escapeHtml(Local.dir.name || 'selected folder')}</b>`;
    srUpdate();
    sr.dlg.showModal();
    sr.name.focus();
    sr.name.select();
  });
  sr.all.addEventListener('change', () => {
    prefs.resultAll = sr.all.checked;
    savePrefs();
    if (!sr.name.value.trim() || sr.name.value === srAuto) { srAuto = srDefault(); sr.name.value = srAuto; }
    srUpdate();
  });
  $('#srCancel').addEventListener('click', () => sr.dlg.close());
  sr.name.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#srSave').click(); } });
  $('#srSave').addEventListener('click', async () => {
    const name = sr.name.value.trim().replace(/\.json$/i, '');
    if (!name) { App.toast('Enter a file name'); return; }
    const text = contentFor(name, sr.all.checked);
    if (text == null) { App.toast('Nothing parsed to save'); return; }
    if (await Local.exists(name) && !confirm(`"${fileName(name)}" already exists in ${Local.dir.name || 'the folder'}. Replace it?`)) return;
    const id = await busy(() => Local.write(null, name, text));
    if (!id) return;
    sr.dlg.close();
    App.toast(`Saved “${id}”${Local.dir.name ? ' in ' + Local.dir.name : ''}`);
    if (ui.drawer.classList.contains('open') && prefs.store === 'local') refresh();
  });

  /* ---- local folder ---- */
  ui.localChoose.addEventListener('click', async () => {
    await busy(() => Local.choose());
    renderStatus();
    refresh();
  });
  ui.localReconnect.addEventListener('click', async () => {
    await busy(() => Local.reconnect());
    renderStatus();
    refresh();
  });

  /* ---- gist ---- */
  ui.gistToken.value = '';
  $('#gistConnectBtn').addEventListener('click', async () => {
    const t = ui.gistToken.value.trim();
    if (!t) { App.toast('Paste a GitHub token first'); return; }
    await busy(() => Gist.connect(t));
    ui.gistToken.value = '';
    renderStatus();
    if (Gist.ready()) { App.toast('Connected to GitHub as ' + Gist.user); refresh(); }
  });
  ui.gistToken.addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#gistConnectBtn').click(); });
  $('#gistDisconnect').addEventListener('click', () => {
    Gist.disconnect();
    if (current && current.store === 'gist') setCurrent(null);
    renderStatus();
    refresh();
    App.toast('Disconnected — token removed from this browser');
  });
  $('#gistOpen').addEventListener('click', async () => {
    const v = $('#gistLink').value.trim();
    const m = /([0-9a-f]{20,40})(?:[#/?].*)?$/i.exec(v);
    if (!m) { App.toast('Paste a gist link or ID'); return; }
    const text = await busy(() => Gist.read(m[1], !Gist.ready()));
    if (text == null) return;
    App.loadText(text);
    setCurrent(null);
    App.toast('Opened gist');
  });

  /* ---- plain files ---- */
  $('#fileDownload').addEventListener('click', () => {
    const name = ui.name.value.trim() || defaultName();
    const text = contentFor(name, prefs.includeAll);
    if (text == null) { App.toast('Nothing parsed to download yet'); return; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = fileName(name);
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  $('#fileOpen').addEventListener('click', () => $('#fileInput').click());
  $('#fileInput').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) openFile(f);
  });
  async function openFile(f) {
    const kind = App.loadText(await f.text());
    setCurrent(null);
    ui.name.value = baseName(f.name);
    App.toast(kind === 'request' ? `Opened request “${baseName(f.name)}”` : `Loaded ${f.name}`);
  }

  /* ---- drag & drop anywhere ---- */
  const overlay = $('#dropOverlay');
  let dragDepth = 0;
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; dragDepth++; overlay.classList.add('show'); });
  window.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; if (--dragDepth <= 0) { dragDepth = 0; overlay.classList.remove('show'); } });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    overlay.classList.remove('show');
    const f = e.dataTransfer.files[0];
    if (f) openFile(f);
  });

  /* ---- init ---- */
  Local.init().then(() => { if (ui.drawer.classList.contains('open')) { renderStatus(); refresh(); } });
})();
