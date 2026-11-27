// Fast drop-in for makefun-diff 1.0.0 (MIT, see LICENSE).
//
// run(input) returns exactly what makefun-diff 1.0.0's diffPatch returns for
// { old, new }: the same patch string, byte for byte. The rule, as the
// reference's header states it: split each text into lines after every "\n"
// (a last line with no "\n" is a line too; two lines are equal only when the
// same code units, newline or its absence included); keep the common prefix,
// then the common suffix of what is left; between them Myers's greedy search
// from the first lines, keeping on each diagonal the path reaching furthest
// into the old text and, when a deletion and an insertion reach the same
// point, the deletion's, never moving past either text's end, pruning no edge
// diagonal, and following every run of equal lines as far as it goes; the
// first path to reach both ends is the script. Then the patch: one header
// line, hunks with 3 kept lines of context, change runs at most 6 kept lines
// apart sharing a hunk, deletions before insertions in each run, and "%" after
// a line that ends its text with no newline.
//
// How it is faster than the reference (which walks the same search with one
// heap object per path step and compares line strings in every snake step):
//  - every distinct line is interned once to a small integer, so all
//    comparisons in the search and the trims are integer compares on typed
//    arrays, and no line string is ever built twice;
//  - the search keeps its furthest-reach vector in one flat Int32Array,
//    updated in place, and records one snapshot per level in a single flat
//    trace array (base d*d, the sum of the 2i+1 entries of the levels below),
//    so backtracking reproduces the greedy path exactly with no allocation
//    in the hot loop;
//  - the patch is assembled from the same run list the reference builds,
//    with the same hunk rule, from the tokenized line strings.
//
// Nothing is cached between cases: each run() interns and searches its own
// two texts alone.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function linesOf(text) {
  const out = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) {
      if (start < text.length) out.push(text.slice(start));
      return out;
    }
    out.push(text.slice(start, nl + 1));
    start = nl + 1;
  }
}

/**
 * The runs of the edit script of a into b, [{ kind, count }] in order, by the
 * header's rule. a and b hold interned line ids; n and m are their lengths.
 * Positions are consumed counts: V[k] is the old lines consumed on diagonal
 * k (x - y = k) after the snake. The trace stores one V snapshot per level d
 * at base d*d, entry k at base + (k + d); -1 marks an unreachable diagonal.
 */
function editRuns(a, b, n, m) {
  if (n === 0 && m === 0) return [];
  const maxD = n + m;
  const off = maxD + 1;
  // One flat vector, diagonals -maxD..maxD, -1 for unreachable.
  const V = new Int32Array(2 * maxD + 3).fill(-1);
  // Trace snapshots, grown by doubling; base d*d holds level d.
  let capD = 1024;
  let trace = new Int32Array((capD + 1) * (capD + 1));
  // Level 0: the snake from the first lines.
  let x = 0;
  while (x < n && x < m && a[x] === b[x]) x++;
  V[off] = x;
  trace[0] = x;
  if (x >= n && x >= m) return [];
  let D = -1;
  let kEnd = 0;
  outer: for (let d = 1; d <= maxD; d++) {
    if (d > capD) {
      const ncap = capD * 2;
      const nt = new Int32Array((ncap + 1) * (ncap + 1));
      nt.set(trace);
      trace = nt;
      capD = ncap;
    }
    // Running pointers into V: the deletion source, the insertion source and
    // this level's slot all step by two as k does, so the hot loop does no
    // index arithmetic. The snapshot entry for (d, k) sits at d*d + k + d.
    let pDown = off - d - 1;
    let pUp = off - d + 1;
    let pCur = off - d;
    const base = d * d;
    for (let k = -d; k <= d; k += 2, pDown += 2, pUp += 2, pCur += 2) {
      const vDown = V[pDown];
      const vUp = V[pUp];
      // A deletion consumes one more old line; an insertion one more new line.
      // Each is a candidate only while the line it consumes exists.
      const canDel = vDown >= 0 && vDown < n;
      const canIns = vUp >= 0 && vUp - (k + 1) < m;
      if (!canDel && !canIns) {
        V[pCur] = -1;
        trace[base + k + d] = -1;
        continue;
      }
      // Furthest into the old text wins; the deletion wins a tie.
      let xc;
      if (canDel && (!canIns || vDown + 1 >= vUp)) xc = vDown + 1;
      else xc = vUp;
      let yc = xc - k;
      while (xc < n && yc < m && a[xc] === b[yc]) {
        xc++;
        yc++;
      }
      V[pCur] = xc;
      trace[base + k + d] = xc;
      if (xc >= n && yc >= m) {
        D = d;
        kEnd = k;
        break outer;
      }
    }
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');
  // Backtrack the greedy path from its end, collecting one edit per level
  // and the snake of keeps before it, in reverse. A predecessor diagonal
  // outside level d - 1's range was never written there, so it reads as
  // unreachable (-1) rather than as the level its flat index aliases to.
  const rev = [];
  let k = kEnd;
  x = trace[D * D + kEnd + D];
  for (let d = D; d >= 1; d--) {
    const basePrev = (d - 1) * (d - 1);
    const vDown = k - 1 >= -(d - 1) ? trace[basePrev + (k - 1) + (d - 1)] : -1;
    const vUp = k + 1 <= d - 1 ? trace[basePrev + (k + 1) + (d - 1)] : -1;
    const canDel = vDown >= 0 && vDown < n;
    const canIns = vUp >= 0 && vUp - (k + 1) < m;
    let xc;
    let del;
    if (canDel && (!canIns || vDown + 1 >= vUp)) {
      xc = vDown + 1;
      del = true;
    } else {
      xc = vUp;
      del = false;
    }
    const keep = x - xc;
    if (keep > 0) rev.push([KEEP, keep]);
    rev.push([del ? DELETE : INSERT, 1]);
    k = del ? k - 1 : k + 1;
    x = del ? vDown : vUp;
  }
  if (x > 0) rev.push([KEEP, x]);
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const seg = rev[i];
    const last = runs.length > 0 ? runs[runs.length - 1] : undefined;
    if (last !== undefined && last.kind === seg[0]) last.count += seg[1];
    else runs.push({ kind: seg[0], count: seg[1] });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aStr = linesOf(input.old);
  const bStr = linesOf(input.new);
  const n = aStr.length;
  const m = bStr.length;
  // Intern both texts' lines to integer ids in one map, so equal lines share
  // an id and every comparison in the search is an integer compare.
  const ids = new Map();
  const a = new Int32Array(n);
  const b = new Int32Array(m);
  let next = 0;
  for (let i = 0; i < n; i++) {
    let id = ids.get(aStr[i]);
    if (id === undefined) {
      id = next++;
      ids.set(aStr[i], id);
    }
    a[i] = id;
  }
  for (let j = 0; j < m; j++) {
    let id = ids.get(bStr[j]);
    if (id === undefined) {
      id = next++;
      ids.set(bStr[j], id);
    }
    b[j] = id;
  }
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix), n - prefix - suffix, m - prefix - suffix));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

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
    let c = changes.length > 0 ? changes[changes.length - 1] : undefined;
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
    const h = hunks.length > 0 ? hunks[hunks.length - 1] : undefined;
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
      for (; at < c.o; at++) out.push(written('=', aStr[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aStr[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bStr[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aStr[at]));
  }
  return out.join('');
}
