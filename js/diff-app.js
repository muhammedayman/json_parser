(function () {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

  const DIFF_STORAGE_KEY = 'json-parser-diff-v1';
  const PARSER_STORAGE_KEY = 'json-parser-state-v1';
  const CHUNK = 300;
  const AUTO_EXPAND_LIMIT = 2500;

  const SAMPLE_A = JSON.stringify({
    page: 1,
    perPage: 3,
    total: 42,
    env: 'staging',
    items: [
      { id: 101, name: 'Big Bus Classic', price: 45.0, currency: 'USD', active: true },
      { id: 102, name: 'Night Tour', price: 32.5, currency: 'USD', active: true, tags: ['evening', 'popular'] },
      { id: 103, name: 'River Cruise', price: 28.0, currency: 'USD', active: false },
    ],
    meta: { requestId: 'req-001', cached: false },
  }, null, 2);

  const SAMPLE_B = JSON.stringify({
    page: 2,
    perPage: 3,
    total: 42,
    env: 'production',
    items: [
      { id: 101, name: 'Big Bus Classic', price: 49.0, currency: 'USD', active: true },
      { id: 102, name: 'Night Tour Deluxe', price: 39.0, currency: 'EUR', active: true, tags: ['evening', 'popular', 'vip'] },
      { id: 104, name: 'City Pass', price: 75.0, currency: 'USD', active: true },
    ],
    meta: { requestId: 'req-002', cached: true, region: 'eu-west-1' },
  }, null, 2);

  const STATUS_TEXT = {
    200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No Content', 301: 'Moved Permanently', 302: 'Found',
    304: 'Not Modified', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found',
    405: 'Method Not Allowed', 409: 'Conflict', 415: 'Unsupported Media Type', 422: 'Unprocessable Entity',
    429: 'Too Many Requests', 500: 'Internal Server Error', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout',
  };

  /* ================= utilities ================= */
  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function debounce(fn, ms) {
    let t;
    return function (...a) {
      clearTimeout(t);
      t = setTimeout(() => fn.apply(this, a), typeof ms === 'function' ? ms() : ms);
    };
  }
  let toastTimer;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2000);
  }
  function byteLen(s) { return new Blob([s]).size; }
  function formatBytes(n) {
    if (n == null) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
  }
  function formatMs(ms) { return ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(2) + ' s'; }
  function stringify(v, indent) {
    const s = JSON.stringify(v, null, indent);
    return s === undefined ? String(v) : s;
  }
  async function copyText(text, label) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast(label || 'Copied');
  }
  function statusClass(code) {
    if (code >= 200 && code < 300) return 'ok';
    if (code >= 300 && code < 400) return 'redirect';
    if (code >= 400 && code < 500) return 'warn';
    return 'err';
  }
  function cleanRows(rows) {
    return Array.isArray(rows)
      ? rows.map((r) => ({ on: r.on !== false, key: String(r.key == null ? '' : r.key), value: String(r.value == null ? '' : r.value) }))
      : [];
  }
  function formatPath(path) {
    return path && path.length ? JSONPath.formatPath(path) : '$';
  }

  /* ================= Diff UI State & Elements ================= */
  const diffEl = {
    inputsPane: $('#inputsPane'),
    toggleInputsBtn: $('#toggleInputsBtn'),
    runBothBtn: $('#runBothBtn'),
    cloneABBtn: $('#cloneABBtn'),
    swapABBtn: $('#swapABBtn'),
    diffSampleBtn: $('#diffSampleBtn'),
    remember: $('#rememberDiffToggle'),
    summary: $('#diffSummary'),
    changesCount: $('#changesCount'),
    search: $('#diffSearch'),
    searchCount: $('#diffSearchCount'),
    onlyDiffs: $('#onlyDiffsToggle'),
    sortKeys: $('#sortKeysToggle'),
    viewport: $('#diffViewport'),
    sbsHeader: $('#sbsHeader'),
    sbsSubA: $('#sbsSubA'),
    sbsSubB: $('#sbsSubB'),
    tree: $('#diffTree'),
    changesWrap: $('#changesWrap'),
    pathDisplay: $('#diffPathDisplay'),
  };

  const diffState = {
    viewMode: 'sbs',       // 'sbs' | 'unified' | 'changes'
    statusFilter: 'all',   // 'all' | 'changed' | 'added' | 'removed' | 'same'
    result: null,          // { tree, stats, changes }
    inputsCollapsed: false,
  };

  let sideA = null;
  let sideB = null;

  function updateBothButtonLabel() {
    const busy = !!((sideA && sideA.controller) || (sideB && sideB.controller));
    if (busy) {
      diffEl.runBothBtn.textContent = 'Running…';
      return;
    }
    const aUrl = !!(sideA && sideA.hasUrl());
    const bUrl = !!(sideB && sideB.hasUrl());
    diffEl.runBothBtn.textContent = (aUrl || bUrl) ? 'Send / Compare Both' : 'Compare Both';
  }

  /* ================= Side Controller (A / B) ================= */
  function createSide(name, container, onResultChanged, onStateChanged) {
    const tpl = $('#sideTemplate').content.cloneNode(true);
    container.appendChild(tpl);

    const ref = {};
    $$('[data-el]', container).forEach((el) => { ref[el.dataset.el] = el; });
    ref.badge.textContent = name;

    const side = {
      name,
      container,
      ref,
      params: [],
      headers: [],
      data: undefined,
      view: undefined,
      hasData: false,
      lastText: null,
      lastMeta: null,
      resHeaders: [],
      controller: null,
      errorMsg: '',
    };

    /* ---- tabs ---- */
    $$('[data-stab]', container).forEach((btn) => btn.addEventListener('click', () => activateTab(btn.dataset.stab)));
    function activateTab(tabName) {
      $$('[data-stab]', container).forEach((t) => t.classList.toggle('active', t.dataset.stab === tabName));
      $$('[data-spanel]', container).forEach((p) => p.classList.toggle('active', p.dataset.spanel === tabName));
    }

    $$('[data-soutput]', container).forEach((btn) => btn.addEventListener('click', () => {
      const mode = btn.dataset.soutput;
      $$('[data-soutput]', container).forEach((b) => b.classList.toggle('active-mini', b.dataset.soutput === mode));
      ref.outputPre.classList.toggle('hidden', mode !== 'json');
      ref.resHeadersWrap.classList.toggle('hidden', mode !== 'headers');
    }));

    /* ---- gutter & editor ---- */
    function updateGutter() {
      let n = 1;
      const v = ref.input.value;
      for (let i = 0; i < v.length; i++) if (v.charCodeAt(i) === 10) n++;
      if (n === ref.gutter._n) return;
      ref.gutter._n = n;
      let s = '';
      for (let i = 1; i <= n; i++) s += i + '\n';
      ref.gutter.textContent = s;
      ref.gutter.scrollTop = ref.input.scrollTop;
    }
    ref.input.addEventListener('scroll', () => { ref.gutter.scrollTop = ref.input.scrollTop; });
    ref.input.addEventListener('keydown', (e) => {
      if (e.key === 'Tab' && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        document.execCommand('insertText', false, '  ');
      }
    });

    function setEditorText(text) {
      ref.input.value = text;
      updateGutter();
      onStateChanged();
      if (!hasUrl()) parseInput();
    }

    const liveParse = debounce(() => { if (!hasUrl()) parseInput(); }, () => (ref.input.value.length > 1e6 ? 900 : 250));
    ref.input.addEventListener('input', () => {
      updateGutter();
      onStateChanged();
      liveParse();
    });

    /* ---- toolbar actions ---- */
    const sactions = {
      beautify() {
        const r = SmartJSON.parse(ref.input.value, { nested: false });
        if (!r.ok) return toast(r.empty ? 'Nothing to format' : `Side ${name}: ` + r.error.message);
        setEditorText(stringify(r.value, 2));
      },
      minify() {
        const r = SmartJSON.parse(ref.input.value, { nested: false });
        if (!r.ok) return toast(r.empty ? 'Nothing to minify' : `Side ${name}: ` + r.error.message);
        setEditorText(stringify(r.value));
      },
      unescape() {
        let t = ref.input.value.trim();
        if (!t) return toast('Nothing to unescape');
        let out = null;
        try {
          const v = JSON.parse(t);
          if (typeof v === 'string') out = v;
        } catch (e) { /* ignore */ }
        if (out === null) {
          if ((t[0] === "'" || t[0] === '"') && t[t.length - 1] === t[0]) t = t.slice(1, -1);
          if (t.indexOf('\\') === -1) return toast('No escape slashes found');
          out = SmartJSON.unescapeOnce(t);
        }
        const r = SmartJSON.parse(out, { nested: false });
        setEditorText(r.ok && typeof r.value === 'object' ? stringify(r.value, 2) : out);
        toast(`Side ${name}: removed escape slashes`);
      },
      file() { ref.fileInput.click(); },
      clear() {
        ref.input.value = '';
        updateGutter();
        if (!hasUrl()) parseInput();
        onStateChanged();
      },
      copyOutput() {
        if (side.hasData) copyText(stringify(side.view, 2), `Copied Side ${name} JSON`);
        else if (side.lastText != null) copyText(side.lastText, `Copied Side ${name} text`);
        else toast(`Side ${name} has no output yet`);
      },
    };
    $$('[data-saction]', container).forEach((b) => b.addEventListener('click', () => sactions[b.dataset.saction]()));

    ref.fileInput.addEventListener('change', async (e) => {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      loadDroppedOrFileText(await f.text(), f.name);
    });

    function loadDroppedOrFileText(text, fileName) {
      let obj = null;
      try { obj = JSON.parse(text); } catch (e) { /* ignore */ }
      if (obj && typeof obj === 'object' && obj.app === 'json-parser' && obj.request) {
        importSnapshot(obj);
        toast(`Side ${name}: loaded saved request${fileName ? ' “' + fileName + '”' : ''}`);
        return;
      }
      ref.url.value = '';
      updateSendLabel();
      updateUrlPreview();
      activateTab('body');
      setEditorText(text);
      toast(`Side ${name}: loaded ${fileName || 'file'}`);
    }

    /* ---- drag & drop onto side ---- */
    const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
    container.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      container.classList.add('drop-active');
    });
    container.addEventListener('dragleave', (e) => {
      if (!container.contains(e.relatedTarget)) container.classList.remove('drop-active');
    });
    container.addEventListener('drop', async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      container.classList.remove('drop-active');
      const f = e.dataTransfer.files[0];
      if (f) loadDroppedOrFileText(await f.text(), f.name);
    });

    /* ---- KV editors (params, headers) ---- */
    function renderKV(kind) {
      const rows = side[kind];
      const box = ref[kind + 'Kv'];
      box.innerHTML = '';
      rows.forEach((r, idx) => {
        const row = document.createElement('div');
        row.className = 'kv-row' + (r.on ? '' : ' off');
        row.innerHTML = '<input type="checkbox" title="Enable / disable">' +
          '<input type="text" class="k" placeholder="name" spellcheck="false" autocomplete="off">' +
          '<input type="text" class="v" placeholder="value" spellcheck="false" autocomplete="off">' +
          '<button type="button" class="icon del" title="Remove">✕</button>';
        const [cb, k, v] = row.querySelectorAll('input');
        cb.checked = r.on;
        k.value = r.key;
        v.value = r.value;
        cb.addEventListener('change', () => { r.on = cb.checked; row.classList.toggle('off', !r.on); kvChanged(); });
        k.addEventListener('input', () => { r.key = k.value; kvChanged(); });
        v.addEventListener('input', () => { r.value = v.value; kvChanged(); });
        row.querySelector('.del').addEventListener('click', () => { rows.splice(idx, 1); renderKV(kind); kvChanged(); });
        box.appendChild(row);
      });
    }
    function kvChanged() {
      ref.paramsCount.textContent = side.params.filter((p) => p.on && p.key.trim()).length;
      ref.headersCount.textContent = side.headers.filter((h) => h.on && h.key.trim()).length;
      updateUrlPreview();
      onStateChanged();
    }
    $$('[data-sadd]', container).forEach((b) => b.addEventListener('click', () => {
      const kind = b.dataset.sadd;
      const panel = b.closest('.side-panel');
      if (panel.classList.contains('bulk-on')) toggleBulk(kind);
      side[kind].push({ on: true, key: '', value: '' });
      renderKV(kind);
      kvChanged();
      const inputs = $$('.k', ref[kind + 'Kv']);
      if (inputs.length) inputs[inputs.length - 1].focus();
    }));
    $$('[data-sclear]', container).forEach((b) => b.addEventListener('click', () => {
      const kind = b.dataset.sclear;
      side[kind] = [];
      ref[kind + 'Bulk'].value = '';
      renderKV(kind);
      kvChanged();
    }));
    $$('[data-sbulk]', container).forEach((b) => b.addEventListener('click', () => toggleBulk(b.dataset.sbulk)));
    function parseBulkText(text) {
      return text.split('\n').map((line) => {
        let t = line.trim();
        if (!t) return null;
        let on = true;
        if (t.startsWith('//')) { on = false; t = t.slice(2).trim(); }
        const i = t.indexOf(':');
        return i < 0 ? { on, key: t, value: '' } : { on, key: t.slice(0, i).trim(), value: t.slice(i + 1).trim() };
      }).filter(Boolean);
    }
    function syncBulkIfOpen(kind) {
      const panel = $(`[data-spanel="${kind}"]`, container);
      if (panel && panel.classList.contains('bulk-on')) {
        side[kind] = parseBulkText(ref[kind + 'Bulk'].value);
        ref.paramsCount.textContent = side.params.filter((p) => p.on && p.key.trim()).length;
        ref.headersCount.textContent = side.headers.filter((h) => h.on && h.key.trim()).length;
        updateUrlPreview();
      }
    }
    ['params', 'headers'].forEach((kind) => {
      ref[kind + 'Bulk'].addEventListener('input', () => {
        syncBulkIfOpen(kind);
        onStateChanged();
      });
    });
    function toggleBulk(kind) {
      const panel = $(`[data-spanel="${kind}"]`, container);
      const ta = ref[kind + 'Bulk'];
      const btn = $(`[data-sbulk="${kind}"]`, container);
      if (panel.classList.contains('bulk-on')) {
        side[kind] = parseBulkText(ta.value);
        panel.classList.remove('bulk-on');
        btn.textContent = 'Bulk edit';
        renderKV(kind);
        kvChanged();
      } else {
        ta.value = side[kind].map((r) => (r.on ? '' : '// ') + r.key + ': ' + r.value).join('\n');
        panel.classList.add('bulk-on');
        btn.textContent = 'Key / value edit';
        ta.focus();
      }
    }

    /* ---- auth ---- */
    function updateAuthUI() {
      const t = ref.authType.value;
      $$('[data-sauth]', container).forEach((f) => f.classList.toggle('show', f.dataset.sauth === t));
      ref.authDot.classList.toggle('on', t !== 'none');
    }
    ref.authType.addEventListener('change', () => { updateAuthUI(); onStateChanged(); });
    [ref.authToken, ref.authUser, ref.authPass].forEach((i) => i.addEventListener('input', onStateChanged));

    /* ---- URL & request ---- */
    function hasUrl() { return ref.url.value.trim() !== ''; }
    function buildUrl() {
      let u = ref.url.value.trim();
      if (!u) return '';
      if (!/^[a-z][a-z\d+\-.]*:\/\//i.test(u)) {
        u = (/^(localhost|127\.|0\.0\.0\.0|\[::1\]|192\.168\.|10\.)/i.test(u) ? 'http://' : 'https://') + u;
      }
      const ps = side.params.filter((p) => p.on && p.key.trim());
      if (!ps.length) return u;
      let hash = '';
      const h = u.indexOf('#');
      if (h >= 0) { hash = u.slice(h); u = u.slice(0, h); }
      const qs = ps.map((p) => encodeURIComponent(p.key.trim()) + '=' + encodeURIComponent(p.value)).join('&');
      const sep = u.includes('?') ? (/[?&]$/.test(u) ? '' : '&') : '?';
      return u + sep + qs + hash;
    }
    function updateUrlPreview() { ref.urlPreview.textContent = buildUrl() || '—'; }
    function updateSendLabel() {
      ref.sendBtn.textContent = side.controller ? 'Cancel' : hasUrl() ? 'Send' : 'Parse';
      ref.sendBtn.classList.toggle('cancel', !!side.controller);
      updateBothButtonLabel();
    }
    ref.url.addEventListener('input', () => { updateSendLabel(); updateUrlPreview(); onStateChanged(); });
    ref.url.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); run(); } });
    ref.method.addEventListener('change', onStateChanged);
    ref.nestedToggle.addEventListener('change', () => {
      onStateChanged();
      if (!hasUrl()) parseInput();
      else toast(`Side ${name}: applies to the next response`);
    });
    ref.sendBtn.addEventListener('click', run);

    /* ---- meta & output ---- */
    function setMeta(status, ms, bytes, source) {
      side.lastMeta = { status: { label: status.label, cls: status.cls || '' }, ms, bytes, source };
      ref.statusPill.textContent = status.label;
      ref.statusPill.className = 'pill ' + (status.cls || '');
      ref.timePill.textContent = ms != null ? formatMs(ms) : '';
      ref.timePill.classList.toggle('hidden', ms == null);
      ref.sizePill.textContent = formatBytes(bytes);
      ref.sizePill.classList.toggle('hidden', bytes == null);
      ref.sourceLabel.textContent = source || '';
      ref.sourceLabel.title = source || '';
    }
    function setInputStatus(cls, text) {
      ref.inputStatus.className = 'statusline ' + cls;
      ref.inputStatus.textContent = text || '';
    }
    function renderResHeaders() {
      ref.resHeadersTable.innerHTML = side.resHeaders.length
        ? side.resHeaders.map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(v)}</td></tr>`).join('')
        : '<tr><td colspan="2" style="color:var(--muted)">No headers</td></tr>';
      ref.resHeadersCount.textContent = side.resHeaders.length;
    }
    function clearOutput(msg) {
      side.data = undefined;
      side.view = undefined;
      side.hasData = false;
      side.lastText = null;
      ref.outputPre.textContent = msg || 'No output yet.';
      ref.jpStatus.textContent = '';
      ref.jpStatus.className = 'jp-status';
      onResultChanged();
    }
    function showData(value) {
      side.lastText = null;
      side.data = value;
      side.hasData = true;
      side.errorMsg = '';
      applyJsonPath();
    }
    function showText(text, contentType) {
      side.data = undefined;
      side.view = undefined;
      side.hasData = false;
      side.lastText = text;
      side.errorMsg = `Response is not JSON${contentType ? ' (' + contentType + ')' : ''}`;
      ref.outputPre.textContent = text;
      onResultChanged();
    }

    function applyJsonPath() {
      if (!side.hasData) return;
      const expr = ref.jsonpath.value.trim();
      ref.jpStatus.className = 'jp-status';
      if (!expr || expr === '$') {
        side.view = side.data;
        ref.jpStatus.textContent = '';
      } else {
        try {
          const res = JSONPath.query(side.data, expr);
          side.view = res.map((r) => r.value);
          ref.jpStatus.textContent = `${res.length} match${res.length === 1 ? '' : 'es'}`;
          ref.jpStatus.classList.add(res.length ? 'ok' : 'warn');
        } catch (e) {
          side.view = side.data;
          ref.jpStatus.textContent = e.message;
          ref.jpStatus.title = e.message;
          ref.jpStatus.classList.add('err');
        }
      }
      const pretty = stringify(side.view, 2);
      ref.outputPre.textContent = pretty.length > 500000 ? pretty.slice(0, 500000) + '\n… (truncated in Output preview)' : pretty;
      onResultChanged();
    }
    ref.jsonpath.addEventListener('input', debounce(() => { applyJsonPath(); onStateChanged(); }, 220));
    ref.jsonpath.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { ref.jsonpath.value = ''; applyJsonPath(); onStateChanged(); }
    });
    ref.jpClear.addEventListener('click', () => {
      ref.jsonpath.value = '';
      applyJsonPath();
      onStateChanged();
      ref.jsonpath.focus();
    });

    /* ---- parse & fetch ---- */
    function parseInput() {
      const text = ref.input.value;
      side.resHeaders = [];
      renderResHeaders();
      if (!text.trim()) {
        side.errorMsg = '';
        setInputStatus('', '');
        setMeta({ label: 'Ready' }, null, null, '');
        clearOutput();
        return;
      }
      const t0 = performance.now();
      const r = SmartJSON.parse(text, { nested: ref.nestedToggle.checked });
      const ms = performance.now() - t0;
      if (r.ok) {
        const warn = r.fixes.some((f) => f.startsWith('⚠'));
        setInputStatus(warn ? 'warn' : 'ok', (warn ? '✓ Parsed' : '✓ Valid JSON') + (r.fixes.length ? ' — ' + r.fixes.join(' · ') : ''));
        setMeta({ label: 'Parsed', cls: 'ok' }, ms, byteLen(text), 'Parsed from input');
        showData(r.value);
      } else {
        side.errorMsg = r.error.message;
        setInputStatus('err', '✕ ' + r.error.message);
        setMeta({ label: 'Invalid JSON', cls: 'err' }, null, byteLen(text), 'Parsed from input');
        clearOutput('Parse error: ' + r.error.message);
      }
    }

    async function sendRequest() {
      syncBulkIfOpen('params');
      syncBulkIfOpen('headers');
      let url;
      try { url = buildUrl(); new URL(url); } catch (e) {
        toast(`Side ${name}: URL is not valid`);
        return;
      }
      const method = ref.method.value;
      const headers = new Headers();
      for (const h of side.headers) {
        if (!h.on || !h.key.trim()) continue;
        try { headers.append(h.key.trim(), h.value); } catch (e) {
          toast(`Side ${name}: Invalid header "${h.key}"`);
          return;
        }
      }
      const authType = ref.authType.value;
      if (authType === 'bearer' && ref.authToken.value.trim()) headers.set('Authorization', 'Bearer ' + ref.authToken.value.trim());
      if (authType === 'basic') headers.set('Authorization', 'Basic ' + btoa(unescape(encodeURIComponent(ref.authUser.value + ':' + ref.authPass.value))));

      let body;
      let notice = '';
      const text = ref.input.value;
      if (text.trim()) {
        if (method === 'GET' || method === 'HEAD') {
          notice = `Browsers cannot send a body with ${method} requests.`;
        } else {
          let isJson = false;
          try { JSON.parse(text); body = text; isJson = true; } catch (e) {
            const r = SmartJSON.parse(text, { nested: false });
            if (r.ok) { body = JSON.stringify(r.value); isJson = true; } else body = text;
          }
          if (!headers.has('Content-Type')) headers.set('Content-Type', isJson ? 'application/json' : 'text/plain');
        }
      }

      side.controller = new AbortController();
      updateSendLabel();
      setMeta({ label: 'Sending…', cls: 'pending' }, null, null, `${method} ${url}`);
      ref.outputPre.textContent = 'Waiting for response…';
      const t0 = performance.now();
      try {
        const res = await fetch(url, { method, headers, body, signal: side.controller.signal, redirect: 'follow' });
        const buf = await res.arrayBuffer();
        const ms = performance.now() - t0;
        const out = new TextDecoder().decode(buf);
        side.resHeaders = [...res.headers.entries()];
        renderResHeaders();
        setMeta({ label: `${res.status} ${res.statusText || STATUS_TEXT[res.status] || ''}`.trim(), cls: statusClass(res.status) },
          ms, buf.byteLength, `${method} ${res.url || url}`);
        if (!out.trim()) {
          side.errorMsg = 'Empty response body';
          clearOutput('The response has no body.');
          return;
        }
        const r = SmartJSON.parse(out, { nested: ref.nestedToggle.checked });
        if (r.ok && r.value !== null && typeof r.value === 'object') showData(r.value);
        else if (r.ok) showData(r.value);
        else showText(out, res.headers.get('content-type'));
        if (notice) toast(`Side ${name}: ${notice}`);
        writeDiffState();
      } catch (e) {
        if (e.name === 'AbortError') {
          side.errorMsg = 'Cancelled';
          setMeta({ label: 'Cancelled', cls: 'err' }, performance.now() - t0, null, `${method} ${url}`);
          clearOutput('Request cancelled.');
        } else {
          side.errorMsg = e.message || String(e);
          setMeta({ label: 'Error', cls: 'err' }, performance.now() - t0, null, `${method} ${url}`);
          clearOutput(`Request failed: ${side.errorMsg}\n\nCheck CORS headers, URL, server status, or mixed-content rules.`);
        }
      } finally {
        side.controller = null;
        updateSendLabel();
      }
    }

    function run() {
      if (side.controller) { side.controller.abort(); return Promise.resolve(); }
      if (hasUrl()) return sendRequest();
      parseInput();
      return Promise.resolve();
    }

    /* ---- import / export state ---- */
    function exportState(includeResult = true) {
      syncBulkIfOpen('params');
      syncBulkIfOpen('headers');
      const out = {
        method: ref.method.value,
        url: ref.url.value,
        input: ref.input.value,
        params: cleanRows(side.params),
        headers: cleanRows(side.headers),
        auth: {
          type: ref.authType.value,
          token: ref.authToken.value,
          user: ref.authUser.value,
          pass: ref.authPass.value,
        },
        nested: ref.nestedToggle.checked,
        jsonpath: ref.jsonpath.value,
      };
      if (includeResult && side.lastMeta && (side.hasData || side.lastText != null)) {
        out.lastResult = {
          status: side.lastMeta.status,
          ms: side.lastMeta.ms,
          bytes: side.lastMeta.bytes,
          source: side.lastMeta.source,
          resHeaders: side.resHeaders,
        };
        if (side.hasData) out.lastResult.json = side.data;
        else out.lastResult.text = side.lastText;
      }
      return out;
    }

    function importState(s, opts = { restoreResult: true }) {
      s = s || {};
      ref.method.value = s.method || 'GET';
      ref.url.value = s.url || '';
      ref.input.value = s.input == null ? '' : String(s.input);
      side.params = cleanRows(s.params);
      side.headers = cleanRows(s.headers);
      if (s.auth) {
        ref.authType.value = ['none', 'bearer', 'basic'].includes(s.auth.type) ? s.auth.type : 'none';
        ref.authToken.value = s.auth.token || '';
        ref.authUser.value = s.auth.user || '';
        ref.authPass.value = s.auth.pass || '';
      } else {
        ref.authType.value = 'none';
        ref.authToken.value = '';
        ref.authUser.value = '';
        ref.authPass.value = '';
      }
      ref.nestedToggle.checked = s.nested !== false;
      ref.jsonpath.value = s.jsonpath || '';
      renderKV('params');
      renderKV('headers');
      kvChanged();
      updateAuthUI();
      updateGutter();
      updateSendLabel();
      updateUrlPreview();
      setInputStatus('', '');

      const lr = opts.restoreResult ? s.lastResult : null;
      if (lr && (lr.json !== undefined || lr.text != null)) {
        side.resHeaders = Array.isArray(lr.resHeaders) ? lr.resHeaders : [];
        renderResHeaders();
        setMeta(lr.status && lr.status.label ? lr.status : { label: 'Loaded', cls: 'ok' }, lr.ms ?? null, lr.bytes ?? null, lr.source || '');
        if (lr.json !== undefined) showData(lr.json);
        else showText(String(lr.text), null);
      } else if (hasUrl()) {
        side.resHeaders = [];
        renderResHeaders();
        setMeta({ label: 'Ready' }, null, null, '');
        clearOutput('Press Send to call the API.');
      } else {
        parseInput();
      }
    }

    function importSnapshot(snap) {
      const r = snap.request || {};
      const stateObj = {
        method: r.method || 'GET',
        url: r.url || '',
        input: r.body || '',
        params: r.params || [],
        headers: r.headers || [],
        auth: r.auth || {},
        nested: r.nested !== false,
        jsonpath: r.jsonpath || '',
      };
      if (snap.response && (snap.response.json !== undefined || snap.response.text != null)) {
        stateObj.lastResult = {
          status: snap.response.status,
          ms: snap.response.timeMs,
          bytes: snap.response.size,
          source: snap.response.source,
          resHeaders: snap.response.headers || [],
          json: snap.response.json,
          text: snap.response.text,
        };
      }
      importState(stateObj);
    }

    ref.fromParserBtn.addEventListener('click', () => {
      let raw = null;
      try { raw = JSON.parse(localStorage.getItem(PARSER_STORAGE_KEY)); } catch (e) { /* ignore */ }
      if (!raw) { toast('Nothing saved in the Parser page yet'); return; }
      const stateObj = {
        method: raw.method || 'GET',
        url: raw.url || '',
        input: raw.input || '',
        params: raw.params || [],
        headers: raw.headers || [],
        auth: raw.auth || {},
        nested: raw.nested !== false,
        jsonpath: raw.jsonpath || '',
      };
      if (raw.lastResponse && (raw.lastResponse.json !== undefined || raw.lastResponse.text != null)) {
        stateObj.lastResult = {
          status: raw.lastResponse.status,
          ms: raw.lastResponse.timeMs,
          bytes: raw.lastResponse.size,
          source: raw.lastResponse.source,
          resHeaders: raw.lastResponse.headers || [],
          json: raw.lastResponse.json,
          text: raw.lastResponse.text,
        };
      }
      importState(stateObj);
      writeDiffState();
      toast(`Imported Parser state into Side ${name}`);
    });

    side.hasUrl = hasUrl;
    side.run = run;
    side.parseInput = parseInput;
    side.exportState = exportState;
    side.importState = importState;
    side.updateSendLabel = updateSendLabel;
    side.summaryLabel = () => {
      if (hasUrl()) return `${ref.method.value} ${buildUrl()}`;
      return side.lastMeta && side.lastMeta.source ? side.lastMeta.source : 'Pasted input';
    };

    renderKV('params');
    renderKV('headers');
    renderResHeaders();
    updateAuthUI();
    updateGutter();
    updateSendLabel();
    updateUrlPreview();

    return side;
  }

  sideA = createSide('A', $('#sideA'), scheduleDiff, saveDiffState);
  sideB = createSide('B', $('#sideB'), scheduleDiff, saveDiffState);
  updateBothButtonLabel();

  async function runBoth() {
    await Promise.allSettled([sideA.run(), sideB.run()]);
    recomputeDiff();
  }
  diffEl.runBothBtn.addEventListener('click', runBoth);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      runBoth();
    }
  });

  diffEl.cloneABBtn.addEventListener('click', () => {
    const snapA = sideA.exportState(false);
    sideB.importState(snapA, { restoreResult: false });
    writeDiffState();
    toast('Cloned Side A settings & input into Side B');
  });

  diffEl.swapABBtn.addEventListener('click', () => {
    const snapA = sideA.exportState(true);
    const snapB = sideB.exportState(true);
    sideA.importState(snapB, { restoreResult: true });
    sideB.importState(snapA, { restoreResult: true });
    recomputeDiff();
    writeDiffState();
    toast('Swapped Side A and Side B');
  });

  diffEl.diffSampleBtn.addEventListener('click', () => {
    sideA.importState({ method: 'GET', url: '', input: SAMPLE_A, params: [], headers: [], nested: true, jsonpath: '' }, { restoreResult: false });
    sideB.importState({ method: 'GET', url: '', input: SAMPLE_B, params: [], headers: [], nested: true, jsonpath: '' }, { restoreResult: false });
    recomputeDiff();
    writeDiffState();
    toast('Loaded sample JSON comparison');
  });

  /* ================= Splitters & Collapse ================= */
  diffEl.toggleInputsBtn.addEventListener('click', () => {
    diffState.inputsCollapsed = !diffState.inputsCollapsed;
    diffEl.inputsPane.classList.toggle('collapsed', diffState.inputsCollapsed);
    diffEl.toggleInputsBtn.textContent = diffState.inputsCollapsed ? '▼ Show inputs' : '▲ Hide inputs';
    saveDiffState();
  });

  $('#vSplitter').addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const sp = $('#vSplitter');
    sp.setPointerCapture(e.pointerId);
    sp.classList.add('dragging');
    const rect = diffEl.inputsPane.getBoundingClientRect();
    const move = (ev) => {
      const pct = Math.min(80, Math.max(20, ((ev.clientX - rect.left) / rect.width) * 100));
      document.documentElement.style.setProperty('--side-left', pct + '%');
    };
    const up = () => {
      sp.classList.remove('dragging');
      sp.removeEventListener('pointermove', move);
      sp.removeEventListener('pointerup', up);
      saveDiffState();
    };
    sp.addEventListener('pointermove', move);
    sp.addEventListener('pointerup', up);
  });

  $('#hSplitter').addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    e.preventDefault();
    const sp = $('#hSplitter');
    sp.setPointerCapture(e.pointerId);
    sp.classList.add('dragging');
    const rect = $('#diffWorkspace').getBoundingClientRect();
    const move = (ev) => {
      if (diffState.inputsCollapsed) {
        diffState.inputsCollapsed = false;
        diffEl.inputsPane.classList.remove('collapsed');
        diffEl.toggleInputsBtn.textContent = '▲ Hide inputs';
      }
      const pct = Math.min(72, Math.max(20, ((ev.clientY - rect.top) / rect.height) * 100));
      document.documentElement.style.setProperty('--top-h', pct + '%');
    };
    const up = () => {
      sp.classList.remove('dragging');
      sp.removeEventListener('pointermove', move);
      sp.removeEventListener('pointerup', up);
      saveDiffState();
    };
    sp.addEventListener('pointermove', move);
    sp.addEventListener('pointerup', up);
  });

  /* ================= Diff Computation ================= */
  let diffTimer = null;
  function scheduleDiff() {
    clearTimeout(diffTimer);
    diffTimer = setTimeout(recomputeDiff, 20);
  }

  function recomputeDiff() {
    diffEl.sbsSubA.textContent = sideA.summaryLabel();
    diffEl.sbsSubB.textContent = sideB.summaryLabel();

    if (!sideA.hasData || !sideB.hasData) {
      diffState.result = null;
      diffEl.changesCount.textContent = '0';
      renderSummaryEmpty();
      renderEmptyViewport();
      return;
    }

    diffState.result = JSONDiff.diff(sideA.view, sideB.view, { sortKeys: diffEl.sortKeys.checked });
    diffEl.changesCount.textContent = diffState.result.changes.length;
    renderSummary();
    renderDiffView();
  }

  function renderSummaryEmpty() {
    const parts = [];
    if (!sideA.hasData && !sideB.hasData) parts.push('<span class="pill">Ready</span>');
    else if (!sideA.hasData) parts.push('<span class="pill warn">Waiting for Side A</span>');
    else parts.push('<span class="pill warn">Waiting for Side B</span>');
    diffEl.summary.innerHTML = parts.join('');
  }

  function renderEmptyViewport() {
    diffEl.sbsHeader.classList.add('hidden');
    diffEl.changesWrap.classList.add('hidden');
    diffEl.tree.classList.remove('hidden');
    let msg;
    if (!sideA.hasData && !sideB.hasData) {
      msg = 'Paste JSON or enter API URLs in <b>Side A</b> and <b>Side B</b> above, then click <b>Compare Both</b> (or load a <b>Sample</b>).';
    } else if (!sideA.hasData) {
      msg = sideA.errorMsg
        ? `Side A could not be parsed / fetched: <code>${escapeHtml(sideA.errorMsg)}</code>`
        : 'Enter JSON or send an API request on <b>Side A</b> to compare against Side B.';
    } else {
      msg = sideB.errorMsg
        ? `Side B could not be parsed / fetched: <code>${escapeHtml(sideB.errorMsg)}</code>`
        : 'Enter JSON or send an API request on <b>Side B</b> to compare against Side A.';
    }
    diffEl.tree.innerHTML = `<div class="placeholder"><div class="big">⇄</div><div>${msg}</div></div>`;
    clearDiffSearchUI();
  }

  function renderSummary() {
    const s = diffState.result.stats;
    const totalDiffs = s.changed + s.added + s.removed;
    if (totalDiffs === 0) {
      diffEl.summary.innerHTML = `<span class="stat-pill identical">✓ Identical — ${s.same} field${s.same === 1 ? '' : 's'} match</span>`;
      diffState.statusFilter = 'all';
      return;
    }
    const f = diffState.statusFilter;
    diffEl.summary.innerHTML = [
      `<button type="button" class="stat-pill ${f === 'all' ? 'active' : ''}" data-filter="all">All</button>`,
      `<button type="button" class="stat-pill chg ${f === 'changed' ? 'active' : ''}" data-filter="changed">~ ${s.changed} Changed</button>`,
      `<button type="button" class="stat-pill add ${f === 'added' ? 'active' : ''}" data-filter="added">+ ${s.added} Added</button>`,
      `<button type="button" class="stat-pill rem ${f === 'removed' ? 'active' : ''}" data-filter="removed">- ${s.removed} Removed</button>`,
      `<button type="button" class="stat-pill same ${f === 'same' ? 'active' : ''}" data-filter="same">= ${s.same} Same</button>`,
    ].join('');
    $$('[data-filter]', diffEl.summary).forEach((b) => b.addEventListener('click', () => {
      diffState.statusFilter = b.dataset.filter === diffState.statusFilter && b.dataset.filter !== 'all' ? 'all' : b.dataset.filter;
      renderSummary();
      renderDiffView();
    }));
  }

  /* ================= Diff Tree & Views ================= */
  $$('.diff-vtab').forEach((b) => b.addEventListener('click', () => {
    diffState.viewMode = b.dataset.view;
    $$('.diff-vtab').forEach((x) => x.classList.toggle('active', x.dataset.view === diffState.viewMode));
    renderDiffView();
    saveDiffState();
  }));

  diffEl.onlyDiffs.addEventListener('change', () => { renderDiffView(); saveDiffState(); });
  diffEl.sortKeys.addEventListener('change', () => { recomputeDiff(); saveDiffState(); });

  function nodeMatchesFilter(node) {
    if (diffEl.onlyDiffs.checked && node.status === 'same') return false;
    const f = diffState.statusFilter;
    if (f === 'all') return true;
    if (node.children && node.children.length > 0) return node.stats[f] > 0;
    return node.status === f;
  }

  function renderDiffView() {
    if (!diffState.result) return;
    const mode = diffState.viewMode;
    diffEl.sbsHeader.classList.toggle('hidden', mode !== 'sbs');
    diffEl.tree.classList.toggle('hidden', mode === 'changes');
    diffEl.changesWrap.classList.toggle('hidden', mode !== 'changes');

    if (mode === 'changes') {
      renderChangesTable();
    } else {
      DiffTree.render(diffState.result.tree, mode);
    }
    if (diffEl.search.value.trim()) runDiffSearch(false);
    else clearDiffSearchUI();
  }

  function formatScalarHtml(val, type) {
    if (type === 'string') return `<span class="val str">${escapeHtml(JSON.stringify(val))}</span>`;
    if (type === 'number') return `<span class="val num">${escapeHtml(String(val))}</span>`;
    if (type === 'boolean') return `<span class="val bool">${escapeHtml(String(val))}</span>`;
    if (type === 'null') return '<span class="val null">null</span>';
    if (type === 'object' || type === 'array') {
      const label = type === 'array' ? `[array(${val.length})]` : `{object(${Object.keys(val).length})}`;
      const json = stringify(val);
      const preview = json.length > 140 ? json.slice(0, 140) + '…' : json;
      return `<span class="d-badge-type">${label}</span> <span class="val">${escapeHtml(preview)}</span>`;
    }
    return '<span class="val null">undefined</span>';
  }

  function keyHtml(k) {
    if (k === null) return '';
    if (typeof k === 'number') return `<span class="idx">${k}</span><span class="colon">: </span>`;
    return `<span class="key">${escapeHtml(JSON.stringify(k))}</span><span class="colon">: </span>`;
  }

  const DiffTree = (() => {
    const root = diffEl.tree;
    let nodeMap = new Map();
    const pathKey = (p) => JSON.stringify(p);
    const tools = document.createElement('div');
    tools.className = 'diff-tools';
    tools.innerHTML = '<button data-dt="path">Copy path</button><button data-dt="a">Copy A</button><button data-dt="b">Copy B</button>';
    let toolsNode = null;
    let currentMode = 'sbs';

    function visibleChildren(node) {
      if (!node.children) return [];
      return node.children.filter(nodeMatchesFilter);
    }

    function countVisible(node, max) {
      let n = 0;
      (function walk(nd) {
        if (n > max || !nodeMatchesFilter(nd)) return;
        n++;
        if (nd.children) {
          for (let i = 0; i < nd.children.length && n <= max; i++) walk(nd.children[i]);
        }
      })(node);
      return n;
    }

    function makeSideCell(sideKind, node, depth, isContainer, kidsLen, isLast) {
      const cell = document.createElement('div');
      cell.className = 'd-cell ' + sideKind;

      const gutter = document.createElement('span');
      gutter.className = 'd-gutter';
      if (sideKind === 'left') gutter.textContent = node.status === 'removed' ? '−' : node.status === 'changed' ? '~' : '';
      else gutter.textContent = node.status === 'added' ? '+' : node.status === 'changed' ? '~' : '';

      const tog = document.createElement('span');
      tog.className = 'd-tog';
      const sideType = sideKind === 'left' ? node.typeA : node.typeB;
      const sideVal = sideKind === 'left' ? node.valA : node.valB;
      const isSidePresent = sideKind === 'left' ? node.status !== 'added' : node.status !== 'removed';
      if (isContainer && isSidePresent && kidsLen > 0) tog.textContent = '▾';

      const content = document.createElement('span');
      content.className = 'd-content';
      content.style.paddingLeft = (depth * 16) + 'px';

      if (!isSidePresent) {
        content.innerHTML = '<span class="ghost-line"> </span>';
      } else if (isContainer) {
        const isArr = sideType === 'array';
        const [o, c] = isArr ? ['[', ']'] : ['{', '}'];
        const bc = 'br b' + (depth % 4);
        const totalSize = isArr ? sideVal.length : Object.keys(sideVal).length;
        const comma = !isLast ? '<span class="comma">,</span>' : '';
        const metaTxt = isArr ? `${totalSize} item${totalSize === 1 ? '' : 's'}` : `${totalSize} key${totalSize === 1 ? '' : 's'}`;
        content.innerHTML = keyHtml(node.key) +
          `<span class="${bc}">${o}</span>` +
          (kidsLen > 0
            ? `<span class="summary">↔ ${totalSize} ↦</span><span class="${bc} close-inline">${c}</span>${comma}<span class="d-meta">${metaTxt}</span>`
            : `<span class="${bc}">${c}</span>${comma}`);
      } else {
        const comma = !isLast ? '<span class="comma">,</span>' : '';
        content.innerHTML = keyHtml(node.key) + formatScalarHtml(sideVal, sideType) + comma;
      }

      cell.append(gutter, tog, content);
      return cell;
    }

    function makeCloseRow(node, depth, isLast) {
      const closeRow = document.createElement('div');
      closeRow.className = (currentMode === 'sbs' ? 'd-row' : 'u-row') + ' d-close is-' + node.status;
      const comma = !isLast ? '<span class="comma">,</span>' : '';
      const bc = 'br b' + (depth % 4);

      if (currentMode === 'sbs') {
        const mkCell = (sideKind, type, present) => {
          const cell = document.createElement('div');
          cell.className = 'd-cell ' + sideKind;
          const c = type === 'array' ? ']' : '}';
          cell.innerHTML = `<span class="d-gutter"></span><span class="d-tog"></span><span class="d-content" style="padding-left:${depth * 16}px">${present ? `<span class="${bc}">${c}</span>${comma}` : ''}</span>`;
          return cell;
        };
        closeRow.append(
          mkCell('left', node.typeA, node.status !== 'added'),
          mkCell('right', node.typeB, node.status !== 'removed'),
        );
      } else {
        const c = (node.typeB || node.typeA) === 'array' ? ']' : '}';
        closeRow.innerHTML = `<span class="d-gutter"></span><span class="d-tog"></span><span class="d-content" style="padding-left:${depth * 16}px"><span class="${bc}">${c}</span>${comma}</span>`;
      }
      return closeRow;
    }

    function makeUnifiedRow(node, depth, isContainer, kidsLen, isLast) {
      const row = document.createElement('div');
      row.className = 'u-row is-' + node.status;
      const gutter = document.createElement('span');
      gutter.className = 'd-gutter';
      gutter.textContent = node.status === 'added' ? '+' : node.status === 'removed' ? '−' : node.status === 'changed' ? '~' : '';

      const tog = document.createElement('span');
      tog.className = 'd-tog';
      if (isContainer && kidsLen > 0) tog.textContent = '▾';

      const content = document.createElement('span');
      content.className = 'd-content';
      content.style.paddingLeft = (depth * 16) + 'px';
      const comma = !isLast ? '<span class="comma">,</span>' : '';

      if (isContainer) {
        const t = node.typeB || node.typeA;
        const isArr = t === 'array';
        const [o, c] = isArr ? ['[', ']'] : ['{', '}'];
        const bc = 'br b' + (depth % 4);
        const sideVal = node.valB !== undefined ? node.valB : node.valA;
        const totalSize = isArr ? sideVal.length : Object.keys(sideVal).length;
        const metaTxt = isArr ? `${totalSize} item${totalSize === 1 ? '' : 's'}` : `${totalSize} key${totalSize === 1 ? '' : 's'}`;
        content.innerHTML = keyHtml(node.key) +
          `<span class="${bc}">${o}</span>` +
          (kidsLen > 0
            ? `<span class="summary">↔ ${totalSize} ↦</span><span class="${bc} close-inline">${c}</span>${comma}<span class="d-meta">${metaTxt}</span>`
            : `<span class="${bc}">${c}</span>${comma}`);
      } else if (node.status === 'changed') {
        content.innerHTML = keyHtml(node.key) +
          `<span class="u-old">${formatScalarHtml(node.valA, node.typeA)}</span>` +
          `<span class="u-arrow">→</span>` +
          `<span class="u-new">${formatScalarHtml(node.valB, node.typeB)}</span>` + comma;
      } else if (node.status === 'removed') {
        content.innerHTML = keyHtml(node.key) + formatScalarHtml(node.valA, node.typeA) + comma;
      } else {
        content.innerHTML = keyHtml(node.key) + formatScalarHtml(node.valB, node.typeB) + comma;
      }

      row.append(gutter, tog, content);
      return row;
    }

    function build(diffNode, depth, isLast, limit) {
      const elNode = document.createElement('div');
      elNode.className = 'd-node';
      elNode._diff = diffNode;
      elNode._depth = depth;
      nodeMap.set(pathKey(diffNode.path), elNode);

      const kids = diffNode.children ? visibleChildren(diffNode) : null;
      const isContainer = !!diffNode.children;
      const kidsLen = kids ? kids.length : 0;

      const row = currentMode === 'sbs'
        ? (() => {
            const r = document.createElement('div');
            r.className = 'd-row is-' + diffNode.status;
            r.append(
              makeSideCell('left', diffNode, depth, isContainer, kidsLen, isLast),
              makeSideCell('right', diffNode, depth, isContainer, kidsLen, isLast),
            );
            return r;
          })()
        : makeUnifiedRow(diffNode, depth, isContainer, kidsLen, isLast);

      row._dnode = elNode;
      elNode.appendChild(row);
      elNode._row = row;

      if (isContainer && kidsLen > 0) {
        elNode._kids = kids;
        elNode._rendered = 0;
        const ch = document.createElement('div');
        ch.className = 'd-children';
        elNode.appendChild(ch);
        elNode._children = ch;
        elNode.appendChild(makeCloseRow(diffNode, depth, isLast));

        const shouldAutoOpen = depth < limit || (diffNode.status !== 'same' && (diffEl.onlyDiffs.checked || diffState.statusFilter !== 'all'));
        if (shouldAutoOpen) expand(elNode, limit);
        else collapse(elNode);
      }
      return elNode;
    }

    function renderChunk(elNode, limit) {
      const kids = elNode._kids;
      const start = elNode._rendered;
      const end = Math.min(kids.length, start + CHUNK);
      const frag = document.createDocumentFragment();
      for (let i = start; i < end; i++) {
        frag.appendChild(build(kids[i], elNode._depth + 1, i === kids.length - 1, limit));
      }
      const more = elNode._children.lastElementChild;
      if (more && more.classList.contains('d-more')) more.remove();
      elNode._children.appendChild(frag);
      elNode._rendered = end;
      if (end < kids.length) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'd-more';
        b.textContent = `Show ${Math.min(CHUNK, kids.length - end)} more (${kids.length - end} remaining)`;
        b.addEventListener('click', () => renderChunk(elNode, elNode._depth + 1));
        elNode._children.appendChild(b);
      }
    }

    function expand(elNode, limit) {
      if (!elNode._kids || !elNode._kids.length) return;
      if (!elNode._rendered) renderChunk(elNode, limit == null ? elNode._depth + 1 : limit);
      elNode.classList.remove('collapsed');
      $$('.d-tog', elNode._row).forEach((t) => { if (t.textContent) t.textContent = '▾'; });
    }

    function collapse(elNode) {
      if (!elNode._kids || !elNode._kids.length) return;
      elNode.classList.add('collapsed');
      $$('.d-tog', elNode._row).forEach((t) => { if (t.textContent) t.textContent = '▸'; });
    }

    function ensureRendered(elNode, keySeg) {
      if (!elNode._kids) return;
      const idx = elNode._kids.findIndex((k) => k.key === keySeg);
      if (idx < 0) return;
      while (elNode._rendered <= idx) renderChunk(elNode, elNode._depth + 1);
    }

    function expandDeep(elNode, budget) {
      if (!elNode._kids || !elNode._kids.length || budget.n <= 0) return;
      expand(elNode, Infinity);
      for (const ch of elNode._children.children) {
        if (ch._kids) { budget.n--; expandDeep(ch, budget); }
      }
    }

    function render(tree, mode) {
      currentMode = mode;
      nodeMap = new Map();
      toolsNode = null;
      root.innerHTML = '';

      if (!nodeMatchesFilter(tree)) {
        const s = tree.stats;
        const msg = s.changed + s.added + s.removed === 0
          ? '✓ Both outputs are identical — uncheck <b>Only diffs</b> to view the full JSON.'
          : 'No items match the current filter.';
        root.innerHTML = `<div class="placeholder"><div class="big">✓</div><div>${msg}</div></div>`;
        return;
      }

      const limit = countVisible(tree, AUTO_EXPAND_LIMIT) <= AUTO_EXPAND_LIMIT ? Infinity : 2;
      root.appendChild(build(tree, 0, true, limit));
      root.appendChild(tools);
      tools.classList.remove('show');
    }

    function reveal(path) {
      let node = nodeMap.get('[]');
      if (!node) return null;
      for (let d = 0; d < path.length; d++) {
        expand(node);
        ensureRendered(node, path[d]);
        node = nodeMap.get(pathKey(path.slice(0, d + 1)));
        if (!node) return null;
      }
      return node;
    }

    function expandAll() {
      const r = nodeMap.get('[]');
      if (!r) return;
      const budget = { n: 20000 };
      expandDeep(r, budget);
      if (budget.n <= 0) toast('Diff is very large — expanded the first 20,000 nodes');
    }

    function collapseAll() {
      const r = nodeMap.get('[]');
      if (!r) return;
      $$('.d-node', root).forEach((n) => { if (n !== r && n._kids) collapse(n); });
      expand(r);
      root.scrollTop = 0;
    }

    /* ---- tree interaction ---- */
    root.addEventListener('click', (e) => {
      const t = e.target;
      if (t.closest('.diff-tools')) return;
      const row = t.closest('.d-row, .u-row');
      if (!row || row.classList.contains('d-close')) return;
      const elNode = row._dnode;
      if (!elNode) return;
      if (t.classList.contains('key') || t.classList.contains('idx')) {
        const p = formatPath(elNode._diff.path);
        copyText(p, 'Copied path ' + p);
        return;
      }
      if (elNode._kids && elNode._kids.length && (t.classList.contains('d-tog') || t.classList.contains('summary') || t.classList.contains('br'))) {
        if (elNode.classList.contains('collapsed')) {
          if (e.shiftKey || e.altKey) expandDeep(elNode, { n: 20000 });
          else expand(elNode);
        } else {
          collapse(elNode);
        }
      }
    });

    root.addEventListener('mouseover', (e) => {
      const row = e.target.closest('.d-row, .u-row');
      if (!row || row.classList.contains('d-close') || !root.contains(row)) return;
      const elNode = row._dnode;
      if (!elNode) return;
      diffEl.pathDisplay.textContent = formatPath(elNode._diff.path);
      toolsNode = elNode;
      tools.style.top = (row.offsetTop + 1) + 'px';
      tools.classList.add('show');
    });
    root.addEventListener('mouseleave', () => tools.classList.remove('show'));

    tools.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b || !toolsNode) return;
      const d = toolsNode._diff;
      const p = formatPath(d.path);
      if (b.dataset.dt === 'path') copyText(p, 'Copied path ' + p);
      else if (b.dataset.dt === 'a') {
        if (d.status === 'added') toast('Not present in Side A');
        else copyText(typeof d.valA === 'string' ? d.valA : stringify(d.valA, 2), 'Copied Side A value');
      } else if (b.dataset.dt === 'b') {
        if (d.status === 'removed') toast('Not present in Side B');
        else copyText(typeof d.valB === 'string' ? d.valB : stringify(d.valB, 2), 'Copied Side B value');
      }
    });

    return { render, reveal, expandAll, collapseAll };
  })();

  /* ================= Changes Table ================= */
  function formatTableVal(val, type, isMissing) {
    if (isMissing) return '<span class="chg-val missing">—</span>';
    if (type === 'string') return `<span class="val str">${escapeHtml(JSON.stringify(val))}</span>`;
    if (type === 'number') return `<span class="val num">${escapeHtml(String(val))}</span>`;
    if (type === 'boolean') return `<span class="val bool">${escapeHtml(String(val))}</span>`;
    if (type === 'null') return '<span class="val null">null</span>';
    return escapeHtml(stringify(val, 2));
  }

  function renderChangesTable() {
    const wrap = diffEl.changesWrap;
    if (!diffState.result) { wrap.innerHTML = ''; return; }
    const q = diffEl.search.value.trim().toLowerCase();
    const f = diffState.statusFilter;
    const rows = diffState.result.changes.filter((c) => {
      if (f !== 'all' && f !== 'same' && c.status !== f) return false;
      if (f === 'same') return false;
      if (!q) return true;
      return c.pathStr.toLowerCase().includes(q)
        || (c.valA !== undefined && String(c.valA).toLowerCase().includes(q))
        || (c.valB !== undefined && String(c.valB).toLowerCase().includes(q));
    });

    if (!rows.length) {
      wrap.innerHTML = `<div class="placeholder"><div class="big">✓</div><div>${diffState.result.changes.length === 0 ? 'No differences — Side A and Side B are identical.' : 'No differences match the current filter.'}</div></div>`;
      return;
    }

    const limit = Math.min(rows.length, 2000);
    let html = '<table class="changes-table"><thead><tr><th>#</th><th>Status</th><th>JSONPath</th><th>Side A</th><th>Side B</th><th></th></tr></thead><tbody>';
    for (let i = 0; i < limit; i++) {
      const c = rows[i];
      html += `<tr data-idx="${i}">
        <td>${i + 1}</td>
        <td><span class="chg-tag ${c.status}">${c.status}</span></td>
        <td class="chg-path" title="Click to copy path">${escapeHtml(c.pathStr)}</td>
        <td class="chg-val">${formatTableVal(c.valA, c.typeA, c.status === 'added')}</td>
        <td class="chg-val">${formatTableVal(c.valB, c.typeB, c.status === 'removed')}</td>
        <td><button type="button" class="mini-btn locate-btn" data-cidx="${i}" title="Jump to this row in Side-by-Side view">Locate</button></td>
      </tr>`;
    }
    html += '</tbody></table>';
    if (rows.length > limit) {
      html += `<div class="hint" style="padding:10px">Showing first ${limit.toLocaleString()} of ${rows.length.toLocaleString()} differences.</div>`;
    }
    wrap.innerHTML = html;

    wrap.onclick = (e) => {
      const pEl = e.target.closest('.chg-path');
      if (pEl) { copyText(pEl.textContent, 'Copied path ' + pEl.textContent); return; }
      const loc = e.target.closest('.locate-btn');
      if (loc) {
        const item = rows[+loc.dataset.cidx];
        if (!item) return;
        diffState.viewMode = 'sbs';
        $$('.diff-vtab').forEach((x) => x.classList.toggle('active', x.dataset.view === 'sbs'));
        renderDiffView();
        const elNode = DiffTree.reveal(item.path);
        if (elNode && elNode._row) {
          $$('.current-match', diffEl.tree).forEach((x) => x.classList.remove('current-match'));
          elNode._row.classList.add('current-match');
          elNode._row.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }
      }
    };
  }

  /* ================= Diff Search ================= */
  const dSearch = { matches: [], cur: -1 };
  const MAX_DIFF_MATCHES = 3000;

  function findDiffMatches(node, q) {
    const out = [];
    (function walk(nd) {
      if (out.length >= MAX_DIFF_MATCHES || !nodeMatchesFilter(nd)) return;
      const keyHit = nd.key !== null && String(nd.key).toLowerCase().includes(q);
      const valAHit = !nd.children && nd.status !== 'added' && String(nd.valA).toLowerCase().includes(q);
      const valBHit = !nd.children && nd.status !== 'removed' && String(nd.valB).toLowerCase().includes(q);
      if (keyHit || valAHit || valBHit) out.push(nd.path);
      if (nd.children) {
        for (let i = 0; i < nd.children.length && out.length < MAX_DIFF_MATCHES; i++) walk(nd.children[i]);
      }
    })(node);
    return out;
  }

  function clearDiffSearchUI() {
    dSearch.matches = [];
    dSearch.cur = -1;
    diffEl.searchCount.textContent = '';
    diffEl.searchCount.className = 'count';
    $$('.current-match', diffEl.tree).forEach((x) => x.classList.remove('current-match'));
  }

  function runDiffSearch(scroll = true) {
    if (diffState.viewMode === 'changes') {
      renderChangesTable();
      clearDiffSearchUI();
      return;
    }
    clearDiffSearchUI();
    const q = diffEl.search.value.trim().toLowerCase();
    if (!q || !diffState.result) return;
    dSearch.matches = findDiffMatches(diffState.result.tree, q);
    if (!dSearch.matches.length) {
      diffEl.searchCount.textContent = 'No matches';
      diffEl.searchCount.className = 'count none';
      return;
    }
    goToDiffMatch(0, scroll);
  }

  function goToDiffMatch(i, scroll = true) {
    const n = dSearch.matches.length;
    if (!n) return;
    $$('.current-match', diffEl.tree).forEach((x) => x.classList.remove('current-match'));
    dSearch.cur = ((i % n) + n) % n;
    const elNode = DiffTree.reveal(dSearch.matches[dSearch.cur]);
    if (elNode && elNode._row) {
      elNode._row.classList.add('current-match');
      if (scroll) elNode._row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
    diffEl.searchCount.textContent = `${dSearch.cur + 1} / ${n}${n >= MAX_DIFF_MATCHES ? '+' : ''}`;
    diffEl.searchCount.className = 'count';
  }

  diffEl.search.addEventListener('input', debounce(() => runDiffSearch(), 200));
  diffEl.search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); goToDiffMatch(dSearch.cur + (e.shiftKey ? -1 : 1)); }
    if (e.key === 'Escape') { diffEl.search.value = ''; runDiffSearch(); }
  });
  $('#diffNextMatch').addEventListener('click', () => goToDiffMatch(dSearch.cur + 1));
  $('#diffPrevMatch').addEventListener('click', () => goToDiffMatch(dSearch.cur - 1));

  $('#diffExpandAll').addEventListener('click', () => DiffTree.expandAll());
  $('#diffCollapseAll').addEventListener('click', () => DiffTree.collapseAll());
  $('#copyDiffBtn').addEventListener('click', () => {
    if (!diffState.result) return toast('Nothing to copy yet');
    const out = diffState.result.changes.map((c) => {
      const item = { path: c.pathStr, status: c.status };
      if (c.status !== 'added') item.a = c.valA;
      if (c.status !== 'removed') item.b = c.valB;
      return item;
    });
    copyText(stringify(out, 2), `Copied ${out.length} difference${out.length === 1 ? '' : 's'}`);
  });

  /* ================= Persistence ================= */
  function saveDiffState() { saveDiffStateDebounced(); }
  const saveDiffStateDebounced = debounce(writeDiffState, 400);

  function writeDiffState() {
    const s = {
      remember: diffEl.remember.checked,
      onlyDiffs: diffEl.onlyDiffs.checked,
      sortKeys: diffEl.sortKeys.checked,
      viewMode: diffState.viewMode,
      inputsCollapsed: diffState.inputsCollapsed,
      topH: document.documentElement.style.getPropertyValue('--top-h'),
      sideLeft: document.documentElement.style.getPropertyValue('--side-left'),
    };
    if (diffEl.remember.checked) {
      s.sideA = sideA.exportState(true);
      s.sideB = sideB.exportState(true);
    }
    const stripResults = (obj) => {
      const copy = Object.assign({}, obj);
      if (copy.sideA) { copy.sideA = Object.assign({}, copy.sideA); delete copy.sideA.lastResult; }
      if (copy.sideB) { copy.sideB = Object.assign({}, copy.sideB); delete copy.sideB.lastResult; }
      return copy;
    };
    const stripInputs = (obj) => {
      const copy = stripResults(obj);
      if (copy.sideA) copy.sideA.input = '';
      if (copy.sideB) copy.sideB.input = '';
      return copy;
    };
    for (const candidate of [s, stripResults(s), stripInputs(s)]) {
      try { localStorage.setItem(DIFF_STORAGE_KEY, JSON.stringify(candidate)); return; } catch (e) { /* quota exceeded */ }
    }
  }

  function loadDiffState() {
    let s = null;
    try { s = JSON.parse(localStorage.getItem(DIFF_STORAGE_KEY)); } catch (e) { /* ignore */ }
    if (!s) return;
    diffEl.remember.checked = s.remember !== false;
    diffEl.onlyDiffs.checked = !!s.onlyDiffs;
    diffEl.sortKeys.checked = !!s.sortKeys;
    if (s.viewMode && ['sbs', 'unified', 'changes'].includes(s.viewMode)) {
      diffState.viewMode = s.viewMode;
      $$('.diff-vtab').forEach((x) => x.classList.toggle('active', x.dataset.view === diffState.viewMode));
    }
    if (s.topH) document.documentElement.style.setProperty('--top-h', s.topH);
    if (s.sideLeft) document.documentElement.style.setProperty('--side-left', s.sideLeft);
    if (s.inputsCollapsed) {
      diffState.inputsCollapsed = true;
      diffEl.inputsPane.classList.add('collapsed');
      diffEl.toggleInputsBtn.textContent = '▼ Show inputs';
    }
    if (s.remember === false) return;
    if (s.sideA) sideA.importState(s.sideA);
    if (s.sideB) sideB.importState(s.sideB);
  }

  diffEl.remember.addEventListener('change', () => {
    writeDiffState();
    toast(diffEl.remember.checked
      ? 'Your inputs and results will be kept in this browser'
      : 'Not kept any more — the page will open empty next time');
  });
  window.addEventListener('beforeunload', writeDiffState);
  window.addEventListener('pagehide', writeDiffState);

  /* ================= Load from Page 1 & Page 2 ================= */
  function readPageSnapshot(pageNum) {
    let live = null;
    try { live = JSON.parse(sessionStorage.getItem('json-parser-live-' + pageNum)); } catch (e) { /* ignore */ }
    if (live) {
      const obj = {
        method: live.method || 'GET',
        url: live.url || '',
        input: live.input || '',
        params: live.params || [],
        headers: live.headers || [],
        auth: live.auth || {},
        nested: live.nested !== false,
        jsonpath: live.jsonpath || '',
      };
      if (live.hasData && live.data !== undefined) {
        obj.lastResult = {
          status: live.meta && live.meta.status ? live.meta.status : { label: 'Page ' + pageNum, cls: 'ok' },
          ms: live.meta ? live.meta.ms : null,
          bytes: live.meta ? live.meta.bytes : null,
          source: (live.meta && live.meta.source) || ('Page ' + pageNum),
          resHeaders: live.resHeaders || [],
          json: live.data,
        };
      } else if (live.text != null) {
        obj.lastResult = {
          status: live.meta && live.meta.status ? live.meta.status : { label: 'Page ' + pageNum, cls: 'warn' },
          ms: live.meta ? live.meta.ms : null,
          bytes: live.meta ? live.meta.bytes : null,
          source: (live.meta && live.meta.source) || ('Page ' + pageNum),
          resHeaders: live.resHeaders || [],
          text: live.text,
        };
      }
      return obj;
    }

    const lsKey = pageNum === '1' ? 'json-parser-state-v1' : 'json-parser-page2-v1';
    let raw = null;
    try { raw = JSON.parse(localStorage.getItem(lsKey)); } catch (e) { /* ignore */ }
    if (!raw || raw.remember === false) return null;
    const obj = {
      method: raw.method || 'GET',
      url: raw.url || '',
      input: raw.input || '',
      params: raw.params || [],
      headers: raw.headers || [],
      auth: raw.auth || {},
      nested: raw.nested !== false,
      jsonpath: raw.jsonpath || '',
    };
    if (raw.lastResponse && (raw.lastResponse.json !== undefined || raw.lastResponse.text != null)) {
      obj.lastResult = {
        status: raw.lastResponse.status,
        ms: raw.lastResponse.timeMs,
        bytes: raw.lastResponse.size,
        source: raw.lastResponse.source,
        resHeaders: raw.lastResponse.headers || [],
        json: raw.lastResponse.json,
        text: raw.lastResponse.text,
      };
    }
    return obj;
  }

  function loadFromPages(collapseInputs) {
    const p1 = readPageSnapshot('1');
    const p2 = readPageSnapshot('2');
    if (!p1 && !p2) {
      toast('Nothing found on Page 1 or Page 2 yet');
      return false;
    }
    sideA.importState(p1 || { method: 'GET', url: '', input: '', params: [], headers: [] });
    sideB.importState(p2 || { method: 'GET', url: '', input: '', params: [], headers: [] });
    if (collapseInputs) {
      diffState.inputsCollapsed = true;
      diffEl.inputsPane.classList.add('collapsed');
      diffEl.toggleInputsBtn.textContent = '▼ Show inputs';
    }
    recomputeDiff();
    writeDiffState();
    return true;
  }

  const loadPagesBtn = $('#loadPagesBtn');
  if (loadPagesBtn) {
    loadPagesBtn.addEventListener('click', () => {
      if (loadFromPages(false)) toast('Loaded Page 1 (Side A) & Page 2 (Side B)');
    });
  }

  /* ================= Init ================= */
  loadDiffState();
  const fromPages = typeof location !== 'undefined' && /[?&]from=pages\b/.test(location.search || '');
  if (fromPages) loadFromPages(true);
  recomputeDiff();
})();
