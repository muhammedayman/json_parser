/*
 * SmartJSON — tolerant JSON parsing.
 * Handles: plain JSON, JSON wrapped in quotes ('{...}'), JSON-encoded strings ("{\"a\":1}"),
 * escaped JSON ({\"type\": \"CHILD\"}), Python / JS literals ({'ok': True, 'x': None}),
 * comments and trailing commas. Optionally expands strings that themselves contain JSON.
 */
(function (global) {
  'use strict';

  function setProp(obj, key, value) {
    if (key === '__proto__') {
      Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
    } else {
      obj[key] = value;
    }
  }

  function looksLikeJson(s) {
    const t = s.trim();
    return (t[0] === '{' && t[t.length - 1] === '}') || (t[0] === '[' && t[t.length - 1] === ']');
  }

  /** Remove one pair of wrapping quotes when what is inside looks like an object/array. */
  function stripWrapper(s, allowDouble) {
    if (s.length < 2) return s;
    const q = s[0];
    if (q !== s[s.length - 1]) return s;
    if (q === "'" || q === '`' || (allowDouble && q === '"')) {
      const inner = s.slice(1, -1).trim();
      if (inner[0] === '{' || inner[0] === '[') return inner;
    }
    return s;
  }

  /**
   * Repair JSON that was cut off (e.g. logs truncated at N chars): close an open string,
   * drop a dangling key / comma, and close every open array / object.
   * Returns { value } or null when the text is not truncated JSON.
   */
  function repairTruncated(s) {
    const stack = [];
    let inStr = false, esc = false, lastComma = -1, stackAtComma = null;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{') stack.push('}');
      else if (c === '[') stack.push(']');
      else if (c === '}' || c === ']') { if (stack.pop() !== c) return null; }
      else if (c === ',') { lastComma = i; stackAtComma = stack.slice(); }
    }
    if (!stack.length) return null; // complete (or not JSON at all)
    const close = (st) => st.slice().reverse().join('');
    let a = s;
    if (inStr) a = a.replace(/\\u[0-9a-fA-F]{0,3}$/, '').replace(/(^|[^\\])((?:\\\\)*)\\$/, '$1$2') + '"';
    a = a.replace(/\s+$/, '');
    const closers = close(stack);
    const tries = [
      a + closers,
      a.replace(/,$/, '') + closers,
      a.replace(/[-+.eE]$/, '') + closers,
      a.replace(/:$/, ': null') + closers,
      a.replace(/\b[a-zA-Z]+$/, 'null') + closers,
      a + ': null' + closers,
    ].map((t) => ({ t, closed: stack.length, str: inStr }));
    if (lastComma >= 0) tries.push({ t: s.slice(0, lastComma) + close(stackAtComma), closed: stackAtComma.length, str: false });
    for (const x of tries) {
      try { return { value: JSON.parse(x.t), closed: x.closed, strClosed: x.str }; } catch (e) { /* next */ }
    }
    return null;
  }

  /* ---------- fragments: JSON whose beginning was cut off ---------- */
  const MISSING_KEY = '_missing_key';

  function tryAny(t) {
    try { return { ok: true, value: JSON.parse(t) }; } catch (e) { /* next */ }
    try { return { ok: true, value: relaxedParse(t) }; } catch (e) { /* next */ }
    return { ok: false };
  }

  /**
   * Add missing brackets at either end, e.g.
   *   "a": 1}          -> {"a": 1}
   *   "a": {"b": [1, 2  -> {"a": {"b": [1, 2]}}
   *   "a": 1, "b": 2   -> {"a": 1, "b": 2}
   */
  function closeMissingOpeners(t) {
    const stack = [];
    const missing = [];
    let inStr = false, esc = false;
    for (let i = 0; i < t.length; i++) {
      const c = t[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{' || c === '[') stack.push(c === '{' ? '}' : ']');
      else if (c === '}' || c === ']') {
        if (stack.length) stack.pop();
        else missing.push(c === '}' ? '{' : '[');
      }
    }
    const bareMembers = !missing.length && !stack.length && /^"(?:[^"\\]|\\.)*"\s*:/.test(t);
    if (!missing.length && !bareMembers && !(stack.length && /^"(?:[^"\\]|\\.)*"\s*:/.test(t))) return null;

    const openers = bareMembers ? ['{'] : missing.reverse(); // outermost first
    if (!openers.length) openers.push('{'); // only closers missing but text starts with  "key":
    // Every outer object holds the next container as its first value, which needs a key.
    const KEY = '"' + MISSING_KEY + '": ';
    const outer = openers.slice(0, -1).map((o) => (o === '{' ? o + KEY : o)).join('');
    const inner = openers[openers.length - 1];
    let closers = stack.slice().reverse().join('');
    let body = t;
    if (inStr) body = body.replace(/\\$/, '') + '"';
    if (bareMembers) closers = '}';
    else if (!missing.length) closers += '}';
    const heads = [];
    // extra = 1: one more enclosing object, cut at both ends, e.g.  "c": 3}, "d": {"e": [4
    for (let extra = 0; extra <= (stack.length && missing.length ? 1 : 0); extra++) {
      const pre = extra ? '{' + KEY : '';
      const post = extra ? '}' : '';
      const ops = extra ? ['{'].concat(openers) : openers;
      heads.push({ head: pre + outer + inner, post, ops, innerKey: false, keyed: extra > 0 || (openers.length > 1 && openers.slice(0, -1).includes('{')) });
      // the text itself starts with a value that has no key:  "x", "b": 1}  ->  {"_missing_key": "x", "b": 1}
      if (inner === '{' && !bareMembers) heads.push({ head: pre + outer + inner + KEY, post, ops, innerKey: true, keyed: true });
    }
    const done = (h, value, nClose, strClosed) => {
      // paths of the containers whose opening bracket we added, and of the placeholder keys
      const openPaths = [];
      const keyPaths = [];
      let p = [];
      h.ops.forEach((o, i) => {
        openPaths.push(p);
        if (i < h.ops.length - 1) {
          p = p.concat([o === '{' ? MISSING_KEY : 0]);
          if (o === '{') keyPaths.push(p);
        }
      });
      if (h.innerKey) keyPaths.push(p.concat([MISSING_KEY]));
      return {
        value, openers: h.ops, added: { open: h.ops.length, close: nClose }, keyed: h.keyed,
        repair: { openPaths, keyPaths, closed: nClose, strClosed: !!strClosed },
      };
    };
    for (const h of heads) {
      const r = tryAny(h.head + body + closers + h.post);
      if (r.ok) return done(h, r.value, closers.length + h.post.length, inStr);
    }
    if (closers) {
      for (const h of heads) {
        const rep = repairTruncated(h.head + t); // let the truncation repair choose how to close
        if (rep) return done(h, rep.value, rep.closed, rep.strClosed);
      }
    }
    return null;
  }

  /**
   * Recover JSON whose start is missing (and that may carry stray quotes at the ends).
   * Returns { value, fixes[], removed: { before, after } } or null.
   */
  function fixFragment(s) {
    if (s.length > 5e6) return null;
    const lead = /^[\s'"`]+/;
    const trail = /[\s'"`;]+$/;
    const variants = [];
    const add = (t, before, after) => { if (t && !variants.some((v) => v.t === t)) variants.push({ t, before, after }); };
    add(s, '', '');
    const tl = s.replace(trail, (m) => (m.trim() ? '' : m));
    add(tl.trim(), '', s.slice(tl.length).trim());
    const ld = s.replace(lead, '');
    add(ld.trim(), s.slice(0, s.length - ld.length).trim(), '');
    const both = ld.replace(trail, '');
    add(both.trim(), s.slice(0, s.length - ld.length).trim(), ld.slice(both.length).trim());

    // a stray ' at one end means the text was single-quoted, where an apostrophe is written ''
    for (let i = variants.length - 1; i >= 0; i--) {
      const v = variants[i];
      if ((v.before + v.after).indexOf("'") !== -1 && v.t.indexOf("''") !== -1) {
        variants.splice(i, 0, { t: v.t.replace(/''/g, "'"), before: v.before, after: v.after, sql: true });
      }
    }

    for (const v of variants) {
      let r = closeMissingOpeners(v.t);
      let cutBefore = '';
      if (!r && v.t[0] !== '{' && v.t[0] !== '[') {
        // the cut may fall inside a key or string: drop text up to an early  , "key"
        // ... or at the first  "key":  after other text
        const re = /,\s*(?=")|(?:^|\s)(?="(?:[^"\\]|\\.)*"\s*:)/g;
        let m, tries = 0;
        while (!r && (m = re.exec(v.t)) && tries++ < 40 && m.index < 20000) {
          if (m[0] === '') re.lastIndex++;
          const at = m.index + m[0].length;
          if (at === 0) continue;
          r = closeMissingOpeners(v.t.slice(at).trim());
          if (r) cutBefore = v.t.slice(0, at);
        }
      }
      if (r) {
        const fixes = [];
        if (v.sql) fixes.push("Converted '' to '");
        const removed = { before: (v.before + cutBefore).trim(), after: v.after };
        if (removed.before.length > 1 || removed.after.length > 1) fixes.push('Removed text that is not part of the JSON');
        else if (removed.before || removed.after) fixes.push('Removed a stray quote');
        const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
        const what = [`${pl(r.added.open, 'missing opening bracket')} (${r.openers.join(' ')})`];
        if (r.added.close) what.push(pl(r.added.close, 'missing closing bracket'));
        fixes.push(`⚠ Brackets were missing — added ${what.join(' and ')}` +
          (r.keyed ? `; a value without a key is shown as "${MISSING_KEY}"` : ''));
        return { value: r.value, fixes, removed, repair: r.repair };
      }
    }
    return null;
  }

  /** Last resort: find the biggest {...} / [...] in the text that parses (or can be repaired). */
  function extractLargest(s) {
    if (s.length > 5e6) return null;
    let best = null;
    let budget = 3e7; // characters scanned
    let starts = 0;
    for (let i = 0; i < s.length && starts < 400 && budget > 0; i++) {
      const c = s[i];
      if (c !== '{' && c !== '[') continue;
      if (best && s.length - i <= best.end - best.start) break; // cannot beat it any more
      starts++;
      // find the matching close, string-aware
      const stack = [];
      let inStr = false, esc = false, end = -1;
      for (let j = i; j < s.length; j++) {
        budget--;
        const d = s[j];
        if (inStr) {
          if (esc) esc = false;
          else if (d === '\\') esc = true;
          else if (d === '"') inStr = false;
          continue;
        }
        if (d === '"') inStr = true;
        else if (d === '{' || d === '[') stack.push(d === '{' ? '}' : ']');
        else if (d === '}' || d === ']') {
          if (stack.pop() !== d) break;
          if (!stack.length) { end = j + 1; break; }
        }
      }
      let value, ok = false, stop = end, repInfo = null;
      if (end > 0) {
        const r = tryAny(s.slice(i, end));
        if (r.ok) { ok = true; value = r.value; }
      } else if (!best) {
        const rep = repairTruncated(s.slice(i));
        if (rep && rep.value && typeof rep.value === 'object') { ok = true; value = rep.value; stop = s.length; repInfo = rep; }
      }
      if (ok && value && typeof value === 'object' && (!best || stop - i > best.end - best.start)) {
        best = { start: i, end: stop, value, repInfo };
      }
    }
    if (!best) return null;
    return {
      value: best.value,
      repair: best.repInfo ? { openPaths: [], keyPaths: [], closed: best.repInfo.closed, strClosed: best.repInfo.strClosed } : null,
      removed: { before: s.slice(0, best.start).trim(), after: s.slice(best.end).trim() },
    };
  }

  /** Undo one level of string escaping: \" -> ", \\ -> \, \n -> newline, \uXXXX -> char. */
  function unescapeOnce(s) {
    let out = '';
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c !== '\\' || i === s.length - 1) { out += c; continue; }
      const n = s[++i];
      switch (n) {
        case 'n': out += '\n'; break;
        case 't': out += '\t'; break;
        case 'r': out += '\r'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case 'u': {
          const hex = s.substr(i + 1, 4);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 4; }
          else out += '\\u';
          break;
        }
        default: out += n; // \" \\ \/ \'
      }
    }
    return out;
  }

  function lineCol(text, pos) {
    const before = text.slice(0, pos);
    const line = before.split('\n').length;
    const col = pos - before.lastIndexOf('\n');
    return { line, col };
  }

  function cleanMessage(msg) {
    return String(msg)
      .replace(/^JSON\.parse:\s*/, '')
      .replace(/\s*\(line \d+ column \d+\)/, '')
      .replace(/\s*(in JSON )?at position \d+/, '')
      .replace(/\s*at line \d+ column \d+ of the JSON data/, '')
      .replace(/^./, (c) => c.toUpperCase());
  }

  function tryStrict(s) {
    try {
      return { ok: true, value: JSON.parse(s) };
    } catch (e) {
      const msg = String(e.message || e);
      let pos = null;
      let m = /position (\d+)/.exec(msg);
      if (m) pos = +m[1];
      else if ((m = /line (\d+) column (\d+)/i.exec(msg))) {
        const lines = s.split('\n');
        pos = 0;
        for (let i = 0; i < +m[1] - 1 && i < lines.length; i++) pos += lines[i].length + 1;
        pos += +m[2] - 1;
      }
      return { ok: false, error: { message: cleanMessage(msg), pos } };
    }
  }

  /* ---------- relaxed recursive-descent parser ---------- */
  function relaxedParse(src) {
    relaxedParse.converted = 0;
    let i = 0;
    const len = src.length;

    function fail(msg) {
      const { line, col } = lineCol(src, i);
      const err = new Error(`${msg} at line ${line}, column ${col}`);
      err.pos = i;
      throw err;
    }
    function ws() {
      while (i < len) {
        const c = src[i];
        if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\u00a0' || c === '\ufeff') { i++; continue; }
        if (c === '/' && src[i + 1] === '/') { while (i < len && src[i] !== '\n') i++; continue; }
        if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? len : e + 2; continue; }
        if (c === '#') { while (i < len && src[i] !== '\n') i++; continue; }
        break;
      }
    }
    function identifier() {
      const re = /[A-Za-z_$][\w$]*/y;
      re.lastIndex = i;
      const r = re.exec(src);
      if (!r) return '';
      i += r[0].length;
      return r[0];
    }
    function value() {
      ws();
      if (i >= len) fail('Unexpected end of input');
      const c = src[i];
      if (c === '{') return object();
      if (c === '[') return array(']');
      if (c === '(') return array(')');
      if (c === '"' || c === "'") return string();
      if (c === '-' || c === '+' || c === '.' || (c >= '0' && c <= '9')) return number();
      if (c === '<') return angleObject();
      const start = i;
      let id = identifier();
      if (!id) fail(`Unexpected character '${c}'`);
      // Python string prefixes: b'..', u'..', r'..'
      if (/^(b|u|r|br|rb)$/i.test(id) && (src[i] === "'" || src[i] === '"')) return string();
      // dotted names: datetime.datetime, uuid.UUID, decimal.Decimal
      while (src[i] === '.' && /[A-Za-z_]/.test(src[i + 1] || '')) { i++; id += '.' + identifier(); }
      if (src[i] === '(') return pythonCall(id, start);
      switch (id) {
        case 'true': case 'True': return true;
        case 'false': case 'False': return false;
        case 'null': case 'None': case 'nil': case 'undefined': return null;
        case 'NaN': return NaN;
        case 'Infinity': return Infinity;
      }
      i -= id.length;
      return fail(`Unexpected token '${id}'`);
    }
    /* ----- Python repr values ----- */
    // <django.db.models.base.ModelState at 0x27b311bcc80>  ->  the text itself
    function angleObject() {
      const start = i;
      let depth = 0;
      for (; i < len; i++) {
        const c = src[i];
        if (c === '<') depth++;
        else if (c === '>' && --depth === 0) { i++; relaxedParse.converted++; return src.slice(start, i); }
        else if (c === '\n') break;
      }
      i = start;
      return fail("Unclosed '<'");
    }
    function splitArgs(a) {
      const out = [];
      let depth = 0, q = null, cur = '';
      for (let k = 0; k < a.length; k++) {
        const c = a[k];
        if (q) { cur += c; if (c === '\\') { cur += a[++k] || ''; continue; } if (c === q) q = null; continue; }
        if (c === "'" || c === '"') { q = c; cur += c; continue; }
        if (c === '(' || c === '[' || c === '{') depth++;
        else if (c === ')' || c === ']' || c === '}') depth--;
        if (c === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
        cur += c;
      }
      if (cur.trim()) out.push(cur.trim());
      return out;
    }
    const unq = (v) => (/^[bur]*(['"])[\s\S]*\1$/i.test(v) ? v.replace(/^[bur]*(['"])([\s\S]*)\1$/i, '$2') : v);
    // datetime.datetime(2023, 5, 4, 11, 54, 14, 378864, tzinfo=datetime.timezone.utc)  ->  "2023-05-04T11:54:14.378864+00:00"
    function interpretCall(name, args, raw) {
      const parts = splitArgs(args);
      const pos = parts.filter((p) => !/^[A-Za-z_]\w*\s*=/.test(p));
      const kw = {};
      parts.filter((p) => /^[A-Za-z_]\w*\s*=/.test(p)).forEach((p) => { const k = p.indexOf('='); kw[p.slice(0, k).trim()] = p.slice(k + 1).trim(); });
      const ints = pos.map((p) => (/^-?\d+$/.test(p) ? +p : NaN));
      const p2 = (n) => String(n).padStart(2, '0');
      const last = name.split('.').pop();
      if (last === 'datetime' && ints.length >= 3 && ints.every((n) => !isNaN(n))) {
        const [y, mo, d, h = 0, mi = 0, se = 0, us = 0] = ints;
        let out = `${String(y).padStart(4, '0')}-${p2(mo)}-${p2(d)}T${p2(h)}:${p2(mi)}:${p2(se)}` + (us ? '.' + String(us).padStart(6, '0') : '');
        const tz = kw.tzinfo || pos[7] || '';
        if (/utc/i.test(tz)) out += '+00:00';
        else {
          const m = /timedelta\(\s*(?:seconds\s*=\s*)?(-?\d+)/.exec(tz);
          if (m) { const sec = +m[1]; const sg = sec < 0 ? '-' : '+'; const a = Math.abs(sec); out += `${sg}${p2(Math.floor(a / 3600))}:${p2(Math.floor((a % 3600) / 60))}`; }
        }
        return out;
      }
      if (last === 'date' && ints.length === 3 && ints.every((n) => !isNaN(n))) return `${String(ints[0]).padStart(4, '0')}-${p2(ints[1])}-${p2(ints[2])}`;
      if (last === 'time' && ints.length >= 2 && ints.every((n) => !isNaN(n))) {
        const [h, mi, se = 0, us = 0] = ints;
        return `${p2(h)}:${p2(mi)}:${p2(se)}` + (us ? '.' + String(us).padStart(6, '0') : '');
      }
      if ((last === 'Decimal' || last === 'UUID' || last === 'ObjectId') && pos.length === 1) return unq(pos[0]);
      return raw;
    }
    function pythonCall(name, start) {
      let depth = 0, q = null, j = i;
      for (; j < len; j++) {
        const c = src[j];
        if (q) { if (c === '\\') { j++; continue; } if (c === q) q = null; continue; }
        if (c === '"' || c === "'") q = c;
        else if (c === '(') depth++;
        else if (c === ')' && --depth === 0) break;
      }
      if (j >= len) { i = start; fail(`Unclosed '(' after ${name}`); }
      const args = src.slice(i + 1, j);
      const raw = src.slice(start, j + 1);
      i = j + 1;
      relaxedParse.converted++;
      return interpretCall(name, args, raw);
    }

    function object() {
      i++;
      const obj = {};
      while (true) {
        ws();
        if (src[i] === '}') { i++; return obj; }
        let key;
        const c = src[i];
        if (c === '"' || c === "'") key = string();
        else {
          const re = /[^\s:,{}\[\]"'\\]+/y;
          re.lastIndex = i;
          const r = re.exec(src);
          if (!r) fail('Expected property name');
          key = r[0];
          i += key.length;
        }
        ws();
        if (src[i] !== ':') fail("Expected ':' after property name");
        i++;
        setProp(obj, key, value());
        ws();
        if (src[i] === ',') { i++; continue; }
        if (src[i] === '}') { i++; return obj; }
        fail("Expected ',' or '}'");
      }
    }
    function array(close) {
      i++;
      const arr = [];
      while (true) {
        ws();
        if (src[i] === close) { i++; return arr; }
        arr.push(value());
        ws();
        if (src[i] === ',') { i++; continue; }
        if (src[i] === close) { i++; return arr; }
        fail(`Expected ',' or '${close}'`);
      }
    }
    function string() {
      const q = src[i++];
      let out = '';
      while (i < len) {
        const c = src[i++];
        if (c === q) return out;
        if (c !== '\\') { out += c; continue; }
        const n = src[i++];
        switch (n) {
          case 'n': out += '\n'; break;
          case 't': out += '\t'; break;
          case 'r': out += '\r'; break;
          case 'b': out += '\b'; break;
          case 'f': out += '\f'; break;
          case 'v': out += '\v'; break;
          case '0': out += '\0'; break;
          case 'u': {
            const hex = src.substr(i, 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('Invalid \\u escape');
            out += String.fromCharCode(parseInt(hex, 16)); i += 4; break;
          }
          case 'x': {
            const hex = src.substr(i, 2);
            if (!/^[0-9a-fA-F]{2}$/.test(hex)) fail('Invalid \\x escape');
            out += String.fromCharCode(parseInt(hex, 16)); i += 2; break;
          }
          case '\r': if (src[i] === '\n') i++; break;
          case '\n': break;
          default: out += n === undefined ? '' : n;
        }
      }
      return fail('Unterminated string');
    }
    function number() {
      const re = /[+-]?(?:0[xX][0-9a-fA-F]+|Infinity|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/y;
      re.lastIndex = i;
      const r = re.exec(src);
      if (!r) fail('Invalid number');
      i += r[0].length;
      if (src[i] === 'L' || src[i] === 'l') i++; // Python 2 long
      const t = r[0];
      const neg = t[0] === '-';
      const body = t.replace(/^[+-]/, '');
      const v = /^0x/i.test(body) ? parseInt(body, 16) : Number(body);
      return neg ? -v : v;
    }

    const v = value();
    ws();
    if (i < len) fail('Unexpected content after the end of the JSON');
    return v;
  }

  /* ---------- marks: where the parser added something ---------- */
  function newMarks() { return { open: new Set(), close: new Set(), keys: new Set(), str: new Set() }; }
  const pk = (p) => JSON.stringify(p);
  /** containers along the "last child" chain (where a cut-off end is), plus the final leaf */
  function lastChain(v) {
    const containers = [];
    let p = [];
    let cur = v;
    while (cur !== null && typeof cur === 'object') {
      containers.push(p);
      const keys = Array.isArray(cur) ? null : Object.keys(cur);
      const n = keys ? keys.length : cur.length;
      if (!n) return { containers, leafPath: null, leaf: undefined };
      const k = keys ? keys[n - 1] : n - 1;
      p = p.concat([k]);
      cur = cur[k];
    }
    return { containers, leafPath: p, leaf: cur };
  }
  function addRepairMarks(marks, value, base, repair) {
    if (!repair) return;
    for (const p of repair.openPaths || []) marks.open.add(pk(base.concat(p)));
    for (const p of repair.keyPaths || []) marks.keys.add(pk(base.concat(p)));
    const chain = lastChain(value);
    const n = Math.min(repair.closed || 0, chain.containers.length);
    for (let i = chain.containers.length - n; i < chain.containers.length; i++) marks.close.add(pk(base.concat(chain.containers[i])));
    if (repair.strClosed && typeof chain.leaf === 'string') marks.str.add(pk(base.concat(chain.leafPath)));
  }

  /* ---------- nested JSON strings ---------- */
  function deepParse(v, ctr, depth, path) {
    if (depth > 64) return v;
    if (typeof v === 'string') {
      const t = v.trim();
      if (t.length > 1 && (t[0] === '{' || t[0] === '[')) {
        let p;
        if (looksLikeJson(t)) {
          try { p = JSON.parse(t); } catch (e) {
            try { p = JSON.parse(unescapeOnce(t)); } catch (e2) { /* maybe truncated */ }
          }
        }
        if (p === undefined && t.length > 20) {
          const r = repairTruncated(t);
          if (r) {
            p = r.value;
            if (p && typeof p === 'object') { ctr.repaired++; addRepairMarks(ctr.marks, p, path.slice(), { closed: r.closed, strClosed: r.strClosed }); }
          }
        }
        if (p && typeof p === 'object') { ctr.n++; return deepParse(p, ctr, depth + 1, path); }
      }
      return v;
    }
    if (Array.isArray(v)) {
      const out = new Array(v.length);
      for (let i = 0; i < v.length; i++) { path.push(i); out[i] = deepParse(v[i], ctr, depth + 1, path); path.pop(); }
      return out;
    }
    if (v && typeof v === 'object') {
      const o = {};
      for (const k of Object.keys(v)) { path.push(k); setProp(o, k, deepParse(v[k], ctr, depth + 1, path)); path.pop(); }
      return o;
    }
    return v;
  }

  function finish(value, fixes, opts, removed, repair) {
    const marks = newMarks();
    addRepairMarks(marks, value, [], repair); // before nested expansion changes the leaves
    if (opts.nested && value && typeof value === 'object') {
      const ctr = { n: 0, repaired: 0, marks };
      value = deepParse(value, ctr, 0, []);
      if (ctr.n) fixes.push(`Expanded ${ctr.n} nested JSON string${ctr.n === 1 ? '' : 's'}`);
      if (ctr.repaired) fixes.push(`⚠ ${ctr.repaired} nested JSON string${ctr.repaired === 1 ? ' was' : 's were'} truncated — closed the open brackets`);
    }
    const out = { ok: true, value, fixes };
    if (removed && (removed.before || removed.after)) out.removed = removed;
    if (marks.open.size || marks.close.size || marks.keys.size || marks.str.size) {
      out.marks = { open: [...marks.open], close: [...marks.close], keys: [...marks.keys], str: [...marks.str] };
    }
    return out;
  }

  /**
   * parse(text, { nested }) -> { ok: true, value, fixes[] } | { ok: false, error: { message, pos, line, col }, fixes[] }
   */
  function parse(text, opts) {
    opts = opts || {};
    const original = String(text == null ? '' : text);
    const fixes = [];
    let s = original.replace(/^\uFEFF/, '').trim();
    if (!s) return { ok: false, empty: true, error: { message: 'Nothing to parse' }, fixes };

    let firstError = null;
    let s0 = null, fixes0 = null;
    for (let round = 0; round < 6; round++) {
      const wasSingle = s[0] === "'";
      const w = stripWrapper(s, false);
      if (w !== s) {
        fixes.push('Removed surrounding quotes');
        s = w;
        // SQL / shell style: inside '...' an apostrophe is written as ''
        if (wasSingle && s.indexOf("''") !== -1) {
          const sq = s.replace(/''/g, "'");
          if (tryStrict(sq).ok || !tryStrict(s).ok) { s = sq; fixes.push("Converted '' to '"); }
        }
      }

      if (round === 0) { s0 = s; fixes0 = fixes.slice(); }

      const strict = tryStrict(s);
      if (strict.ok) {
        if (typeof strict.value === 'string' && looksLikeJson(strict.value)) {
          fixes.push('Decoded JSON-encoded string');
          s = strict.value.trim();
          continue;
        }
        return finish(strict.value, fixes, opts);
      }
      if (!firstError) {
        firstError = strict.error;
        if (firstError.pos != null && round === 0) {
          const base = original.indexOf(s);
          if (base >= 0) {
            firstError.pos += base;
            Object.assign(firstError, lineCol(original, firstError.pos));
          }
        }
      }

      try {
        const v = relaxedParse(s);
        fixes.push('Accepted relaxed syntax (single quotes / Python literals / comments / trailing commas)');
        if (relaxedParse.converted) fixes.push(`⚠ Converted ${relaxedParse.converted} Python value${relaxedParse.converted === 1 ? '' : 's'} (objects like <…>, datetime(…), Decimal(…)) to text`);
        return finish(v, fixes, opts);
      } catch (e) {
        // Some engines give no position (or echo the whole input); use the relaxed parser's location instead.
        if (round === 0 && firstError && (firstError.pos == null || /is not valid JSON/.test(firstError.message)) && e.pos != null) {
          const base = Math.max(0, original.indexOf(s));
          firstError = { message: String(e.message).replace(/ at line \d+, column \d+$/, ''), pos: e.pos + base };
          Object.assign(firstError, lineCol(original, firstError.pos));
        }
      }

      const frag = fixFragment(s);
      if (frag) {
        fixes.push(...frag.fixes);
        return finish(frag.value, fixes, opts, frag.removed, frag.repair);
      }

      if (s.indexOf('\\') !== -1) {
        const u = unescapeOnce(s).trim();
        if (u !== s) { fixes.push('Removed escape backslashes'); s = u; continue; }
      }

      const d = stripWrapper(s, true);
      if (d !== s) { fixes.push('Removed surrounding quotes'); s = d; continue; }

      const rep = repairTruncated(s);
      if (rep) {
        fixes.push(`⚠ Input looks truncated — closed ${rep.closed} open bracket${rep.closed === 1 ? '' : 's'}`);
        return finish(rep.value, fixes, opts, null, { openPaths: [], keyPaths: [], closed: rep.closed, strClosed: rep.strClosed });
      }
      break;
    }
    // last resort: keep the biggest part that is JSON and report the rest as removed
    const ex = s0 && extractLargest(s0);
    if (ex) {
      const n = ex.removed.before.length + ex.removed.after.length;
      const f = fixes0.concat([`⚠ Only part of the input is JSON — ${n} character${n === 1 ? '' : 's'} of other text removed`]);
      return finish(ex.value, f, opts, ex.removed, ex.repair);
    }
    if (firstError && firstError.line) {
      firstError.message += ` (line ${firstError.line}, column ${firstError.col})`;
    }
    return { ok: false, error: firstError || { message: 'Invalid JSON' }, fixes };
  }

  global.SmartJSON = { parse, unescapeOnce, relaxedParse, looksLikeJson, repairTruncated };
})(window);
