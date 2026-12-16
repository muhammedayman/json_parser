(function () {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

  const DIFF_PREFS_KEY = 'json-parser-diff-prefs-v1';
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
  function formatPath(path) {
    return path && path.length ? JSONPath.formatPath(path) : '$';
  }

  /* ================= Diff UI Elements & State ================= */
  const diffEl = {
    inputsPane: $('#inputsPane'),
    hSplitter: $('#hSplitter'),
    toggleInputsBtn: $('#toggleInputsBtn'),
    refreshPagesBtn: $('#refreshPagesBtn'),
    swapABBtn: $('#swapABBtn'),
    diffSampleBtn: $('#diffSampleBtn'),
    summary: $('#diffSummary'),
    changesCount: $('#changesCount'),
    search: $('#diffSearch'),
    searchCount: $('#diffSearchCount'),
    onlyDiffs: $('#onlyDiffsToggle'),
    sortKeys: $('#sortKeysToggle'),
    sbsHeader: $('#sbsHeader'),
    headTitleA: $('#headTitleA'),
    headTitleB: $('#headTitleB'),
    pillA: $('#pillA'),
    pillB: $('#pillB'),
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
    inputsOpen: false,
  };

  /* ================= Side Editor Controller ================= */
  function createSide(badge, defaultTitle, container, onChanged) {
    const tpl = $('#sideTemplate').content.cloneNode(true);
    container.appendChild(tpl);

    const ref = {};
    $$('[data-el]', container).forEach((el) => { ref[el.dataset.el] = el; });
    ref.badge.textContent = badge;
    ref.title.textContent = defaultTitle;

    const side = {
      badge,
      title: defaultTitle,
      container,
      ref,
      data: undefined,
      hasData: false,
      errorMsg: '',
      status: { label: 'Ready', cls: '' },
      source: '',
    };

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

    function setMeta(status, source) {
      side.status = { label: status.label || 'Ready', cls: status.cls || '' };
      side.source = source || '';
      ref.statusPill.textContent = side.status.label;
      ref.statusPill.className = 'pill ' + side.status.cls;
      ref.sourceLabel.textContent = side.source;
      ref.sourceLabel.title = side.source;
    }

    function setInputStatus(cls, text) {
      ref.inputStatus.className = 'statusline ' + cls;
      ref.inputStatus.textContent = text || '';
    }

    function parseEditor() {
      const text = ref.input.value;
      if (!text.trim()) {
        side.data = undefined;
        side.hasData = false;
        side.errorMsg = '';
        setMeta({ label: 'Empty' }, '');
        setInputStatus('', '');
        onChanged();
        return;
      }
      const r = SmartJSON.parse(text, { nested: true });
      if (r.ok) {
        side.data = r.value;
        side.hasData = true;
        side.errorMsg = '';
        setMeta({ label: 'Parsed', cls: 'ok' }, 'Edited JSON');
        setInputStatus('ok', '✓ Valid JSON' + (r.fixes.length ? ' — ' + r.fixes.join(' · ') : ''));
      } else {
        side.data = undefined;
        side.hasData = false;
        side.errorMsg = r.error.message;
        setMeta({ label: 'Invalid JSON', cls: 'err' }, 'Edited JSON');
        setInputStatus('err', '✕ ' + r.error.message);
      }
      onChanged();
    }

    const liveParse = debounce(parseEditor, () => (ref.input.value.length > 1e6 ? 900 : 250));
    ref.input.addEventListener('input', () => {
      updateGutter();
      liveParse();
    });

    function setJsonData(value, meta, title) {
      if (title) {
        side.title = title;
        ref.title.textContent = title;
      }
      side.data = value;
      side.hasData = true;
      side.errorMsg = '';
      setMeta((meta && meta.status) || { label: 'Loaded', cls: 'ok' }, (meta && meta.source) || '');
      const pretty = stringify(value, 2);
      ref.input.value = pretty.length > 1500000 ? pretty.slice(0, 1500000) : pretty;
      updateGutter();
      setInputStatus('ok', `✓ Loaded from ${side.title}`);
    }

    function setEmpty(msg, meta, title) {
      if (title) {
        side.title = title;
        ref.title.textContent = title;
      }
      side.data = undefined;
      side.hasData = false;
      side.errorMsg = msg || '';
      setMeta((meta && meta.status) || { label: msg ? 'Not JSON' : 'Empty', cls: msg ? 'err' : '' }, (meta && meta.source) || '');
      ref.input.value = '';
      updateGutter();
      setInputStatus(msg ? 'err' : '', msg || '');
    }

    const sactions = {
      beautify() {
        const r = SmartJSON.parse(ref.input.value, { nested: false });
        if (!r.ok) return toast(r.empty ? 'Nothing to format' : r.error.message);
        ref.input.value = stringify(r.value, 2);
        updateGutter();
        parseEditor();
      },
      file() { ref.fileInput.click(); },
      clear() {
        ref.input.value = '';
        updateGutter();
        parseEditor();
      },
    };
    $$('[data-saction]', container).forEach((b) => b.addEventListener('click', () => sactions[b.dataset.saction]()));

    ref.fileInput.addEventListener('change', async (e) => {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      ref.input.value = await f.text();
      updateGutter();
      parseEditor();
      toast(`Loaded ${f.name}`);
    });

    const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
    container.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); container.classList.add('drop-active'); } });
    container.addEventListener('dragleave', (e) => { if (!container.contains(e.relatedTarget)) container.classList.remove('drop-active'); });
    container.addEventListener('drop', async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      container.classList.remove('drop-active');
      const f = e.dataTransfer.files[0];
      if (!f) return;
      ref.input.value = await f.text();
      updateGutter();
      parseEditor();
      toast(`Loaded ${f.name}`);
    });

    side.setJsonData = setJsonData;
    side.setEmpty = setEmpty;
    side.parseText = (text, title) => {
      if (title) { side.title = title; ref.title.textContent = title; }
      ref.input.value = text;
      updateGutter();
      parseEditor();
    };
    side.exportLoaded = () => ({
      title: side.title,
      hasData: side.hasData,
      data: side.data,
      errorMsg: side.errorMsg,
      status: side.status,
      source: side.source,
      text: ref.input.value,
    });
    side.importLoaded = (s) => {
      if (s.hasData) setJsonData(s.data, { status: s.status, source: s.source }, s.title);
      else if (s.text && s.text.trim()) side.parseText(s.text, s.title);
      else setEmpty(s.errorMsg, { status: s.status, source: s.source }, s.title);
    };

    updateGutter();
    return side;
  }

  const sideA = createSide('1', 'Page 1', $('#sideA'), scheduleDiff);
  const sideB = createSide('2', 'Page 2', $('#sideB'), scheduleDiff);

  /* ================= Load Page 1 & Page 2 Loaded Responses ================= */
  function readPageOutput(pageNum) {
    const title = 'Page ' + pageNum;

    // 1. Prefer live session data (updated on every parse / API response / JSONPath filter)
    let live = null;
    try { live = JSON.parse(sessionStorage.getItem('json-parser-live-' + pageNum)); } catch (e) { /* ignore */ }
    if (live) {
      const source = (live.meta && live.meta.source) || (live.url ? `${live.method || 'GET'} ${live.url}` : 'Parsed from input');
      const status = (live.meta && live.meta.status) || { label: 'Loaded', cls: 'ok' };
      if (live.hasData) {
        const val = live.filtered && live.view !== undefined ? live.view : live.data;
        return { ok: true, title, value: val, status, source };
      }
      if (live.text != null) {
        return { ok: false, title, error: 'Loaded response is not JSON', status, source };
      }
      if (!live.url && live.input && live.input.trim()) {
        const r = SmartJSON.parse(live.input, { nested: live.nested !== false });
        if (r.ok) {
          let val = r.value;
          if (live.jsonpath && live.jsonpath.trim() && live.jsonpath.trim() !== '$') {
            try { val = JSONPath.query(val, live.jsonpath.trim()).map((x) => x.value); } catch (e) { /* keep full */ }
          }
          return { ok: true, title, value: val, status: { label: 'Parsed', cls: 'ok' }, source: 'Parsed from input' };
        }
        return { ok: false, title, error: r.error.message, status: { label: 'Invalid JSON', cls: 'err' }, source: 'Parsed from input' };
      }
    }

    // 2. Fallback to localStorage (persisted across browser restarts/tabs)
    const lsKey = pageNum === '1' ? 'json-parser-state-v1' : 'json-parser-page2-v1';
    let raw = null;
    try { raw = JSON.parse(localStorage.getItem(lsKey)); } catch (e) { /* ignore */ }
    if (!raw || raw.remember === false) return { ok: false, title, empty: true };

    if (raw.lastResponse) {
      const lr = raw.lastResponse;
      const status = lr.status && lr.status.label ? lr.status : { label: 'Last result', cls: 'ok' };
      const source = lr.source || (raw.url ? `${raw.method || 'GET'} ${raw.url}` : '');
      if (lr.json !== undefined) {
        let val = lr.json;
        if (raw.jsonpath && raw.jsonpath.trim() && raw.jsonpath.trim() !== '$') {
          try { val = JSONPath.query(val, raw.jsonpath.trim()).map((x) => x.value); } catch (e) { /* keep full */ }
        }
        return { ok: true, title, value: val, status, source };
      }
      if (lr.text != null) {
        return { ok: false, title, error: 'Last response is not JSON', status, source };
      }
    }

    if (!raw.url && raw.input && raw.input.trim()) {
      const r = SmartJSON.parse(raw.input, { nested: raw.nested !== false });
      if (r.ok) {
        let val = r.value;
        if (raw.jsonpath && raw.jsonpath.trim() && raw.jsonpath.trim() !== '$') {
          try { val = JSONPath.query(val, raw.jsonpath.trim()).map((x) => x.value); } catch (e) { /* keep full */ }
        }
        return { ok: true, title, value: val, status: { label: 'Parsed', cls: 'ok' }, source: 'Parsed from input' };
      }
      return { ok: false, title, error: r.error.message, status: { label: 'Invalid JSON', cls: 'err' }, source: 'Parsed from input' };
    }

    return { ok: false, title, empty: true, source: raw.url ? `${raw.method || 'GET'} ${raw.url}` : '' };
  }

  function loadLoadedResponses() {
    const p1 = readPageOutput('1');
    const p2 = readPageOutput('2');

    if (p1.ok) sideA.setJsonData(p1.value, { status: p1.status, source: p1.source }, p1.title);
    else sideA.setEmpty(p1.error || '', { status: p1.status || { label: 'No response', cls: '' }, source: p1.source || '' }, p1.title);

    if (p2.ok) sideB.setJsonData(p2.value, { status: p2.status, source: p2.source }, p2.title);
    else sideB.setEmpty(p2.error || '', { status: p2.status || { label: 'No response', cls: '' }, source: p2.source || '' }, p2.title);

    recomputeDiff();
    return { p1, p2 };
  }

  diffEl.refreshPagesBtn.addEventListener('click', () => {
    loadLoadedResponses();
    toast('Refreshed outputs from Page 1 & Page 2');
  });

  diffEl.swapABBtn.addEventListener('click', () => {
    const a = sideA.exportLoaded();
    const b = sideB.exportLoaded();
    sideA.importLoaded(b);
    sideB.importLoaded(a);
    recomputeDiff();
    toast(`Swapped ${sideA.title} and ${sideB.title}`);
  });

  diffEl.diffSampleBtn.addEventListener('click', () => {
    sideA.parseText(SAMPLE_A, 'Sample A');
    sideB.parseText(SAMPLE_B, 'Sample B');
    recomputeDiff();
    toast('Loaded sample JSON comparison');
  });

  /* ================= Collapsible JSON Editors & Splitters ================= */
  function setInputsOpen(open) {
    diffState.inputsOpen = !!open;
    diffEl.inputsPane.classList.toggle('collapsed', !diffState.inputsOpen);
    diffEl.hSplitter.classList.toggle('hidden', !diffState.inputsOpen);
    diffEl.toggleInputsBtn.textContent = diffState.inputsOpen ? '▲ Hide JSON' : '▼ Edit JSON';
  }
  diffEl.toggleInputsBtn.addEventListener('click', () => setInputsOpen(!diffState.inputsOpen));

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
    };
    sp.addEventListener('pointermove', move);
    sp.addEventListener('pointerup', up);
  });

  $('#hSplitter').addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const sp = $('#hSplitter');
    sp.setPointerCapture(e.pointerId);
    sp.classList.add('dragging');
    const rect = $('#diffWorkspace').getBoundingClientRect();
    const move = (ev) => {
      const px = Math.min(window.innerHeight * 0.75, Math.max(160, ev.clientY - rect.top));
      document.documentElement.style.setProperty('--top-h', Math.round(px) + 'px');
    };
    const up = () => {
      sp.classList.remove('dragging');
      sp.removeEventListener('pointermove', move);
      sp.removeEventListener('pointerup', up);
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

  function updateSideHeaders() {
    diffEl.headTitleA.textContent = sideA.title;
    diffEl.pillA.textContent = sideA.status.label;
    diffEl.pillA.className = 'pill ' + (sideA.status.cls || '');
    diffEl.sbsSubA.textContent = sideA.source;
    diffEl.sbsSubA.title = sideA.source;

    diffEl.headTitleB.textContent = sideB.title;
    diffEl.pillB.textContent = sideB.status.label;
    diffEl.pillB.className = 'pill ' + (sideB.status.cls || '');
    diffEl.sbsSubB.textContent = sideB.source;
    diffEl.sbsSubB.title = sideB.source;
  }

  function recomputeDiff() {
    updateSideHeaders();
    if (!sideA.hasData || !sideB.hasData) {
      diffState.result = null;
      diffEl.changesCount.textContent = '0';
      renderSummaryEmpty();
      renderEmptyViewport();
      return;
    }

    diffState.result = JSONDiff.diff(sideA.data, sideB.data, { sortKeys: diffEl.sortKeys.checked });
    diffEl.changesCount.textContent = diffState.result.changes.length;
    renderSummary();
    renderDiffView();
  }

  function renderSummaryEmpty() {
    if (!sideA.hasData && !sideB.hasData) diffEl.summary.innerHTML = '<span class="pill">Ready</span>';
    else if (!sideA.hasData) diffEl.summary.innerHTML = `<span class="pill warn">Waiting for ${escapeHtml(sideA.title)}</span>`;
    else diffEl.summary.innerHTML = `<span class="pill warn">Waiting for ${escapeHtml(sideB.title)}</span>`;
  }

  function renderEmptyViewport() {
    diffEl.sbsHeader.classList.add('hidden');
    diffEl.changesWrap.classList.add('hidden');
    diffEl.tree.classList.remove('hidden');
    let msg;
    if (!sideA.hasData && !sideB.hasData) {
      msg = 'No loaded JSON response found yet. Open <a href="index.html" style="color:var(--accent-2)">Page 1</a> and <a href="page2.html" style="color:var(--accent-2)">Page 2</a> to parse JSON or call an API, or click <b>▼ Edit JSON</b> / <b>Sample</b>.';
    } else if (!sideA.hasData) {
      msg = sideA.errorMsg
        ? `${escapeHtml(sideA.title)} error: <code>${escapeHtml(sideA.errorMsg)}</code>`
        : `No loaded response from <a href="index.html" style="color:var(--accent-2)">${escapeHtml(sideA.title)}</a> yet.`;
    } else {
      msg = sideB.errorMsg
        ? `${escapeHtml(sideB.title)} error: <code>${escapeHtml(sideB.errorMsg)}</code>`
        : `No loaded response from <a href="page2.html" style="color:var(--accent-2)">${escapeHtml(sideB.title)}</a> yet.`;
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
    savePrefs();
  }));

  diffEl.onlyDiffs.addEventListener('change', () => { renderDiffView(); savePrefs(); });
  diffEl.sortKeys.addEventListener('change', () => { recomputeDiff(); savePrefs(); });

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

    if (mode === 'changes') renderChangesTable();
    else DiffTree.render(diffState.result.tree, mode);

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
      return node.children ? node.children.filter(nodeMatchesFilter) : [];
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
            ? `<span class="summary" data-summary="↔ ${totalSize} ↦"></span><span class="${bc} close-inline">${c}</span>${comma}<span class="d-meta">${metaTxt}</span>`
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
            ? `<span class="summary" data-summary="↔ ${totalSize} ↦"></span><span class="${bc} close-inline">${c}</span>${comma}<span class="d-meta">${metaTxt}</span>`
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
      for (let i = start; i < end; i++) frag.appendChild(build(kids[i], elNode._depth + 1, i === kids.length - 1, limit));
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
      if (typeof window.scrollTo === 'function') window.scrollTo({ top: 0 });
    }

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

    function diffCellScope(elNode, sideKind) {
      if (currentMode !== 'sbs') return elNode._row;
      return elNode._row ? elNode._row.querySelector('.d-cell.' + sideKind) : null;
    }

    function selectedContentText(scope, range) {
      if (!scope) return '';
      let out = '';
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, {
        acceptNode(tn) {
          const p = tn.parentElement;
          if (!p || p.closest('.d-gutter, .d-tog, .summary, .d-meta, .diff-tools')) return NodeFilter.FILTER_REJECT;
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

    function diffCollapsedTouched(elNode, sideKind, range) {
      if (!elNode._kids || !elNode._kids.length || !elNode.classList.contains('collapsed')) return false;
      const scope = diffCellScope(elNode, sideKind);
      if (!scope || !range.intersectsNode(scope)) return false;
      const openBr = scope.querySelector('.d-content > .br:not(.close-inline)');
      const sum = scope.querySelector('.d-content > .summary');
      const closeBr = scope.querySelector('.d-content > .close-inline');
      return (openBr && range.intersectsNode(openBr))
        || (sum && range.intersectsNode(sum))
        || (closeBr && range.intersectsNode(closeBr));
    }

    function minDiffDepth(elNode, sideKind, range) {
      if (!range.intersectsNode(elNode)) return Infinity;
      const scope = diffCellScope(elNode, sideKind);
      let min = Infinity;
      if ((scope && range.intersectsNode(scope) && selectedContentText(scope, range)) || diffCollapsedTouched(elNode, sideKind, range)) {
        min = Math.min(min, elNode._depth);
      }
      if (elNode._children && !elNode.classList.contains('collapsed') && range.intersectsNode(elNode._children)) {
        for (const ch of elNode._children.children) {
          if (ch.classList && ch.classList.contains('d-node')) min = Math.min(min, minDiffDepth(ch, sideKind, range));
        }
      }
      return min;
    }

    function collectDiffLines(elNode, sideKind, range, baseDepth, lines) {
      if (!range.intersectsNode(elNode)) return;
      const d = elNode._diff;
      const scope = diffCellScope(elNode, sideKind);
      if (diffCollapsedTouched(elNode, sideKind, range)) {
        const val = currentMode === 'sbs'
          ? (sideKind === 'left' ? d.valA : d.valB)
          : (d.valB !== undefined ? d.valB : d.valA);
        const keyEl = scope.querySelector('.d-content > .key');
        const includeKey = !!(keyEl && range.intersectsNode(keyEl) && selectedContentText(keyEl, range));
        const commaEl = scope.querySelector('.d-content > .comma');
        const includeComma = !!(commaEl && range.intersectsNode(commaEl) && selectedContentText(commaEl, range));
        const indent = '  '.repeat(Math.max(0, elNode._depth - baseDepth));
        let json = stringify(val, 2);
        if (indent) json = json.split('\n').map((l, i) => (i === 0 ? l : indent + l)).join('\n');
        const prefix = includeKey && typeof d.key === 'string' ? JSON.stringify(d.key) + ': ' : '';
        lines.push({ text: indent + prefix + json + (includeComma ? ',' : ''), singleNoKeyComma: !includeKey && includeComma });
        return;
      }
      if (scope && range.intersectsNode(scope)) {
        const txt = selectedContentText(scope, range);
        if (txt) lines.push({ text: '  '.repeat(Math.max(0, elNode._depth - baseDepth)) + txt });
      }
      if (elNode._children && range.intersectsNode(elNode._children)) {
        for (const ch of elNode._children.children) {
          if (ch.classList && ch.classList.contains('d-node')) collectDiffLines(ch, sideKind, range, baseDepth, lines);
        }
      }
      const closeRow = elNode.lastElementChild;
      if (closeRow && closeRow.classList.contains('d-close') && range.intersectsNode(closeRow)) {
        const closeScope = currentMode === 'sbs' ? closeRow.querySelector('.d-cell.' + sideKind) : closeRow;
        const txt = selectedContentText(closeScope, range);
        if (txt) lines.push({ text: '  '.repeat(Math.max(0, elNode._depth - baseDepth)) + txt });
      }
    }

    root.addEventListener('copy', (e) => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount || !e.clipboardData) return;
      const range = sel.getRangeAt(0);
      if (!range.intersectsNode(root)) return;
      const startEl = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
      const startCell = startEl && startEl.closest('.d-cell');
      const sideKind = currentMode === 'sbs' && startCell && startCell.classList.contains('right') ? 'right' : 'left';
      if (!$$('.d-node.collapsed', root).some((n) => diffCollapsedTouched(n, sideKind, range))) return;
      const rootNode = nodeMap.get('[]');
      if (!rootNode) return;
      const baseDepth = minDiffDepth(rootNode, sideKind, range);
      if (!Number.isFinite(baseDepth)) return;
      const lines = [];
      collectDiffLines(rootNode, sideKind, range, baseDepth, lines);
      if (!lines.length) return;
      if (lines.length === 1 && lines[0].singleNoKeyComma) lines[0].text = lines[0].text.replace(/,$/, '');
      e.clipboardData.setData('text/plain', lines.map((l) => l.text).join('\n'));
      e.preventDefault();
    });

    tools.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b || !toolsNode) return;
      const d = toolsNode._diff;
      const p = formatPath(d.path);
      if (b.dataset.dt === 'path') copyText(p, 'Copied path ' + p);
      else if (b.dataset.dt === 'a') {
        if (d.status === 'added') toast(`Not present in ${sideA.title}`);
        else copyText(typeof d.valA === 'string' ? d.valA : stringify(d.valA, 2), `Copied ${sideA.title} value`);
      } else if (b.dataset.dt === 'b') {
        if (d.status === 'removed') toast(`Not present in ${sideB.title}`);
        else copyText(typeof d.valB === 'string' ? d.valB : stringify(d.valB, 2), `Copied ${sideB.title} value`);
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
      wrap.innerHTML = `<div class="placeholder"><div class="big">✓</div><div>${diffState.result.changes.length === 0 ? `No differences — ${escapeHtml(sideA.title)} and ${escapeHtml(sideB.title)} are identical.` : 'No differences match the current filter.'}</div></div>`;
      return;
    }

    const limit = Math.min(rows.length, 2000);
    let html = `<table class="changes-table"><thead><tr><th>#</th><th>Status</th><th>JSONPath</th><th>${escapeHtml(sideA.title)}</th><th>${escapeHtml(sideB.title)}</th><th></th></tr></thead><tbody>`;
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

  /* ================= View Prefs ================= */
  function savePrefs() {
    try {
      localStorage.setItem(DIFF_PREFS_KEY, JSON.stringify({
        onlyDiffs: diffEl.onlyDiffs.checked,
        sortKeys: diffEl.sortKeys.checked,
        viewMode: diffState.viewMode,
      }));
    } catch (e) { /* ignore */ }
  }
  function loadPrefs() {
    let p = null;
    try { p = JSON.parse(localStorage.getItem(DIFF_PREFS_KEY)); } catch (e) { /* ignore */ }
    if (!p) return;
    diffEl.onlyDiffs.checked = !!p.onlyDiffs;
    diffEl.sortKeys.checked = !!p.sortKeys;
    if (p.viewMode && ['sbs', 'unified', 'changes'].includes(p.viewMode)) {
      diffState.viewMode = p.viewMode;
      $$('.diff-vtab').forEach((x) => x.classList.toggle('active', x.dataset.view === diffState.viewMode));
    }
  }

  /* ================= Init ================= */
  loadPrefs();
  setInputsOpen(false);
  loadLoadedResponses();
})();
