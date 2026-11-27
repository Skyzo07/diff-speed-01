// Fast drop-in for makefun-diff 1.0.0.
//
// The rule, followed literally (see the reference header): lines are cut
// after every "\n"; the common prefix of lines is kept, then the common
// suffix of what is left; between them Myers's greedy search, keeping on
// each diagonal the path furthest into the old text, the deletion winning
// ties, never moving past either text's end, pruning no edge diagonal, and
// following every run of equal lines as far as it goes; the first path to
// reach both ends is the script. The patch is rendered from that script
// with 3 lines of context and hunks merged across gaps of at most 6 kept
// lines.
//
// How it is faster than the reference:
// - Lines are interned to integer ids (one Map per case, never shared
//   across cases) so every comparison in the search is an integer equality.
//   The bare split parts are interned directly — no line string is ever
//   built by concatenation — and a line that ends its text without "\n"
//   shares the same Map but gets its id offset by 2**30, so it can never
//   collide with a line that has the newline (normal ids stay < 2**30).
// - The search keeps flat V-vectors, one per d, and backtracks once at the
//   end instead of allocating a linked path object per step. V stores x+1
//   (0 means "no path"), so fresh vectors need no fill; the previous
//   diagonal's value rolls into the next k, so each step reads one V cell;
//   the trimmed arrays are padded with sentinel ids (-1, -2) that match
//   nothing, so the snake loop needs no bounds checks.
// - Each step picks its candidate speculatively (the raw post-move x of
//   each diagonal, deletion winning ties) and checks the end-bound of only
//   the chosen candidate, falling back to the other one when the chosen
//   one moved past its text's end; end-bound failures are rare, so the
//   common path pays two zero-checks and one bound check instead of two
//   full validity computations. A dead diagonal leaves its V slot 0
//   (an `xs >= 0` guard, never `continue`, so the k-loop can be unrolled).
// - The k-loop is unrolled x2 (one iteration handles diagonals k and
//   k + 2, the `carried` chain threading dn(k) into up(k+2)), and the
//   termination check runs once per d (only diagonal targetK at x == N can
//   end the search) instead of once per k.
// - Prefix/suffix trimming runs on the ids; the patch is rendered from the
//   recovered runs as an array of pieces joined once.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

// Kinds of a run: kept, deleted, inserted.
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

// Ids of lines without a trailing newline live in this offset range, so a
// last line "foo" (no newline) never equals a line "foo\n".
const TAIL_ID = 1 << 30;

/**
 * Intern one text's split parts into ids. parts is text.split('\n'); the
 * lines are parts[0 .. last-1] (each with a newline) plus parts[last] when
 * it is not empty (a line without one). Returns the ids and the count.
 */
function internParts(parts, map, state) {
  const last = parts.length - 1;
  const count = last + (parts[last] === '' ? 0 : 1);
  const ids = new Int32Array(count);
  for (let i = 0; i < last; i++) {
    const s = parts[i];
    let id = map.get(s);
    if (id === undefined) {
      id = state.next++;
      map.set(s, id);
    }
    ids[i] = id;
  }
  if (parts[last] !== '') {
    // The tail line shares the map: its part string is the same key a
    // newline-terminated line with the same content would use, but the
    // TAIL_ID offset keeps the two ids apart (normal ids stay < 2**30).
    const s = parts[last];
    let id = map.get(s);
    if (id === undefined) {
      id = state.next++;
      map.set(s, id);
    }
    ids[last] = TAIL_ID + id;
  }
  return ids;
}

/**
 * The edit runs of a into b (Int32Array views of interned line ids, lengths
 * N and M), as a flat array [kind, count, kind, count, ...] in order. The
 * reference's greedy rule, exactly: for d = 0, 1, 2, ... and each diagonal
 * k = x - y from -d to d in steps of 2, the furthest point a path of d
 * edits reaches on k comes from diagonal k - 1 (a deletion, one old line
 * further) or k + 1 (an insertion, one new line further), whichever lies
 * further into the old text, the deletion winning ties; a move past either
 * text's end is no candidate; no edge diagonal is pruned; from that point
 * the path follows every run of equal lines as far as it goes. The
 * V-vector of each d is kept so the script is recovered by one backtrack
 * at the end.
 */
function editRuns(a0, b0, N, M) {
  if (N === 0 && M === 0) return [];
  // Padded copies: a[N] = -1 and b[M] = -2 match nothing, so the snake loop
  // stops exactly at either text's end with no bounds checks.
  const a = new Int32Array(N + 1);
  a.set(a0);
  a[N] = -1;
  const b = new Int32Array(M + 1);
  b.set(b0);
  b[M] = -2;
  // V stores x + 1, so 0 means "no path" and a fresh vector needs no fill.
  // x + 1 fits in 16 bits while the texts stay under 65535 lines.
  const VC = N <= 65534 && M <= 65534 ? Uint16Array : Int32Array;
  const trace = [];
  let x = 0;
  while (a[x] === b[x]) x++;
  const v0 = new VC(1);
  v0[0] = x + 1;
  trace.push(v0);
  const targetK = N - M;
  let D = 0;
  if (x < N || x < M) {
    let done = false;
    for (let d = 1; d <= N + M && !done; d++) {
      const v = new VC(2 * d + 1);
      const prev = trace[d - 1];
      // The insertion candidate of k is the deletion candidate of k + 2,
      // so one rolling read serves both: `carried` holds it.
      let carried = 0;
      let k = -d, j = 0;
      // Unrolled x2: one iteration handles diagonals k and k + 2. The
      // carried chain is dn(k) -> up(k+2), carried = dn(k+2); the xs >= 0
      // guard (instead of `continue`) is what makes this safe, since a
      // dead diagonal leaves its v slot 0 without skipping its partner.
      for (; k + 2 <= d; k += 4, j += 4) {
        const dnA = prev[j] | 0; // |0: out-of-bounds read at k=d (no k+1 in prev) -> 0 = no path
        const upA = carried;
        carried = dnA;
        const delRawA = upA === 0 ? -1 : upA;
        const insRawA = dnA === 0 ? -1 : dnA - 1;
        let xsA;
        if (delRawA >= insRawA) {
          xsA = delRawA < 0 || delRawA > N
            ? (insRawA < 0 || insRawA - k - 1 >= M ? -1 : insRawA)
            : delRawA;
        } else {
          xsA = insRawA - k - 1 >= M
            ? (delRawA < 0 || delRawA > N ? -1 : delRawA)
            : insRawA;
        }
        if (xsA >= 0) {
          let y = xsA - k;
          while (a[xsA] === b[y]) {
            xsA++;
            y++;
          }
          v[j] = xsA + 1;
        }
        const dnB = prev[j + 2] | 0; // |0: out-of-bounds read at k=d (no k+1 in prev) -> 0 = no path
        const upB = carried;
        carried = dnB;
        const delRawB = upB === 0 ? -1 : upB;
        const insRawB = dnB === 0 ? -1 : dnB - 1;
        let xsB;
        if (delRawB >= insRawB) {
          xsB = delRawB < 0 || delRawB > N
            ? (insRawB < 0 || insRawB - (k + 2) - 1 >= M ? -1 : insRawB)
            : delRawB;
        } else {
          xsB = insRawB - (k + 2) - 1 >= M
            ? (delRawB < 0 || delRawB > N ? -1 : delRawB)
            : insRawB;
        }
        if (xsB >= 0) {
          let y = xsB - (k + 2);
          while (a[xsB] === b[y]) {
            xsB++;
            y++;
          }
          v[j + 2] = xsB + 1;
        }
      }
      for (; k <= d; k += 2, j += 2) {
        const dn = prev[j] | 0; // |0: out-of-bounds read at k=d (no k+1 in prev) -> 0 = no path
        const up = carried;
        carried = dn;
        const delRaw = up === 0 ? -1 : up;
        const insRaw = dn === 0 ? -1 : dn - 1;
        let xs;
        if (delRaw >= insRaw) {
          xs = delRaw < 0 || delRaw > N
            ? (insRaw < 0 || insRaw - k - 1 >= M ? -1 : insRaw)
            : delRaw;
        } else {
          xs = insRaw - k - 1 >= M
            ? (delRaw < 0 || delRaw > N ? -1 : delRaw)
            : insRaw;
        }
        if (xs >= 0) {
          let y = xs - k;
          while (a[xs] === b[y]) {
            xs++;
            y++;
          }
          v[j] = xs + 1;
        }
      }
      trace.push(v);
      // Only diagonal targetK at x == N can terminate; check it once per d
      // instead of once per k. A fresh slot (0) or an unwritten slot never
      // equals N + 1, so parity/edge misses are safe.
      if (v[targetK + d] === N + 1) {
        D = d;
        done = true;
      }
    }
    if (!done) throw new Error('makefun-diff: the search ended without reaching both ends');
  }
  // Backtrack from (D, N - M): re-derive each step's choice from the kept
  // V-vectors (same comparison as the forward pass, deletion wins ties),
  // collecting the snake (kept lines) and the one edit of each d in reverse.
  const rev = [];
  let k = targetK;
  for (let d = D; d >= 1; d--) {
    const v = trace[d];
    const xs = v[k + d] - 1;
    const prev = trace[d - 1];
    const po = d - 1;
    let delX = -1;
    let insX = -1;
    if (k > -d) {
      const up = prev[k - 1 + po];
      if (up > 0 && up <= N) delX = up;
    }
    if (k < d) {
      const dn = prev[k + 1 + po];
      if (dn > 0 && dn - k - 2 < M) insX = dn - 1;
    }
    const isDel = delX >= 0 && (insX < 0 || delX >= insX);
    const xStart = isDel ? delX : insX;
    if (xs > xStart) rev.push(KEEP, xs - xStart);
    rev.push(isDel ? DELETE : INSERT, 1);
    k = isDel ? k - 1 : k + 1;
  }
  const x0 = trace[0][0] - 1;
  if (x0 > 0) rev.push(KEEP, x0);
  // Reverse, merging adjacent runs of one kind (two edits of one kind can
  // sit next to each other when the snake between them is empty).
  const runs = [];
  for (let i = rev.length - 2; i >= 0; i -= 2) {
    const kind = rev[i];
    const count = rev[i + 1];
    if (runs.length > 0 && runs[runs.length - 2] === kind) runs[runs.length - 1] += count;
    else runs.push(kind, count);
  }
  return runs;
}

/** make.fun's own patch of input.old into input.new, as one string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aParts = input.old.split('\n');
  const bParts = input.new.split('\n');
  const n = aParts.length - 1 + (aParts[aParts.length - 1] === '' ? 0 : 1);
  const m = bParts.length - 1 + (bParts[bParts.length - 1] === '' ? 0 : 1);
  // Intern the lines of this case only: one Map, ids shared by both texts.
  const map = new Map();
  const state = { next: 0 };
  const A = internParts(aParts, map, state);
  const B = internParts(bParts, map, state);
  // The common prefix, then the common suffix of what is left, on ids.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push(KEEP, prefix);
  const mid = editRuns(A.subarray(prefix, n - suffix), B.subarray(prefix, m - suffix), n - prefix - suffix, m - prefix - suffix);
  for (let i = 0; i < mid.length; i++) runs.push(mid[i]);
  if (suffix > 0) runs.push(KEEP, suffix);

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p; flat [o, p, dels, ins, ...].
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i += 2) {
    const kind = runs[i];
    const count = runs[i + 1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    const ci = changes.length;
    if (ci === 0 || changes[ci - 4] + changes[ci - 2] !== o || changes[ci - 3] + changes[ci - 1] !== p) {
      changes.push(o, p, 0, 0);
    }
    const j = changes.length - 4;
    if (kind === DELETE) {
      changes[j + 2] += count;
      o += count;
      deleted += count;
    } else {
      changes[j + 3] += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one;
  // each hunk is [first change index, last change index] into changes.
  const hunks = [];
  for (let ci = 0; ci < changes.length; ci += 4) {
    if (hunks.length > 0) {
      const h = hunks[hunks.length - 1];
      const last = h[1];
      if (changes[ci] - (changes[last] + changes[last + 2]) <= 2 * CONTEXT) {
        h[1] = ci;
        continue;
      }
    }
    hunks.push([ci, ci]);
  }

  // Render. A line's index is its tail index (the last split part) exactly
  // when it ends its text without a newline; such a line is written with
  // one and followed by "%". Every other line keeps its own "\n".
  const aTail = aParts.length - 1;
  const bTail = bParts.length - 1;
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const fci = h[0];
    const lci = h[1];
    const firstO = changes[fci];
    const firstP = changes[fci + 1];
    const lastO = changes[lci];
    const lastP = changes[lci + 1];
    const lastDels = changes[lci + 2];
    const lastIns = changes[lci + 3];
    const oldStart = Math.max(0, firstO - CONTEXT);
    const newStart = firstP - (firstO - oldStart);
    const after = Math.min(CONTEXT, n - (lastO + lastDels));
    const oldEnd = lastO + lastDels + after;
    const newEnd = lastP + lastIns + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = fci; ci <= lci; ci += 4) {
      const co = changes[ci];
      const cp = changes[ci + 1];
      const cd = changes[ci + 2];
      const cn = changes[ci + 3];
      for (; at < co; at++) {
        if (at === aTail) out.push('=', aParts[at], '\n%\n');
        else out.push('=', aParts[at], '\n');
      }
      for (let i = 0; i < cd; i++) {
        const idx = co + i;
        if (idx === aTail) out.push('-', aParts[idx], '\n%\n');
        else out.push('-', aParts[idx], '\n');
      }
      for (let i = 0; i < cn; i++) {
        const idx = cp + i;
        if (idx === bTail) out.push('+', bParts[idx], '\n%\n');
        else out.push('+', bParts[idx], '\n');
      }
      at = co + cd;
    }
    for (; at < oldEnd; at++) {
      if (at === aTail) out.push('=', aParts[at], '\n%\n');
      else out.push('=', aParts[at], '\n');
    }
  }
  return out.join('');
}
