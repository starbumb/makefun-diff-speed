// A faster drop-in for makefun-diff 1.0.0 (MIT, make.fun's own line diff, derived from jsdiff 9.0.0).
//
// run(input) returns exactly makefun-diff 1.0.0's diffPatch({ old, new }) for every input: the same
// patch string, byte for byte. The rule it reproduces, from the house baseline's index.js header:
//
//   Lines: a text is cut after every "\n" (the only separator; "\r" is part of its line); a last
//   line with no "\n" is a line too. Two lines are equal only when they are the same code units,
//   newline or its absence included.
//
//   The edit script: the common prefix of lines is kept, then the common suffix of the lines left;
//   between them, Myers's greedy search from the first lines, which keeps on each diagonal the path
//   reaching furthest into the old text and, when a deletion and an insertion reach the same point,
//   the deletion's, never moves past either text's end, prunes no edge diagonal, and follows every
//   run of lines equal in both as far as it goes; the first path to reach both ends is the script.
//
//   The patch: "makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I", then each hunk
//   "@ os ol ns nl" and one line per line it covers ("=" kept, "-" deleted, "+" inserted); each run
//   of changes lists its deletions before its insertions and shows up to 3 kept lines before and
//   after it, and two runs at most 6 kept lines apart share a hunk. A line that ends its text with
//   no newline is written with one and followed by a line "%". Identical texts are the first line
//   alone.
//
// How it is faster than the house baseline (which builds one path object per diagonal per edit
// distance, with a linked list of components as its history, and compares line strings in its
// snakes): lines are interned once to small integer ids, so every comparison in the search is an
// integer comparison; the search keeps only the furthest-reaching x per diagonal in one flat typed
// array trace (row d holds d+1 entries, indexed by (k+d)/2), and the edit script is rebuilt
// afterwards by walking that trace back down, re-applying the same tie-break at each step. No
// object is allocated inside the search. run() is deterministic and side-effect free.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;
const OPS = ['=', '-', '+'];

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const lines = new Array(parts.length);
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines[i] = parts[i] + '\n';
  if (parts[last] !== '') lines[last] = parts[last];
  else lines.length = last;
  return lines;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? OPS[op] + line : OPS[op] + line + '\n%\n';
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;

  // Intern every distinct line to a small integer id, one map shared by both texts, so the
  // search below compares integers instead of strings. Two lines share an id exactly when they
  // are the same code units, newline or its absence included.
  const ids = new Map();
  const A = new Int32Array(n);
  const B = new Int32Array(m);
  for (let i = 0; i < n; i++) {
    const line = a[i];
    let id = ids.get(line);
    if (id === undefined) { id = ids.size; ids.set(line, id); }
    A[i] = id;
  }
  for (let i = 0; i < m; i++) {
    const line = b[i];
    let id = ids.get(line);
    if (id === undefined) { id = ids.size; ids.set(line, id); }
    B[i] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;
  const n2 = n - prefix - suffix;
  const m2 = m - prefix - suffix;
  const a2 = A.subarray(prefix, prefix + n2);
  const b2 = B.subarray(prefix, prefix + m2);

  // ------------------------------------------------------------ Myers's search
  // trace: one flat typed array. Row d starts at d*(d+1)/2 and holds d+1 entries, entry j
  // (0..d) the furthest-reaching x (old lines consumed) on diagonal k = 2j-d, or DEAD when that
  // diagonal holds no path at d. The trace is Uint16Array while every x fits in it (the search
  // only ever stores x <= n2, so that holds while n2 <= 65534, DEAD 65535 then being no valid x);
  // wider texts fall back to Int32Array with DEAD -1. Rows grow geometrically as d grows. A
  // candidate read as -1 is a row edge with no such predecessor; it fails the same checks as DEAD.
  const use16 = n2 <= 65534;
  const DEAD = use16 ? 65535 : -1;
  const allocTrace = (cap) => (use16 ? new Uint16Array(((cap + 1) * (cap + 2)) >> 1) : new Int32Array(((cap + 1) * (cap + 2)) >> 1));
  let cap = 4096;
  let trace = allocTrace(cap);
  const rowBase = (d) => (d * (d + 1)) >> 1;

  // d = 0: the snake from the start.
  let x = 0;
  let y = 0;
  while (x < n2 && y < m2 && a2[x] === b2[y]) { x++; y++; }
  trace[0] = x;
  let D = 0;
  let kF = 0;
  let prevBase = 0;
  let base = 1;
  let prevMax = x;
  let prevDead = 0;
  if (x < n2 || y < m2) {
    outer: for (let d = 1; ; d++) {
      if (d > cap) {
        let nc = cap;
        while (d > nc) nc *= 2;
        const nt = allocTrace(nc);
        nt.set(trace);
        trace = nt;
        cap = nc;
      }
      let mx = 0;
      if (prevDead === 0 && prevMax < n2 && prevMax + d <= m2) {
        // Fast row: every (d-1) entry is a live path short of either text's end, so both the
        // deletion from k-1 and the insertion from k+1 are always candidates, and the choice is
        // just the candidate further into the old text, the deletion on a tie. (At the row's
        // edges one candidate is the synthetic -1, and the formula still yields the real one:
        // at k=-d the insertion's x is >= 0, at k=d the deletion's is.)
        for (let j = 0, k = -d; j <= d; j++, k += 2) {
          const down = j > 0 ? trace[prevBase + j - 1] : -1;
          const right = j < d ? trace[prevBase + j] : -1;
          let xx = down + 1 >= right ? down + 1 : right;
          let yy = xx - k;
          // Follow every run of lines equal in both as far as it goes.
          while (xx < n2 && yy < m2 && a2[xx] === b2[yy]) { xx++; yy++; }
          trace[base + j] = xx;
          if (xx > mx) mx = xx;
          if (xx >= n2 && yy >= m2) { D = d; kF = k; break outer; }
        }
      } else {
        let dead = 0;
        for (let j = 0, k = -d; j <= d; j++, k += 2) {
          const down = j > 0 ? trace[prevBase + j - 1] : -1;
          const right = j < d ? trace[prevBase + j] : -1;
          // A move past the end of either text is no candidate; a dead diagonal is none either.
          const canRemove = down >= 0 && down !== DEAD && down < n2;
          const canAdd = right >= 0 && right !== DEAD && right - k <= m2;
          if (!canRemove && !canAdd) { trace[base + j] = DEAD; dead++; continue; }
          // The candidate further into the old text, and the deletion when both reach one point.
          let xx;
          if (canRemove && (!canAdd || down + 1 >= right)) xx = down + 1;
          else xx = right;
          let yy = xx - k;
          // Follow every run of lines equal in both as far as it goes.
          while (xx < n2 && yy < m2 && a2[xx] === b2[yy]) { xx++; yy++; }
          trace[base + j] = xx;
          if (xx > mx) mx = xx;
          if (xx >= n2 && yy >= m2) { D = d; kF = k; break outer; }
        }
        prevDead = dead;
      }
      prevMax = mx;
      prevBase = base;
      base += d + 1;
    }
  }

  // ------------------------------------------------------------ rebuild the script
  // Walk the trace back down from (D, kF), re-applying the same tie-break at each step. The
  // runs come out from the end, so they are collected reversed and flipped at the end.
  const rev = [];
  let xx = trace[rowBase(D) + ((kF + D) >> 1)];
  let yy = xx - kF;
  let k = kF;
  for (let d = D; d >= 1; d--) {
    const prev = rowBase(d - 1);
    const j = (k + d) >> 1;
    const down = j > 0 ? trace[prev + j - 1] : -1;
    const right = j < d ? trace[prev + j] : -1;
    const canRemove = down >= 0 && down !== DEAD && down < n2;
    const canAdd = right >= 0 && right !== DEAD && right - k <= m2;
    let x0;
    let isDelete;
    if (canRemove && (!canAdd || down + 1 >= right)) { x0 = down + 1; isDelete = true; }
    else { x0 = right; isDelete = false; }
    const keep = xx - x0;
    if (keep > 0) rev.push([KEEP, keep]);
    rev.push([isDelete ? DELETE : INSERT, 1]);
    if (isDelete) { xx = down; yy = down - (k - 1); k = k - 1; }
    else { xx = right; yy = right - (k + 1); k = k + 1; }
  }
  if (xx > 0) rev.push([KEEP, xx]);

  // The runs, in order, merging runs of one kind: the common prefix, the script, the suffix.
  const runs = [];
  const pushRun = (kind, count) => {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  };
  if (prefix > 0) pushRun(KEEP, prefix);
  for (let i = rev.length - 1; i >= 0; i--) pushRun(rev[i][0], rev[i][1]);
  if (suffix > 0) pushRun(KEEP, suffix);

  // ------------------------------------------------------------ the patch
  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, a[at]));
  }
  return out.join('');
}
