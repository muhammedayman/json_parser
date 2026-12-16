/*
 * JSONDiff — structural JSON diff engine.
 * Compares two parsed JS values (objects, arrays, primitives) and produces
 * a hierarchical diff tree with per-node statistics plus a flat list of changes.
 */
(function (global) {
  'use strict';

  const hasOwn = Object.prototype.hasOwnProperty;
  const MAX_DEPTH = 128;

  function typeOf(v) {
    if (v === undefined) return 'undefined';
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'array';
    return typeof v;
  }

  function sameScalar(a, b) {
    return a === b || (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b));
  }

  function addStats(target, src) {
    target.same += src.same;
    target.changed += src.changed;
    target.added += src.added;
    target.removed += src.removed;
  }

  /** Build a diff subtree where only one side exists ('added' or 'removed'). */
  function buildSingle(key, value, path, status, depth) {
    const t = typeOf(value);
    const isAdded = status === 'added';
    const node = {
      key,
      path,
      status,
      typeA: isAdded ? undefined : t,
      typeB: isAdded ? t : undefined,
      valA: isAdded ? undefined : value,
      valB: isAdded ? value : undefined,
      children: null,
      stats: { same: 0, changed: 0, added: 0, removed: 0 },
    };

    if ((t === 'object' || t === 'array') && depth < MAX_DEPTH) {
      const isArr = t === 'array';
      const keys = isArr ? null : Object.keys(value);
      const len = isArr ? value.length : keys.length;
      if (len > 0) {
        node.children = new Array(len);
        for (let i = 0; i < len; i++) {
          const k = isArr ? i : keys[i];
          const child = buildSingle(k, value[k], path.concat([k]), status, depth + 1);
          node.children[i] = child;
          addStats(node.stats, child.stats);
        }
        return node;
      }
      // empty added/removed container counts as 1 change
      node.children = [];
    }

    if (isAdded) node.stats.added = 1;
    else node.stats.removed = 1;
    return node;
  }

  function mergeObjectKeys(a, b, sortKeys) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    let keys;
    if (sortKeys) {
      const set = new Set(keysA);
      for (let i = 0; i < keysB.length; i++) set.add(keysB[i]);
      keys = Array.from(set).sort();
    } else {
      keys = keysA.slice();
      for (let i = 0; i < keysB.length; i++) {
        if (!hasOwn.call(a, keysB[i])) keys.push(keysB[i]);
      }
    }
    return keys;
  }

  function diffNode(key, a, b, path, opts, depth) {
    const typeA = typeOf(a);
    const typeB = typeOf(b);

    if (typeA === typeB && (typeA === 'object' || typeA === 'array') && depth < MAX_DEPTH) {
      const stats = { same: 0, changed: 0, added: 0, removed: 0 };
      let children;
      if (typeA === 'object') {
        const keys = mergeObjectKeys(a, b, opts.sortKeys);
        children = new Array(keys.length);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          const inA = hasOwn.call(a, k);
          const inB = hasOwn.call(b, k);
          const cp = path.concat([k]);
          let child;
          if (inA && inB) child = diffNode(k, a[k], b[k], cp, opts, depth + 1);
          else if (inA) child = buildSingle(k, a[k], cp, 'removed', depth + 1);
          else child = buildSingle(k, b[k], cp, 'added', depth + 1);
          children[i] = child;
          addStats(stats, child.stats);
        }
      } else {
        const len = Math.max(a.length, b.length);
        children = new Array(len);
        for (let i = 0; i < len; i++) {
          const cp = path.concat([i]);
          let child;
          if (i < a.length && i < b.length) child = diffNode(i, a[i], b[i], cp, opts, depth + 1);
          else if (i < a.length) child = buildSingle(i, a[i], cp, 'removed', depth + 1);
          else child = buildSingle(i, b[i], cp, 'added', depth + 1);
          children[i] = child;
          addStats(stats, child.stats);
        }
      }

      if (children.length === 0) stats.same = 1;
      const hasDiff = stats.changed + stats.added + stats.removed > 0;
      return {
        key,
        path,
        status: hasDiff ? 'changed' : 'same',
        typeA,
        typeB,
        valA: a,
        valB: b,
        children,
        stats,
      };
    }

    const isSame = typeA === typeB && sameScalar(a, b);
    return {
      key,
      path,
      status: isSame ? 'same' : 'changed',
      typeA,
      typeB,
      valA: a,
      valB: b,
      children: null,
      stats: {
        same: isSame ? 1 : 0,
        changed: isSame ? 0 : 1,
        added: 0,
        removed: 0,
      },
    };
  }

  /** Flatten leaf / mismatched-type differences into an ordered array. */
  function collectChanges(root, limit) {
    const out = [];
    const max = limit || 50000;
    const fmt = global.JSONPath ? global.JSONPath.formatPath : (p) => '$' + p.map((k) => (typeof k === 'number' ? `[${k}]` : `.${k}`)).join('');

    (function walk(node) {
      if (out.length >= max) return;
      if (node.status === 'same') return;
      if (node.children && node.children.length > 0) {
        for (let i = 0; i < node.children.length && out.length < max; i++) {
          walk(node.children[i]);
        }
        return;
      }
      out.push({
        path: node.path,
        pathStr: fmt(node.path),
        status: node.status,
        typeA: node.typeA,
        typeB: node.typeB,
        valA: node.valA,
        valB: node.valB,
      });
    })(root);

    return out;
  }

  function diff(a, b, opts) {
    const o = Object.assign({ sortKeys: false }, opts);
    const tree = diffNode(null, a, b, [], o, 0);
    const changes = collectChanges(tree, o.maxChanges);
    return { tree, stats: tree.stats, changes };
  }

  global.JSONDiff = { diff, collectChanges, typeOf };
})(window);
