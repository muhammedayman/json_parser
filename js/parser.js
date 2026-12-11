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
    ];
    if (lastComma >= 0) tries.push(s.slice(0, lastComma) + close(stackAtComma));
    for (const t of tries) {
      try { return { value: JSON.parse(t), closed: stack.length }; } catch (e) { /* next */ }
    }
    return null;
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
      const id = identifier();
      if (!id) fail(`Unexpected character '${c}'`);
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

  /* ---------- nested JSON strings ---------- */
  function deepParse(v, ctr, depth) {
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
          if (r) { p = r.value; if (p && typeof p === 'object') ctr.repaired++; }
        }
        if (p && typeof p === 'object') { ctr.n++; return deepParse(p, ctr, depth + 1); }
      }
      return v;
    }
    if (Array.isArray(v)) {
      const out = new Array(v.length);
      for (let i = 0; i < v.length; i++) out[i] = deepParse(v[i], ctr, depth + 1);
      return out;
    }
    if (v && typeof v === 'object') {
      const o = {};
      for (const k of Object.keys(v)) setProp(o, k, deepParse(v[k], ctr, depth + 1));
      return o;
    }
    return v;
  }

  function finish(value, fixes, opts) {
    if (opts.nested && value && typeof value === 'object') {
      const ctr = { n: 0, repaired: 0 };
      value = deepParse(value, ctr, 0);
      if (ctr.n) fixes.push(`Expanded ${ctr.n} nested JSON string${ctr.n === 1 ? '' : 's'}`);
      if (ctr.repaired) fixes.push(`⚠ ${ctr.repaired} nested JSON string${ctr.repaired === 1 ? ' was' : 's were'} truncated — closed the open brackets`);
    }
    return { ok: true, value, fixes };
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
        return finish(v, fixes, opts);
      } catch (e) {
        // Some engines give no position (or echo the whole input); use the relaxed parser's location instead.
        if (round === 0 && firstError && (firstError.pos == null || /is not valid JSON/.test(firstError.message)) && e.pos != null) {
          const base = Math.max(0, original.indexOf(s));
          firstError = { message: String(e.message).replace(/ at line \d+, column \d+$/, ''), pos: e.pos + base };
          Object.assign(firstError, lineCol(original, firstError.pos));
        }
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
        return finish(rep.value, fixes, opts);
      }
      break;
    }
    if (firstError && firstError.line) {
      firstError.message += ` (line ${firstError.line}, column ${firstError.col})`;
    }
    return { ok: false, error: firstError || { message: 'Invalid JSON' }, fixes };
  }

  global.SmartJSON = { parse, unescapeOnce, relaxedParse, looksLikeJson, repairTruncated };
})(window);
