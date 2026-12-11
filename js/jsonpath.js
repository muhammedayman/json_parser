/*
 * Small JSONPath engine (Goessner-style, like Insomnia's response filter).
 * Supports: $  .key  ['key']  ["a","b"]  [0]  [-1]  [0:5:2]  [*]  .*  ..key  ..[*]
 *           [?(@.price < 10 && @.type == 'X')]  [?(@.name =~ /abc/i)]  [(@.length-1)]
 */
(function (global) {
  'use strict';

  const IDENT = /^[A-Za-z_$][\w$]*$/;
  const hasOwn = Object.prototype.hasOwnProperty;

  function formatPath(path) {
    let s = '$';
    for (const k of path) {
      if (typeof k === 'number') s += `[${k}]`;
      else if (IDENT.test(k)) s += '.' + k;
      else s += "['" + String(k).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "']";
    }
    return s;
  }

  function findClose(src, start) {
    let depth = 0;
    let q = null;
    for (let i = start; i < src.length; i++) {
      const c = src[i];
      if (q) {
        if (c === '\\') { i++; continue; }
        if (c === q) q = null;
        continue;
      }
      if (c === "'" || c === '"') { q = c; continue; }
      if (c === '[' || c === '(') depth++;
      else if (c === ']' || c === ')') {
        depth--;
        if (depth === 0) return i;
      }
    }
    throw new Error("Missing closing ']'");
  }

  function splitTop(s) {
    const parts = [];
    let depth = 0, q = null, cur = '';
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (q) {
        cur += c;
        if (c === '\\') { cur += s[++i] || ''; continue; }
        if (c === q) q = null;
        continue;
      }
      if (c === "'" || c === '"') { q = c; cur += c; continue; }
      if (c === '(' || c === '[') depth++;
      else if (c === ')' || c === ']') depth--;
      if (c === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
      cur += c;
    }
    parts.push(cur);
    return parts;
  }

  function unquote(s) {
    let out = '';
    for (let i = 1; i < s.length - 1; i++) {
      const c = s[i];
      if (c === '\\' && i < s.length - 2) out += s[++i];
      else out += c;
    }
    return out;
  }

  /* ----- filter / script expressions ----- */
  const cache = new Map();
  const reTest = (r, v) => (r instanceof RegExp ? r.test(String(v)) : false);

  function compile(expr) {
    if (cache.has(expr)) return cache.get(expr);
    if (cache.size > 300) cache.clear();

    const e = expr.replace(/([@$][^\s=!<>&|()]*)\s*=~\s*(\/(?:\\.|[^\/\\])+\/[a-z]*)/g, '__re($2, $1)');
    let js = '';
    let q = null;
    for (let i = 0; i < e.length; i++) {
      const c = e[i];
      if (q) {
        js += c;
        if (c === '\\') { js += e[++i] || ''; continue; }
        if (c === q) q = null;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') { q = c; js += c; continue; }
      if (c === '/' && /[(,]\s*$/.test(js)) { q = '/'; js += c; continue; }
      if (c === '@') { js += '__at'; continue; }
      if (c === '$' && !/[\w$]$/.test(js)) { js += '__root'; continue; }
      if (c === '=' && !/[=!<>]$/.test(js) && e[i + 1] !== '=' && e[i + 1] !== '>') { js += '=='; continue; }
      js += c;
    }

    let fn;
    try {
      // eslint-disable-next-line no-new-func
      fn = new Function('__at', '__root', '__re',
        '"use strict"; try { return (' + js + '); } catch (e) { return undefined; }');
    } catch (err) {
      throw new Error('Invalid expression: ' + expr);
    }
    const wrapped = (at, root) => fn(at, root, reTest);
    cache.set(expr, wrapped);
    return wrapped;
  }

  function parseSelector(raw) {
    const s = raw.trim();
    if (!s) throw new Error('Empty selector []');
    if (s === '*') return { k: 'wild' };
    if (s.length >= 2 && (s[0] === "'" || s[0] === '"') && s[s.length - 1] === s[0]) return { k: 'name', v: unquote(s) };
    if (/^-?\d+$/.test(s)) return { k: 'index', v: parseInt(s, 10) };
    const sl = /^(-?\d*)\s*:\s*(-?\d*)(?:\s*:\s*(-?\d*))?$/.exec(s);
    if (sl) {
      return {
        k: 'slice',
        start: sl[1] === '' ? null : +sl[1],
        end: sl[2] === '' ? null : +sl[2],
        step: sl[3] ? +sl[3] : 1,
      };
    }
    if (s[0] === '?') {
      const e = s.slice(1).trim();
      if (!e) throw new Error('Empty filter expression');
      return { k: 'filter', fn: compile(e) };
    }
    if (s[0] === '(' && s[s.length - 1] === ')') return { k: 'script', fn: compile(s.slice(1, -1)) };
    return { k: 'name', v: s };
  }

  function parse(path) {
    let p = String(path).trim();
    if (!p) return [];
    let i = 0;
    if (p[0] === '$') i = 1;
    else if (p[0] !== '.' && p[0] !== '[') p = '.' + p;

    const segs = [];
    while (i < p.length) {
      const c = p[i];
      if (/\s/.test(c)) { i++; continue; }
      if (c === '.') {
        let desc = false;
        if (p[i + 1] === '.') { desc = true; i += 2; } else i++;
        if (i >= p.length) break; // trailing "." or ".." while typing
        if (p[i] === '[') {
          const end = findClose(p, i);
          segs.push({ desc, sels: splitTop(p.slice(i + 1, end)).map(parseSelector) });
          i = end + 1;
          continue;
        }
        if (p[i] === '*') { segs.push({ desc, sels: [{ k: 'wild' }] }); i++; continue; }
        const m = /^[^.\[\s]+/.exec(p.slice(i));
        if (!m) throw new Error(`Expected a key at position ${i}`);
        segs.push({ desc, sels: [{ k: 'name', v: m[0] }] });
        i += m[0].length;
        continue;
      }
      if (c === '[') {
        const end = findClose(p, i);
        segs.push({ desc: false, sels: splitTop(p.slice(i + 1, end)).map(parseSelector) });
        i = end + 1;
        continue;
      }
      throw new Error(`Unexpected '${c}' at position ${i}`);
    }
    return segs;
  }

  function eachChild(n, fn) {
    const v = n.value;
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) fn({ path: n.path.concat([i]), value: v[i] });
    } else if (v !== null && typeof v === 'object') {
      for (const k of Object.keys(v)) fn({ path: n.path.concat([k]), value: v[k] });
    }
  }

  function walk(n, fn) {
    fn(n);
    eachChild(n, (c) => walk(c, fn));
  }

  function sliceIndexes(len, start, end, step) {
    const out = [];
    if (step === 0) return out;
    const norm = (x) => (x < 0 ? Math.max(len + x, step < 0 ? -1 : 0) : Math.min(x, step < 0 ? len - 1 : len));
    const lo = start == null ? (step > 0 ? 0 : len - 1) : norm(start);
    const hi = end == null ? (step > 0 ? len : -1) : norm(end);
    if (step > 0) for (let i = lo; i < hi; i += step) out.push(i);
    else for (let i = lo; i > hi; i += step) out.push(i);
    return out;
  }

  function apply(n, sels, out, root) {
    const v = n.value;
    const isArr = Array.isArray(v);
    const isObj = v !== null && typeof v === 'object' && !isArr;
    const pushIndex = (i) => {
      const j = i < 0 ? v.length + i : i;
      if (j >= 0 && j < v.length) out.push({ path: n.path.concat([j]), value: v[j] });
    };
    for (const s of sels) {
      switch (s.k) {
        case 'name':
          if (isObj && hasOwn.call(v, s.v)) out.push({ path: n.path.concat([s.v]), value: v[s.v] });
          else if (isArr && /^-?\d+$/.test(s.v)) pushIndex(parseInt(s.v, 10));
          break;
        case 'wild':
          eachChild(n, (c) => out.push(c));
          break;
        case 'index':
          if (isArr) pushIndex(s.v);
          break;
        case 'slice':
          if (isArr) for (const i of sliceIndexes(v.length, s.start, s.end, s.step)) out.push({ path: n.path.concat([i]), value: v[i] });
          break;
        case 'filter':
          eachChild(n, (c) => { if (s.fn(c.value, root)) out.push(c); });
          break;
        case 'script':
          if (isArr || isObj) {
            const r = s.fn(v, root);
            if (typeof r === 'number' && isArr) pushIndex(r);
            else if (typeof r === 'string' && isObj && hasOwn.call(v, r)) out.push({ path: n.path.concat([r]), value: v[r] });
          }
          break;
      }
    }
  }

  /** query(data, path) -> [{ path: [...keys], value }] */
  function query(root, path) {
    const segs = parse(path);
    let nodes = [{ path: [], value: root }];
    for (const seg of segs) {
      const next = [];
      for (const n of nodes) {
        if (seg.desc) walk(n, (m) => apply(m, seg.sels, next, root));
        else apply(n, seg.sels, next, root);
      }
      nodes = next;
    }
    return nodes;
  }

  global.JSONPath = { query, parse, formatPath };
})(window);
