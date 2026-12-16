(function () {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const PAGE_ID = (document.body && document.body.dataset && document.body.dataset.page) || '1';
  const STORAGE_KEY = (document.body && document.body.dataset && document.body.dataset.storageKey) || 'json-parser-state-v1';
  const LIVE_KEY = 'json-parser-live-' + PAGE_ID;
  const SAMPLE = `'{"body": {"status": "error", "message": "BIGBUS_WEBHOOK_SECRET is not configured"}, "status_code": 401, "passengers": "[{\\"type\\": \\"CHILD\\", \\"age\\": 7}, {\\"type\\": \\"ADULT\\", \\"age\\": 34}]"}'`;
  const CHUNK = 500;          // children rendered per batch
  const AUTO_EXPAND_LIMIT = 4000; // expand everything when the document is smaller than this

  const el = {
    method: $('#method'), url: $('#url'), send: $('#sendBtn'),
    input: $('#input'), gutter: $('#gutter'), inputStatus: $('#inputStatus'), nested: $('#nestedToggle'), remember: $('#rememberToggle'),
    tree: $('#tree'), raw: $('#raw'), resHeaders: $('#resHeaders'), resHeadersCount: $('#resHeadersCount'),
    statusPill: $('#statusPill'), timePill: $('#timePill'), sizePill: $('#sizePill'), sourceLabel: $('#sourceLabel'),
    search: $('#search'), searchMode: $('#searchMode'), searchCount: $('#searchCount'),
    jsonpath: $('#jsonpath'), jpStatus: $('#jpStatus'), jpSuggestions: $('#jpSuggestions'),
    pathDisplay: $('#pathDisplay'), toast: $('#toast'), urlPreview: $('#urlPreview'),
    authType: $('#authType'), authToken: $('#authToken'), authUser: $('#authUser'), authPass: $('#authPass'), authDot: $('#authDot'),
    workspace: $('#workspace'), splitter: $('#splitter'),
  };

  const state = {
    params: [],
    headers: [],
    data: undefined,     // full parsed document
    hasData: false,
    view: undefined,     // document after the JSONPath filter
    viewPaths: null,     // original paths of each filter result
    filtered: false,
    resHeaders: [],
    controller: null,
  };

  /* ================= utilities ================= */
  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function debounce(fn, ms) {
    let t;
    return function (...a) { clearTimeout(t); t = setTimeout(() => fn.apply(this, a), typeof ms === 'function' ? ms() : ms); };
  }
  let toastTimer;
  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('show'), 1800);
  }
  function byteLen(s) { return new Blob([s]).size; }
  function formatBytes(n) {
    if (n == null) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
  }
  function formatMs(ms) { return ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(2) + ' s'; }
  async function copyText(text, label) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); ta.remove();
    }
    toast(label || 'Copied');
  }
  function typeOf(v) {
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'array';
    return typeof v;
  }
  function stringify(v, indent) {
    const s = JSON.stringify(v, null, indent);
    return s === undefined ? String(v) : s;
  }
  function setEditorText(text) {
    el.input.focus();
    if (text.length < 500000) {
      el.input.select();
      if (document.execCommand && document.execCommand('insertText', false, text)) { onInputChanged(); return; }
    }
    el.input.value = text;
    onInputChanged();
  }

  /* ================= tabs ================= */
  $$('.tabs').forEach((nav) => nav.addEventListener('click', (e) => {
    const b = e.target.closest('.tab');
    if (!b || !b.dataset.tab) return;
    activateTab(nav.dataset.group, b.dataset.tab);
  }));
  function activateTab(group, name) {
    $$(`.tabs[data-group="${group}"] .tab`).forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
    $$(`.tab-panel[data-group="${group}"]`).forEach((p) => p.classList.toggle('active', p.dataset.panel === name));
  }

  /* ================= editor ================= */
  function updateGutter() {
    let n = 1;
    const v = el.input.value;
    for (let i = 0; i < v.length; i++) if (v.charCodeAt(i) === 10) n++;
    if (n === el.gutter._n) return;
    el.gutter._n = n;
    let s = '';
    for (let i = 1; i <= n; i++) s += i + '\n';
    el.gutter.textContent = s;
    el.gutter.scrollTop = el.input.scrollTop;
  }
  el.input.addEventListener('scroll', () => { el.gutter.scrollTop = el.input.scrollTop; });
  el.input.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      document.execCommand('insertText', false, '  ');
    }
  });

  const liveParse = debounce(() => { if (!hasUrl()) parseInput(); }, () => (el.input.value.length > 1e6 ? 900 : 250));
  function onInputChanged() {
    updateGutter();
    saveState();
    liveParse();
  }
  el.input.addEventListener('input', onInputChanged);

  function selectInEditor(pos) {
    activateTab('req', 'body');
    el.input.focus();
    el.input.setSelectionRange(pos, Math.min(pos + 1, el.input.value.length));
    const line = el.input.value.slice(0, pos).split('\n').length;
    el.input.scrollTop = Math.max(0, (line - 5) * 20);
  }

  /* toolbar actions */
  $$('[data-action]').forEach((b) => b.addEventListener('click', () => actions[b.dataset.action]()));
  const actions = {
    beautify() {
      const r = SmartJSON.parse(el.input.value, { nested: false });
      if (!r.ok) return toast(r.empty ? 'Nothing to format' : 'Cannot format: ' + r.error.message);
      setEditorText(stringify(r.value, 2));
    },
    minify() {
      const r = SmartJSON.parse(el.input.value, { nested: false });
      if (!r.ok) return toast(r.empty ? 'Nothing to minify' : 'Cannot minify: ' + r.error.message);
      setEditorText(stringify(r.value));
    },
    unescape() {
      let t = el.input.value.trim();
      if (!t) return toast('Nothing to unescape');
      let out = null;
      try {
        const v = JSON.parse(t);
        if (typeof v === 'string') out = v;
      } catch (e) { /* not a JSON string literal */ }
      if (out === null) {
        if ((t[0] === "'" || t[0] === '"') && t[t.length - 1] === t[0]) t = t.slice(1, -1);
        if (t.indexOf('\\') === -1) return toast('No escape slashes found');
        out = SmartJSON.unescapeOnce(t);
      }
      const r = SmartJSON.parse(out, { nested: false });
      setEditorText(r.ok && typeof r.value === 'object' ? stringify(r.value, 2) : out);
      toast('Removed escape slashes');
    },
    escape() {
      const r = SmartJSON.parse(el.input.value, { nested: false });
      const src = r.ok ? stringify(r.value) : el.input.value;
      setEditorText(JSON.stringify(src));
      toast('Escaped as a JSON string');
    },
    sample() { setEditorText(SAMPLE); },
    clear() { state.sourceFile = null; setEditorText(''); },
  };

  /* ================= key/value editors (params, headers) ================= */
  function renderKV(kind) {
    const rows = state[kind];
    const box = $('#' + kind + 'Kv');
    box.innerHTML = '';
    rows.forEach((r, idx) => {
      const row = document.createElement('div');
      row.className = 'kv-row' + (r.on ? '' : ' off');
      row.innerHTML = '<input type="checkbox" title="Enable / disable">' +
        '<input type="text" class="k" placeholder="name" spellcheck="false" autocomplete="off">' +
        '<input type="text" class="v" placeholder="value" spellcheck="false" autocomplete="off">' +
        '<button class="icon del" title="Remove">✕</button>';
      const [cb, k, v] = row.querySelectorAll('input');
      cb.checked = r.on; k.value = r.key; v.value = r.value;
      cb.addEventListener('change', () => { r.on = cb.checked; row.classList.toggle('off', !r.on); kvChanged(); });
      k.addEventListener('input', () => { r.key = k.value; kvChanged(); });
      v.addEventListener('input', () => { r.value = v.value; kvChanged(); });
      row.querySelector('.del').addEventListener('click', () => { rows.splice(idx, 1); renderKV(kind); kvChanged(); });
      box.appendChild(row);
    });
  }
  function kvChanged() {
    $('#paramsCount').textContent = state.params.filter((p) => p.on && p.key.trim()).length;
    $('#headersCount').textContent = state.headers.filter((p) => p.on && p.key.trim()).length;
    updateUrlPreview();
    saveState();
  }
  $$('[data-add]').forEach((b) => b.addEventListener('click', () => {
    const kind = b.dataset.add;
    const panel = b.closest('.tab-panel');
    if (panel.classList.contains('bulk-on')) toggleBulk(kind);
    state[kind].push({ on: true, key: '', value: '' });
    renderKV(kind);
    kvChanged();
    const inputs = $$('#' + kind + 'Kv .k');
    if (inputs.length) inputs[inputs.length - 1].focus();
  }));
  $$('[data-clear]').forEach((b) => b.addEventListener('click', () => {
    const kind = b.dataset.clear;
    state[kind] = [];
    $('#' + kind + 'Bulk').value = '';
    renderKV(kind);
    kvChanged();
  }));
  $$('[data-bulk]').forEach((b) => b.addEventListener('click', () => toggleBulk(b.dataset.bulk)));
  function toggleBulk(kind) {
    const panel = $(`.tab-panel[data-panel="${kind}"]`);
    const ta = $('#' + kind + 'Bulk');
    const btn = $(`[data-bulk="${kind}"]`);
    if (panel.classList.contains('bulk-on')) {
      state[kind] = ta.value.split('\n').map((line) => {
        let t = line.trim();
        if (!t) return null;
        let on = true;
        if (t.startsWith('//')) { on = false; t = t.slice(2).trim(); }
        const i = t.indexOf(':');
        return i < 0 ? { on, key: t, value: '' } : { on, key: t.slice(0, i).trim(), value: t.slice(i + 1).trim() };
      }).filter(Boolean);
      panel.classList.remove('bulk-on');
      btn.textContent = 'Bulk edit';
      renderKV(kind);
      kvChanged();
    } else {
      ta.value = state[kind].map((r) => (r.on ? '' : '// ') + r.key + ': ' + r.value).join('\n');
      panel.classList.add('bulk-on');
      btn.textContent = 'Key / value edit';
      ta.focus();
    }
  }

  /* ================= auth ================= */
  function updateAuthUI() {
    const t = el.authType.value;
    $$('.auth-fields').forEach((f) => f.classList.toggle('show', f.dataset.auth === t));
    el.authDot.classList.toggle('on', t !== 'none');
  }
  el.authType.addEventListener('change', () => { updateAuthUI(); saveState(); });
  [el.authToken, el.authUser, el.authPass].forEach((i) => i.addEventListener('input', saveState));

  /* ================= url ================= */
  function hasUrl() { return el.url.value.trim() !== ''; }
  function buildUrl() {
    let u = el.url.value.trim();
    if (!u) return '';
    if (!/^[a-z][a-z\d+\-.]*:\/\//i.test(u)) {
      u = (/^(localhost|127\.|0\.0\.0\.0|\[::1\]|192\.168\.|10\.)/i.test(u) ? 'http://' : 'https://') + u;
    }
    const ps = state.params.filter((p) => p.on && p.key.trim());
    if (!ps.length) return u;
    let hash = '';
    const h = u.indexOf('#');
    if (h >= 0) { hash = u.slice(h); u = u.slice(0, h); }
    const qs = ps.map((p) => encodeURIComponent(p.key.trim()) + '=' + encodeURIComponent(p.value)).join('&');
    const sep = u.includes('?') ? (/[?&]$/.test(u) ? '' : '&') : '?';
    return u + sep + qs + hash;
  }
  function updateUrlPreview() { el.urlPreview.textContent = buildUrl() || '—'; }
  function updateSendLabel() {
    el.send.textContent = state.controller ? 'Cancel' : hasUrl() ? 'Send' : 'Parse';
    el.send.classList.toggle('cancel', !!state.controller);
  }
  el.url.addEventListener('input', () => { updateSendLabel(); updateUrlPreview(); saveState(); });
  el.url.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); run(); } });
  el.method.addEventListener('change', saveState);

  function run() {
    if (state.controller) { state.controller.abort(); return; }
    if (hasUrl()) sendRequest(); else parseInput();
  }
  el.send.addEventListener('click', run);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); run(); }
  });

  /* ================= response meta ================= */
  function setMeta(status, ms, bytes, source) {
    state.lastMeta = { status: { label: status.label, cls: status.cls || '' }, ms, bytes, source };
    el.statusPill.textContent = status.label;
    el.statusPill.className = 'pill ' + (status.cls || '');
    el.timePill.textContent = ms != null ? formatMs(ms) : '';
    el.timePill.classList.toggle('hidden', ms == null);
    el.sizePill.textContent = formatBytes(bytes);
    el.sizePill.classList.toggle('hidden', bytes == null);
    el.sourceLabel.textContent = source || '';
    el.sourceLabel.title = source || '';
  }
  function statusClass(code) {
    if (code >= 200 && code < 300) return 'ok';
    if (code >= 300 && code < 400) return 'redirect';
    if (code >= 400 && code < 500) return 'warn';
    return 'err';
  }
  const STATUS_TEXT = {
    200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No Content', 301: 'Moved Permanently', 302: 'Found',
    304: 'Not Modified', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found',
    405: 'Method Not Allowed', 409: 'Conflict', 415: 'Unsupported Media Type', 422: 'Unprocessable Entity',
    429: 'Too Many Requests', 500: 'Internal Server Error', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout',
  };
  function renderResHeaders() {
    el.resHeaders.innerHTML = state.resHeaders.length
      ? state.resHeaders.map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(v)}</td></tr>`).join('')
      : '<tr><td colspan="2" style="color:var(--muted)">No headers</td></tr>';
    el.resHeadersCount.textContent = state.resHeaders.length;
  }

  /* ================= parse ================= */
  function parseInput() {
    const text = el.input.value;
    state.resHeaders = [];
    renderResHeaders();
    if (!text.trim()) {
      setInputStatus('', '');
      setMeta({ label: 'Ready' }, null, null, '');
      clearData();
      showPlaceholder('{ }', 'Paste JSON on the left — or enter a URL and press <b>Send</b> to call an API.');
      return;
    }
    const t0 = performance.now();
    const r = SmartJSON.parse(text, { nested: el.nested.checked });
    const ms = performance.now() - t0;
    if (r.ok) {
      const warn = r.fixes.some((f) => f.startsWith('⚠'));
      setInputStatus(warn ? 'warn' : 'ok', (warn ? '✓ Parsed' : '✓ Valid JSON') + (r.fixes.length ? ' — ' + r.fixes.join(' · ') : ''));
      setMeta({ label: 'Parsed', cls: 'ok' }, ms, byteLen(text), 'Parsed from input');
      setMarks(r.marks);
      showData(r.value);
      showRemoved(r.removed);
    } else {
      setInputStatus('err', '✕ ' + r.error.message);
      setMeta({ label: 'Invalid JSON', cls: 'err' }, null, byteLen(text), 'Parsed from input');
      clearData();
      showParseError(text, r.error);
    }
  }
  function setInputStatus(cls, text) {
    el.inputStatus.className = 'statusline ' + cls;
    el.inputStatus.textContent = '';
    // corrections (⚠ …) are shown red and bold
    text.split(/( — | · )/).forEach((part) => {
      const sp = document.createElement('span');
      sp.textContent = part;
      if (part.startsWith('⚠')) sp.className = 'fix-strong';
      el.inputStatus.appendChild(sp);
    });
  }

  /* ================= API request ================= */
  async function sendRequest() {
    state.sourceFile = null; // an API response is not the folder file's result
    let url;
    try { url = buildUrl(); new URL(url); } catch (e) { toast('That URL is not valid'); return; }
    const method = el.method.value;
    const headers = new Headers();
    for (const h of state.headers) {
      if (!h.on || !h.key.trim()) continue;
      try { headers.append(h.key.trim(), h.value); } catch (e) { toast(`Invalid header "${h.key}"`); return; }
    }
    const authType = el.authType.value;
    if (authType === 'bearer' && el.authToken.value.trim()) headers.set('Authorization', 'Bearer ' + el.authToken.value.trim());
    if (authType === 'basic') headers.set('Authorization', 'Basic ' + btoa(unescape(encodeURIComponent(el.authUser.value + ':' + el.authPass.value))));

    let body;
    let notice = '';
    const text = el.input.value;
    if (text.trim()) {
      if (method === 'GET' || method === 'HEAD') {
        notice = `Browsers cannot send a body with ${method} requests, so the body was not sent.`;
      } else {
        let isJson = false;
        try { JSON.parse(text); body = text; isJson = true; } catch (e) {
          const r = SmartJSON.parse(text, { nested: false });
          if (r.ok) { body = JSON.stringify(r.value); isJson = true; } else body = text;
        }
        if (!headers.has('Content-Type')) headers.set('Content-Type', isJson ? 'application/json' : 'text/plain');
      }
    }

    state.controller = new AbortController();
    updateSendLabel();
    setMeta({ label: 'Sending…', cls: 'pending' }, null, null, `${method} ${url}`);
    el.tree.innerHTML = '<div class="placeholder"><div class="spinner"></div>Waiting for response…</div>';
    el.raw.textContent = '';
    const t0 = performance.now();
    try {
      const res = await fetch(url, { method, headers, body, signal: state.controller.signal, redirect: 'follow' });
      const buf = await res.arrayBuffer();
      const ms = performance.now() - t0;
      const out = new TextDecoder().decode(buf);
      state.resHeaders = [...res.headers.entries()];
      renderResHeaders();
      setMeta({ label: `${res.status} ${res.statusText || STATUS_TEXT[res.status] || ''}`.trim(), cls: statusClass(res.status) },
        ms, buf.byteLength, `${method} ${res.url || url}`);
      if (!out.trim()) {
        clearData();
        showPlaceholder('∅', 'The response has no body.' + (notice ? `<br><span class="notice">${escapeHtml(notice)}</span>` : ''));
        return;
      }
      const r = SmartJSON.parse(out, { nested: el.nested.checked });
      if (r.ok && r.value !== null && typeof r.value === 'object') { setMarks(r.marks); showData(r.value); showRemoved(r.removed); }
      else showText(out, res.headers.get('content-type'));
      if (notice) toast(notice);
      saveState(); // keep the response for next time (when "Remember input" is on)
    } catch (e) {
      clearData();
      if (e.name === 'AbortError') {
        setMeta({ label: 'Cancelled', cls: 'err' }, performance.now() - t0, null, `${method} ${url}`);
        showPlaceholder('⏹', 'Request cancelled.');
      } else {
        setMeta({ label: 'Error', cls: 'err' }, performance.now() - t0, null, `${method} ${url}`);
        showRequestError(e, url);
      }
    } finally {
      state.controller = null;
      updateSendLabel();
    }
  }

  /* ================= result views ================= */
  /* input file opened from the chosen folder: offer to save the parsed result next to it */
  function updateSaveResultBtn() {
    const b = $('#saveResultBtn');
    const show = !!(state.sourceFile && state.hasData);
    b.classList.toggle('hidden', !show);
    if (show) {
      b.title = `Save the ${state.filtered ? 'filtered' : 'parsed'} result to the folder (you can change the file name)`;
    }
  }
  function clearData() {
    state.data = undefined; state.view = undefined; state.hasData = false; state.filtered = false; state.viewPaths = null;
    state.lastText = null;
    state.marks = null;
    setTimeout(updateSaveResultBtn);
    showRemoved(null);
    el.raw.textContent = '';
    el.jpStatus.textContent = '';
    clearSearchUI();
    writeLiveSession();
  }
  /* text that was cut away to get valid JSON */
  const removedEl = { box: $('#removedBox'), body: $('#removedBody'), count: $('#removedCount'), toggle: $('#removedToggle') };
  let removedText = '';
  function showRemoved(removed) {
    const parts = removed ? [['Before the JSON', removed.before], ['After the JSON', removed.after]].filter((p) => p[1]) : [];
    removedText = parts.map((p) => p[1]).join('\n\n');
    removedEl.box.classList.toggle('hidden', !parts.length);
    if (!parts.length) return;
    const n = parts.reduce((a, p) => a + p[1].length, 0);
    removedEl.count.textContent = `(${n.toLocaleString()} character${n === 1 ? '' : 's'})`;
    const open = n <= 300; // short removals are shown right away
    removedEl.body.classList.toggle('hidden', !open);
    removedEl.toggle.textContent = open ? 'Hide' : 'Show';
    removedEl.body.innerHTML = '';
    for (const [label, text] of parts) {
      const h = document.createElement('div');
      h.className = 'removed-label';
      h.textContent = label;
      const pre = document.createElement('pre');
      pre.className = 'struck';
      pre.title = 'Removed from the input — not part of the JSON';
      pre.textContent = text.length > 20000 ? text.slice(0, 20000) + '\n… (' + (text.length - 20000) + ' more characters — use Copy)' : text;
      removedEl.body.append(h, pre);
    }
  }
  removedEl.toggle.addEventListener('click', () => {
    const hidden = removedEl.body.classList.toggle('hidden');
    removedEl.toggle.textContent = hidden ? 'Show' : 'Hide';
  });
  $('#removedCopy').addEventListener('click', () => copyText(removedText, 'Copied removed text'));

  function showPlaceholder(big, html) {
    Tree.reset();
    el.tree.innerHTML = `<div class="placeholder"><div class="big">${big}</div><div>${html}</div></div>`;
  }
  function showParseError(text, err) {
    Tree.reset();
    let snippet = '';
    if (err.pos != null) {
      const lines = text.split('\n');
      const ln = err.line || 1;
      const from = Math.max(0, ln - 3);
      const to = Math.min(lines.length, ln + 1);
      const width = String(to).length;
      for (let i = from; i < to; i++) {
        snippet += escapeHtml(String(i + 1).padStart(width) + ' | ' + lines[i].slice(0, 300)) + '\n';
        if (i === ln - 1) snippet += ' '.repeat(width + 3 + (err.col || 1) - 1) + '<span class="caret">^</span>\n';
      }
    }
    el.tree.innerHTML = `<div class="error-box"><h4>Could not parse the input</h4>
      <p>${escapeHtml(err.message)}</p>
      ${snippet ? `<pre>${snippet}</pre>` : ''}
      ${err.pos != null ? '<button id="gotoErr">Go to error</button>' : ''}
      <ul><li>Escaped JSON like <code>{\\"type\\": \\"CHILD\\"}</code>, quoted strings and Python dicts are fixed automatically.</li>
      <li>Try <b>Unescape \\"</b> or <b>Beautify</b> in the input toolbar.</li></ul></div>`;
    const btn = $('#gotoErr');
    if (btn) btn.addEventListener('click', () => selectInEditor(err.pos));
  }
  function showRequestError(e, url) {
    Tree.reset();
    let mixed = false;
    try {
      const u = new URL(url);
      mixed = location.protocol === 'https:' && u.protocol === 'http:' && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname);
    } catch (x) { /* ignore */ }
    el.tree.innerHTML = `<div class="error-box"><h4>Request failed</h4>
      <p>${escapeHtml(e.message || String(e))}</p>
      <p>The browser could not read the response. Common reasons:</p>
      <ul>
        <li><b>CORS</b> — the API must send <code>Access-Control-Allow-Origin</code> for <code>${escapeHtml(location.origin)}</code>
          (and allow your headers / method on the preflight <code>OPTIONS</code> request). For Django use <code>django-cors-headers</code>.</li>
        ${mixed ? '<li><b>Mixed content</b> — this page is HTTPS, so plain <code>http://</code> URLs are blocked (except localhost). Use an https URL.</li>' : ''}
        <li>The server is not running or the URL / port is wrong.</li>
        <li>An invalid or self-signed TLS certificate.</li>
        <li>For <code>localhost</code> APIs your browser may ask for permission to access the local network.</li>
      </ul></div>`;
  }
  function showText(text, contentType) {
    Tree.reset();
    state.data = undefined; state.view = undefined; state.hasData = false;
    el.tree.innerHTML = `<div class="notice">Response is not JSON${contentType ? ' (' + escapeHtml(contentType) + ')' : ''} — showing it as text.</div><pre class="text-body"></pre>`;
    $('.text-body', el.tree).textContent = text;
    el.raw.textContent = text;
    state.lastText = text;
    writeLiveSession();
  }
  function setMarks(m) {
    state.marks = m ? { open: new Set(m.open), close: new Set(m.close), keys: new Set(m.keys), str: new Set(m.str) } : null;
  }
  function showData(value) {
    state.lastText = null;
    state.data = value;
    state.hasData = true;
    buildSuggestions(value);
    applyJsonPath();
  }

  function renderView() {
    updateSaveResultBtn();
    if (!state.hasData) return;
    Tree.render(state.view);
    const pretty = stringify(state.view, 2);
    el.raw.innerHTML = pretty.length > 3e6 ? escapeHtml(pretty) : highlightJson(pretty);
    if (el.search.value.trim()) runSearch(false);
    else clearSearchUI();
    writeLiveSession();
  }
  function highlightJson(str) {
    return escapeHtml(str).replace(
      /("(?:\\u[0-9a-fA-F]{4}|\\[^u]|[^\\"])*")(\s*:)?|\b(true|false)\b|\bnull\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
      (m, s, colon, b) => {
        if (s) return colon ? `<span class="key">${s}</span>${colon}` : `<span class="str">${s}</span>`;
        if (b) return `<span class="bool">${m}</span>`;
        if (m === 'null') return `<span class="null">${m}</span>`;
        return `<span class="num">${m}</span>`;
      });
  }

  /* ================= tree ================= */
  const Tree = (() => {
    const root = el.tree;
    let nodeMap = new Map();
    const key = (p) => JSON.stringify(p);
    const tools = document.createElement('div');
    tools.className = 'line-tools';
    tools.innerHTML = '<button data-t="path">Copy path</button><button data-t="value">Copy value</button><button data-t="filter">Filter</button>';
    let toolsNode = null;

    function span(cls, text) {
      const s = document.createElement('span');
      s.className = cls;
      s.textContent = text;
      return s;
    }
    function valueEl(v) {
      const t = typeOf(v);
      let e;
      if (t === 'string') {
        e = document.createElement(/^https?:\/\/[^\s"]+$/.test(v) ? 'a' : 'span');
        if (e.tagName === 'A') { e.href = v; e.target = '_blank'; e.rel = 'noopener noreferrer'; }
        e.className = 'val str';
        e.textContent = JSON.stringify(v);
      } else {
        e = span('val ' + (t === 'number' ? 'num' : t === 'boolean' ? 'bool' : 'null'), t === 'null' ? 'null' : String(v));
      }
      return e;
    }

    function build(k, value, path, depth, isLast, limit) {
      const node = document.createElement('div');
      node.className = 'node';
      node._path = path;
      node._value = value;
      node._depth = depth;
      nodeMap.set(key(path), node);

      const line = document.createElement('div');
      line.className = 'line';
      line.appendChild(span('tog', ''));
      const mk = state.marks ? JSON.stringify(fullPath(path)) : null;
      const fixed = (set, elm, title) => {
        if (mk && state.marks[set].has(mk)) { elm.classList.add('fixed'); elm.title = title; }
        return elm;
      };
      if (k !== null) {
        if (typeof k === 'number') line.appendChild(span('idx', String(k)));
        else line.appendChild(fixed('keys', span('key', JSON.stringify(k)), 'Placeholder key — this value had no key in the input'));
        line.appendChild(span('colon', ': '));
      }
      node.appendChild(line);

      const t = typeOf(value);
      if (t === 'object' || t === 'array') {
        const isArr = t === 'array';
        const keys = isArr ? null : Object.keys(value);
        const size = isArr ? value.length : keys.length;
        node._keys = keys;
        node._size = size;
        node._rendered = 0;
        node.classList.add('container');
        const bc = 'br b' + (depth % 4);
        const [o, c] = isArr ? ['[', ']'] : ['{', '}'];
        const ADDED_OPEN = `Added '${o}' — it was missing in the input`;
        const ADDED_CLOSE = `Added '${c}' — it was missing in the input`;
        line.appendChild(fixed('open', span(bc, o), ADDED_OPEN));
        const sumEl = span('summary', '');
        sumEl.dataset.summary = `↔ ${size} ↦`;
        line.appendChild(sumEl);
        line.appendChild(fixed('close', span(bc + ' close-inline', c), ADDED_CLOSE));
        if (!isLast) line.appendChild(span('comma inline-comma', ','));
        line.appendChild(span('meta', isArr ? `${size} item${size === 1 ? '' : 's'}` : `${size} key${size === 1 ? '' : 's'}`));
        const children = document.createElement('div');
        children.className = 'children';
        node.appendChild(children);
        node._children = children;
        const close = document.createElement('div');
        close.className = 'line close';
        close.appendChild(fixed('close', span(bc, c), ADDED_CLOSE));
        if (!isLast) close.appendChild(span('comma', ','));
        node.appendChild(close);
        if (size === 0) node.classList.add('empty', 'collapsed');
        else if (depth < limit) expand(node, limit);
        else node.classList.add('collapsed');
      } else {
        line.appendChild(valueEl(value));
        if (mk && state.marks.str.has(mk)) {
          const cut = span('fixed cut-mark', ' ✂ cut off');
          cut.title = 'This text was cut off in the input — the closing quote was added';
          line.lastChild.classList.add('fixed-str');
          line.appendChild(cut);
        }
        if (!isLast) line.appendChild(span('comma', ','));
      }
      return node;
    }

    function renderChunk(node, limit) {
      const v = node._value;
      const keys = node._keys;
      const start = node._rendered;
      const end = Math.min(node._size, start + CHUNK);
      const frag = document.createDocumentFragment();
      for (let i = start; i < end; i++) {
        const k = keys ? keys[i] : i;
        frag.appendChild(build(k, v[k], node._path.concat([k]), node._depth + 1, i === node._size - 1, limit));
      }
      const more = node._children.lastElementChild;
      if (more && more.classList.contains('more')) more.remove();
      node._children.appendChild(frag);
      node._rendered = end;
      if (end < node._size) {
        const b = document.createElement('button');
        b.className = 'more';
        b.textContent = `Show ${Math.min(CHUNK, node._size - end)} more (${node._size - end} remaining)`;
        b.addEventListener('click', () => renderChunk(node, node._depth + 1));
        node._children.appendChild(b);
      }
    }
    function expand(node, limit) {
      if (!node._size) return;
      if (!node._rendered) renderChunk(node, limit == null ? node._depth + 1 : limit);
      node.classList.remove('collapsed');
    }
    function collapse(node) { if (node._size) node.classList.add('collapsed'); }
    function ensureRendered(node, k) {
      const idx = node._keys ? node._keys.indexOf(k) : k;
      if (idx < 0) return;
      while (node._rendered <= idx) renderChunk(node, node._depth + 1);
    }
    function expandDeep(node, budget) {
      if (!node._size || budget.n <= 0) return;
      expand(node, Infinity);
      for (const child of node._children.children) {
        if (child._size) { budget.n--; expandDeep(child, budget); }
      }
    }

    function countNodes(v, max) {
      let n = 0;
      (function walk(x) {
        if (n > max) return;
        n++;
        if (x && typeof x === 'object') {
          if (Array.isArray(x)) { for (let i = 0; i < x.length && n <= max; i++) walk(x[i]); }
          else for (const k in x) { if (n > max) break; walk(x[k]); }
        }
      })(v);
      return n;
    }

    function reset() {
      nodeMap = new Map();
      toolsNode = null;
      root.innerHTML = '';
    }
    function render(data) {
      reset();
      const limit = countNodes(data, AUTO_EXPAND_LIMIT) <= AUTO_EXPAND_LIMIT ? Infinity : 2;
      root.appendChild(build(null, data, [], 0, true, limit));
      root.appendChild(tools);
      tools.classList.remove('show');
    }
    function reveal(path) {
      let node = nodeMap.get('[]');
      if (!node) return null;
      for (let d = 0; d < path.length; d++) {
        expand(node);
        ensureRendered(node, path[d]);
        node = nodeMap.get(key(path.slice(0, d + 1)));
        if (!node) return null;
      }
      return node;
    }
    function expandAll() {
      const r = nodeMap.get('[]');
      if (!r) return;
      const budget = { n: 20000 };
      expandDeep(r, budget);
      if (budget.n <= 0) toast('Document is very large — expanded the first 20,000 nodes');
    }
    function collapseAll() {
      const r = nodeMap.get('[]');
      if (!r) return;
      $$('.node.container', root).forEach((n) => { if (n !== r) collapse(n); });
      expand(r);
      root.scrollTop = 0;
    }

    /* ---- events ---- */
    root.addEventListener('click', (e) => {
      const t = e.target;
      if (t.closest('.line-tools')) return;
      const line = t.closest('.line');
      if (!line) return;
      const node = line.parentElement;
      if (t.classList.contains('key') || t.classList.contains('idx')) {
        copyText(fullPathString(node._path), 'Copied path ' + fullPathString(node._path));
        return;
      }
      if (node.classList.contains('container') && (t.classList.contains('tog') || t.classList.contains('summary') || t.classList.contains('br'))) {
        if (node.classList.contains('collapsed')) {
          if (e.shiftKey || e.altKey) expandDeep(node, { n: 20000 }); else expand(node);
        } else collapse(node);
      }
    });
    root.addEventListener('mouseover', (e) => {
      const line = e.target.closest('.line');
      if (!line || line.classList.contains('close') || !root.contains(line)) return;
      const node = line.parentElement;
      if (!node._path) return;
      el.pathDisplay.textContent = fullPathString(node._path);
      toolsNode = node;
      tools.style.top = (line.offsetTop + 1) + 'px';
      tools.classList.add('show');
    });
    root.addEventListener('mouseleave', () => tools.classList.remove('show'));

    function selectedLineText(line, range) {
      let out = '';
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT, {
        acceptNode(tn) {
          const p = tn.parentElement;
          if (!p || p.closest('.tog, .summary, .meta, .cut-mark, .line-tools')) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      let tn;
      while ((tn = walker.nextNode())) {
        if (!range.intersectsNode(tn)) continue;
        const start = tn === range.startContainer ? range.startOffset : 0;
        const end = tn === range.endContainer ? range.endOffset : tn.nodeValue.length;
        if (end > start) out += tn.nodeValue.slice(start, end);
      }
      return out;
    }

    function collapsedTriggerTouched(node, range) {
      if (!node.classList.contains('container') || !node.classList.contains('collapsed') || !node._size) return false;
      const line = node.firstElementChild;
      if (!line || !range.intersectsNode(line)) return false;
      const openBr = line.querySelector(':scope > .br:not(.close-inline)');
      const sum = line.querySelector(':scope > .summary');
      const closeBr = line.querySelector(':scope > .close-inline');
      return (openBr && range.intersectsNode(openBr))
        || (sum && range.intersectsNode(sum))
        || (closeBr && range.intersectsNode(closeBr));
    }

    function minSelectedDepth(node, range) {
      if (!range.intersectsNode(node)) return Infinity;
      const line = node.firstElementChild;
      let min = Infinity;
      if (line && range.intersectsNode(line) && selectedLineText(line, range)) min = Math.min(min, node._depth);
      if (collapsedTriggerTouched(node, range)) min = Math.min(min, node._depth);
      if (node._children && !node.classList.contains('collapsed') && range.intersectsNode(node._children)) {
        for (const ch of node._children.children) {
          if (ch.classList && ch.classList.contains('node')) min = Math.min(min, minSelectedDepth(ch, range));
        }
      }
      return min;
    }

    function collectSelectionLines(node, range, baseDepth, lines) {
      if (!range.intersectsNode(node)) return;
      const line = node.firstElementChild;
      if (collapsedTriggerTouched(node, range)) {
        const keyEl = line.querySelector(':scope > .key');
        const includeKey = !!(keyEl && range.intersectsNode(keyEl) && selectedLineText(keyEl, range));
        const k = node._path.length ? node._path[node._path.length - 1] : null;
        const commaEl = line.querySelector(':scope > .inline-comma');
        const includeComma = !!(commaEl && range.intersectsNode(commaEl) && selectedLineText(commaEl, range));
        const indent = '  '.repeat(Math.max(0, node._depth - baseDepth));
        let json = stringify(node._value, 2);
        if (indent) json = json.split('\n').map((l, i) => (i === 0 ? l : indent + l)).join('\n');
        const prefix = includeKey && typeof k === 'string' ? JSON.stringify(k) + ': ' : '';
        lines.push({ text: indent + prefix + json + (includeComma ? ',' : ''), singleNoKeyComma: !includeKey && includeComma });
        return;
      }
      if (line && range.intersectsNode(line)) {
        const txt = selectedLineText(line, range);
        if (txt) {
          const indent = '  '.repeat(Math.max(0, node._depth - baseDepth));
          lines.push({ text: indent + txt });
        }
      }
      if (node._children && range.intersectsNode(node._children)) {
        for (const ch of node._children.children) {
          if (ch.classList && ch.classList.contains('node')) collectSelectionLines(ch, range, baseDepth, lines);
        }
      }
      const closeLine = node.lastElementChild;
      if (closeLine && closeLine !== line && closeLine.classList.contains('close') && range.intersectsNode(closeLine)) {
        const txt = selectedLineText(closeLine, range);
        if (txt) {
          const indent = '  '.repeat(Math.max(0, node._depth - baseDepth));
          lines.push({ text: indent + txt });
        }
      }
    }

    root.addEventListener('copy', (e) => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount || !e.clipboardData) return;
      const range = sel.getRangeAt(0);
      if (!range.intersectsNode(root)) return;
      const collapsedNodes = $$('.node.container.collapsed', root);
      if (!collapsedNodes.some((n) => collapsedTriggerTouched(n, range))) return;
      const rootNode = nodeMap.get('[]');
      if (!rootNode) return;
      const baseDepth = minSelectedDepth(rootNode, range);
      if (!Number.isFinite(baseDepth)) return;
      const lines = [];
      collectSelectionLines(rootNode, range, baseDepth, lines);
      if (!lines.length) return;
      if (lines.length === 1 && lines[0].singleNoKeyComma) lines[0].text = lines[0].text.replace(/,$/, '');
      e.clipboardData.setData('text/plain', lines.map((l) => l.text).join('\n'));
      e.preventDefault();
    });
    tools.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b || !toolsNode) return;
      const p = fullPathString(toolsNode._path);
      if (b.dataset.t === 'path') copyText(p, 'Copied path ' + p);
      else if (b.dataset.t === 'value') {
        const v = toolsNode._value;
        copyText(typeof v === 'string' ? v : stringify(v, 2), 'Copied value');
      } else if (b.dataset.t === 'filter') {
        el.jsonpath.value = p;
        applyJsonPath();
        saveState();
      }
    });

    return { render, reset, reveal, expandAll, collapseAll };
  })();

  function fullPath(path) {
    if (state.filtered && state.viewPaths && path.length) {
      const base = state.viewPaths[path[0]];
      if (base) return base.concat(path.slice(1));
    }
    return path;
  }
  function fullPathString(path) {
    if (state.filtered && !path.length) return el.jsonpath.value.trim();
    return JSONPath.formatPath(fullPath(path));
  }

  $('#expandAll').addEventListener('click', () => Tree.expandAll());
  $('#collapseAll').addEventListener('click', () => Tree.collapseAll());
  $('#copyResult').addEventListener('click', () => {
    if (state.hasData) copyText(stringify(state.view, 2), 'Copied JSON');
    else if (el.raw.textContent) copyText(el.raw.textContent, 'Copied response');
    else toast('Nothing to copy');
  });
  $('#downloadResult').addEventListener('click', () => {
    const text = state.hasData ? stringify(state.view, 2) : el.raw.textContent;
    if (!text) return toast('Nothing to download');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: state.hasData ? 'application/json' : 'text/plain' }));
    a.download = state.hasData ? 'result.json' : 'response.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

  /* ================= search ================= */
  const search = { matches: [], cur: -1, q: '' };
  const MAX_MATCHES = 5000;
  const MAX_MARKED = 800;

  function findMatches(data, q, mode) {
    const out = [];
    (function walk(v, path) {
      if (out.length >= MAX_MATCHES || v === null || typeof v !== 'object') return;
      const isArr = Array.isArray(v);
      const keys = isArr ? null : Object.keys(v);
      const n = isArr ? v.length : keys.length;
      for (let i = 0; i < n && out.length < MAX_MATCHES; i++) {
        const k = isArr ? i : keys[i];
        const cv = v[k];
        const p = path.concat([k]);
        if (mode !== 'values' && !isArr && k.toLowerCase().includes(q)) out.push({ path: p, where: 'key' });
        if (mode !== 'keys' && (cv === null || typeof cv !== 'object') && String(cv).toLowerCase().includes(q)) out.push({ path: p, where: 'value' });
        walk(cv, p);
      }
    })(data, []);
    return out;
  }
  function markText(elm, q) {
    if (!elm) return;
    if (!elm.classList.contains('has-mark')) elm._orig = elm.textContent;
    const text = elm._orig;
    const lower = text.toLowerCase();
    let html = '';
    let i = 0;
    let j;
    while ((j = lower.indexOf(q, i)) !== -1) {
      html += escapeHtml(text.slice(i, j)) + '<mark>' + escapeHtml(text.slice(j, j + q.length)) + '</mark>';
      i = j + q.length;
    }
    html += escapeHtml(text.slice(i));
    elm.innerHTML = html;
    elm.classList.add('has-mark');
  }
  function markMatch(m) {
    const node = Tree.reveal(m.path);
    if (!node) return null;
    const line = node.firstElementChild;
    m.el = m.where === 'key' ? line.querySelector(':scope > .key') : line.querySelector(':scope > .val');
    markText(m.el, search.q);
    return m.el;
  }
  function clearMarks() {
    $$('.has-mark', el.tree).forEach((s) => { s.textContent = s._orig; s.classList.remove('has-mark', 'current'); });
  }
  function clearSearchUI() {
    search.matches = []; search.cur = -1;
    el.searchCount.textContent = '';
    el.searchCount.className = 'count';
  }
  function runSearch(scroll = true) {
    clearMarks();
    clearSearchUI();
    const q = el.search.value.trim().toLowerCase();
    search.q = q;
    if (!q || !state.hasData) return;
    search.matches = findMatches(state.view, q, el.searchMode.value);
    if (!search.matches.length) {
      el.searchCount.textContent = 'No matches';
      el.searchCount.className = 'count none';
      return;
    }
    for (let i = 0; i < Math.min(search.matches.length, MAX_MARKED); i++) markMatch(search.matches[i]);
    goTo(0, scroll);
  }
  function goTo(i, scroll = true) {
    const n = search.matches.length;
    if (!n) return;
    const prev = search.matches[search.cur];
    if (prev && prev.el) prev.el.classList.remove('current');
    search.cur = ((i % n) + n) % n;
    const m = search.matches[search.cur];
    markMatch(m); // re-reveal in case it was collapsed
    if (m.el) {
      m.el.classList.add('current');
      if (scroll) m.el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
    el.searchCount.textContent = `${search.cur + 1} / ${n}${n >= MAX_MATCHES ? '+' : ''}`;
    el.searchCount.className = 'count';
  }
  el.search.addEventListener('input', debounce(() => { runSearch(); saveState(); }, 200));
  el.search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); goTo(search.cur + (e.shiftKey ? -1 : 1)); }
    if (e.key === 'Escape') { el.search.value = ''; runSearch(); }
  });
  el.searchMode.addEventListener('change', () => {
    el.search.placeholder = { keys: 'Search keys…', values: 'Search values…', both: 'Search keys & values…' }[el.searchMode.value];
    runSearch();
    saveState();
  });
  $('#nextMatch').addEventListener('click', () => goTo(search.cur + 1));
  $('#prevMatch').addEventListener('click', () => goTo(search.cur - 1));

  /* ================= JSONPath ================= */
  function applyJsonPath() {
    if (!state.hasData) return;
    const expr = el.jsonpath.value.trim();
    el.jpStatus.className = 'jp-status';
    if (!expr || expr === '$') {
      state.view = state.data; state.filtered = false; state.viewPaths = null;
      el.jpStatus.textContent = '';
    } else {
      try {
        const res = JSONPath.query(state.data, expr);
        state.view = res.map((r) => r.value);
        state.viewPaths = res.map((r) => r.path);
        state.filtered = true;
        el.jpStatus.textContent = `${res.length} result${res.length === 1 ? '' : 's'}`;
        el.jpStatus.classList.add(res.length ? 'ok' : 'warn');
      } catch (e) {
        state.view = state.data; state.filtered = false; state.viewPaths = null;
        el.jpStatus.textContent = e.message;
        el.jpStatus.title = e.message;
        el.jpStatus.classList.add('err');
      }
    }
    renderView();
  }
  el.jsonpath.addEventListener('input', debounce(() => { applyJsonPath(); saveState(); }, 220));
  el.jsonpath.addEventListener('keydown', (e) => { if (e.key === 'Escape') { el.jsonpath.value = ''; applyJsonPath(); saveState(); } });
  $('#jpClear').addEventListener('click', () => { el.jsonpath.value = ''; applyJsonPath(); saveState(); el.jsonpath.focus(); });
  $('#jpHelp').addEventListener('click', () => $('#helpDialog').showModal());

  function buildSuggestions(data) {
    const keys = new Set();
    let budget = 30000;
    (function walk(v) {
      if (budget-- <= 0 || v === null || typeof v !== 'object') return;
      if (Array.isArray(v)) { for (const x of v) { if (budget <= 0) break; walk(x); } return; }
      for (const k of Object.keys(v)) { if (keys.size < 300) keys.add(k); walk(v[k]); }
    })(data);
    const opts = [];
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      for (const k of Object.keys(data).slice(0, 50)) opts.push(JSONPath.formatPath([k]));
    }
    if (Array.isArray(data)) opts.push('$[0]', '$[*]', '$[-1]');
    for (const k of keys) opts.push('$..' + (/^[A-Za-z_$][\w$]*$/.test(k) ? k : `['${k.replace(/'/g, "\\'")}']`));
    el.jpSuggestions.innerHTML = '';
    const frag = document.createDocumentFragment();
    for (const o of [...new Set(opts)]) {
      const option = document.createElement('option');
      option.value = o;
      frag.appendChild(option);
    }
    el.jpSuggestions.appendChild(frag);
  }

  el.nested.addEventListener('change', () => { saveState(); if (!hasUrl()) parseInput(); else toast('Applies to the next response'); });

  /* ================= splitter ================= */
  el.splitter.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    el.splitter.setPointerCapture(e.pointerId);
    el.splitter.classList.add('dragging');
    const rect = el.workspace.getBoundingClientRect();
    const move = (ev) => {
      const pct = Math.min(80, Math.max(18, ((ev.clientX - rect.left) / rect.width) * 100));
      document.documentElement.style.setProperty('--left', pct + '%');
    };
    const up = () => {
      el.splitter.classList.remove('dragging');
      el.splitter.removeEventListener('pointermove', move);
      el.splitter.removeEventListener('pointerup', up);
      saveState();
    };
    el.splitter.addEventListener('pointermove', move);
    el.splitter.addEventListener('pointerup', up);
  });

  /* ================= persistence ================= */
  function saveState() { saveStateDebounced(); }
  const saveStateDebounced = debounce(writeState, 400);
  function writeState() {
    // settings are always kept; what you typed only when "Remember input" is on
    const s = {
      remember: el.remember.checked,
      nested: el.nested.checked, searchMode: el.searchMode.value,
      left: document.documentElement.style.getPropertyValue('--left'),
    };
    if (el.remember.checked) {
      Object.assign(s, {
        method: el.method.value, url: el.url.value, input: el.input.value,
        params: state.params, headers: state.headers,
        auth: { type: el.authType.value, token: el.authToken.value, user: el.authUser.value, pass: el.authPass.value },
        jsonpath: el.jsonpath.value,
      });
      // the last API response, so it is still there next time
      const m = state.lastMeta;
      if (hasUrl() && m && m.source !== 'Parsed from input' && (state.hasData || state.lastText != null)) {
        s.lastResponse = { status: m.status, timeMs: m.ms, size: m.bytes, source: m.source, headers: state.resHeaders, savedAt: Date.now() };
        if (state.hasData) s.lastResponse.json = state.data; else s.lastResponse.text = state.lastText;
      }
    }
    for (const drop of [null, 'lastResponse', 'input']) {
      if (drop) delete s[drop];
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); break; } catch (e) { /* too big: drop the largest part */ }
    }
    writeLiveSession();
  }

  function writeLiveSession() {
    const live = {
      page: PAGE_ID,
      method: el.method.value,
      url: el.url.value,
      input: el.input.value,
      params: state.params,
      headers: state.headers,
      auth: { type: el.authType.value, token: el.authToken.value, user: el.authUser.value, pass: el.authPass.value },
      nested: el.nested.checked,
      jsonpath: el.jsonpath.value,
      hasData: state.hasData,
      filtered: state.filtered,
      resHeaders: state.resHeaders,
      meta: state.lastMeta || null,
    };
    if (state.hasData) {
      live.data = state.data;
      live.view = state.view;
    } else if (state.lastText != null) {
      live.text = state.lastText;
    }
    try { sessionStorage.setItem(LIVE_KEY, JSON.stringify(live)); } catch (e) { /* ignore quota */ }
  }

  function loadState() {
    let s = null;
    try { s = JSON.parse(localStorage.getItem(STORAGE_KEY)); } catch (e) { /* ignore */ }
    if (!s) return null; // first visit: start empty
    el.remember.checked = s.remember !== false;
    el.nested.checked = s.nested !== false;
    el.searchMode.value = s.searchMode || 'keys';
    if (s.left) document.documentElement.style.setProperty('--left', s.left);
    if (s.remember === false) return null;
    el.method.value = s.method || 'GET';
    el.url.value = s.url || '';
    el.input.value = s.input || '';
    state.params = Array.isArray(s.params) ? s.params : [];
    state.headers = Array.isArray(s.headers) ? s.headers : [];
    if (s.auth) {
      el.authType.value = s.auth.type || 'none';
      el.authToken.value = s.auth.token || '';
      el.authUser.value = s.auth.user || '';
      el.authPass.value = s.auth.pass || '';
    }
    el.jsonpath.value = s.jsonpath || '';
    return s.lastResponse || null;
  }

  el.remember.addEventListener('change', () => {
    writeState();
    toast(el.remember.checked
      ? 'Your input and last result will be kept in this browser'
      : 'Not kept any more — the page will open empty next time');
  });
  window.addEventListener('beforeunload', writeState);
  window.addEventListener('pagehide', writeState);
  const compareBtn = $('#compareBtn');
  if (compareBtn) {
    compareBtn.addEventListener('click', () => {
      if (!hasUrl() && el.input.value.trim() && !state.hasData) parseInput();
      writeState();
      location.href = 'diff.html?from=pages';
    });
  }

  /* ================= snapshot API (used by storage.js) ================= */
  const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|x-api-key|api-key|apikey|x-auth-token|x-access-token|x-webhook-secret)$/i;
  function cleanRows(rows) {
    return Array.isArray(rows)
      ? rows.map((r) => ({ on: r.on !== false, key: String(r.key == null ? '' : r.key), value: String(r.value == null ? '' : r.value) }))
      : [];
  }
  window.App = {
    /** name of the folder file the input came from (null when typed / pasted / from elsewhere) */
    setSourceFile(name) { state.sourceFile = name || null; updateSaveResultBtn(); },
    getSourceFile() { return state.sourceFile || null; },
    getResult() {
      return state.hasData ? { value: state.view, filtered: state.filtered, source: state.sourceFile } : null;
    },
    toast,
    isSnapshot(o) { return !!(o && typeof o === 'object' && o.app === 'json-parser' && o.request); },
    suggestName() {
      const url = el.url.value.trim();
      if (url) {
        const seg = url.replace(/[?#].*$/, '').split('/').filter(Boolean).pop() || 'request';
        return `${el.method.value} ${seg}`.replace(/[\\/:*?"<>|]/g, '-');
      }
      const d = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      return `json ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}`;
    },
    getSnapshot(opts) {
      const o = Object.assign({ includeResponse: true, stripSecrets: true, name: '' }, opts);
      const strip = o.stripSecrets;
      const snap = {
        app: 'json-parser',
        version: 1,
        name: o.name,
        savedAt: new Date().toISOString(),
        request: {
          method: el.method.value,
          url: el.url.value,
          params: cleanRows(state.params),
          headers: cleanRows(state.headers).map((h) => (strip && SECRET_HEADER.test(h.key.trim()) ? Object.assign(h, { value: '' }) : h)),
          auth: {
            type: el.authType.value,
            token: strip ? '' : el.authToken.value,
            user: el.authUser.value,
            pass: strip ? '' : el.authPass.value,
          },
          body: el.input.value,
          nested: el.nested.checked,
          jsonpath: el.jsonpath.value,
        },
      };
      if (o.includeResponse && state.lastMeta && (state.hasData || state.lastText != null)) {
        const m = state.lastMeta;
        snap.response = { status: m.status, timeMs: m.ms, size: m.bytes, source: m.source, headers: state.resHeaders };
        if (state.hasData) snap.response.json = state.data; else snap.response.text = state.lastText;
      }
      return snap;
    },
    loadSnapshot(s) {
      const r = s.request || {};
      el.method.value = r.method || 'GET';
      el.url.value = r.url || '';
      el.input.value = r.body == null ? '' : String(r.body);
      state.params = cleanRows(r.params);
      // secrets that were left out of the file keep the value you already have in this browser
      const current = state.headers;
      state.headers = cleanRows(r.headers).map((h) => {
        if (h.value || !SECRET_HEADER.test(h.key.trim())) return h;
        const mine = current.find((c) => c.key.trim().toLowerCase() === h.key.trim().toLowerCase() && c.value);
        return mine ? Object.assign(h, { value: mine.value }) : h;
      });
      if (r.auth) {
        el.authType.value = ['none', 'bearer', 'basic'].includes(r.auth.type) ? r.auth.type : 'none';
        if (r.auth.token) el.authToken.value = r.auth.token;
        if (r.auth.user) el.authUser.value = r.auth.user;
        if (r.auth.pass) el.authPass.value = r.auth.pass;
      }
      el.nested.checked = r.nested !== false;
      el.jsonpath.value = r.jsonpath || '';
      renderKV('params');
      renderKV('headers');
      kvChanged();
      updateAuthUI();
      updateGutter();
      updateSendLabel();
      updateUrlPreview();
      activateTab('req', 'body');
      setInputStatus('', '');
      const res = s.response;
      if (res && (res.json !== undefined || res.text != null)) {
        state.resHeaders = Array.isArray(res.headers) ? res.headers : [];
        renderResHeaders();
        const when = s.savedAt ? new Date(s.savedAt).toLocaleString() : '';
        setMeta(res.status && res.status.label ? res.status : { label: 'Saved', cls: 'ok' },
          res.timeMs == null ? null : res.timeMs, res.size == null ? null : res.size,
          [res.source, when && 'saved ' + when].filter(Boolean).join(' · '));
        if (res.json !== undefined) showData(res.json); else showText(String(res.text), null);
      } else if (!hasUrl()) {
        parseInput();
      } else {
        state.resHeaders = []; renderResHeaders();
        setMeta({ label: 'Ready' }, null, null, '');
        clearData();
        showPlaceholder('↗', 'Press <b>Send</b> (or <kbd>Ctrl</kbd>+<kbd>Enter</kbd>) to call the API.');
      }
      saveState();
    },
    loadText(text) {
      state.sourceFile = null;
      let obj = null;
      try { obj = JSON.parse(text); } catch (e) { /* not strict JSON */ }
      if (this.isSnapshot(obj)) { this.loadSnapshot(obj); return 'request'; }
      activateTab('req', 'body');
      el.input.value = text;
      updateGutter();
      saveState();
      parseInput();
      return 'json';
    },
  };

  /* ================= init ================= */
  const lastResponse = loadState();
  renderKV('params');
  renderKV('headers');
  kvChanged();
  updateAuthUI();
  updateGutter();
  updateSendLabel();
  updateUrlPreview();
  if (hasUrl() && lastResponse && (lastResponse.json !== undefined || lastResponse.text != null)) {
    // the last API response from your previous visit
    state.resHeaders = Array.isArray(lastResponse.headers) ? lastResponse.headers : [];
    renderResHeaders();
    const when = lastResponse.savedAt ? ' · last result from ' + new Date(lastResponse.savedAt).toLocaleString() : '';
    setMeta(lastResponse.status && lastResponse.status.label ? lastResponse.status : { label: 'Last result', cls: 'ok' },
      lastResponse.timeMs == null ? null : lastResponse.timeMs, lastResponse.size == null ? null : lastResponse.size,
      (lastResponse.source || '') + when);
    if (lastResponse.json !== undefined) showData(lastResponse.json); else showText(String(lastResponse.text), null);
  } else if (hasUrl()) {
    showPlaceholder('↗', 'Press <b>Send</b> (or <kbd>Ctrl</kbd>+<kbd>Enter</kbd>) to call the API.<br>Clear the URL to just parse the input.');
  } else {
    parseInput();
  }
})();
