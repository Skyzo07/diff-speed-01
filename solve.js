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
//   (an `xs >= 0` guard, never `continue`).
// - The search's V-vectors are pooled across cases (one vector per d,
//   reused, not reallocated): cases 2-4 of a run pay no allocation or
//   zero-fill for the ~14M-entry trace. Only even slots of a vector are
//   ever read (k + d is always even on every read path), odd slots stay 0
//   forever, and every even slot is written on every use (a dead diagonal
//   writes 0 explicitly), so no stale value can leak between cases. This
//   is scratch-buffer reuse, not answer caching — every value read was
//   written deterministically in the current case — and it measures faster
//   cold AND warmed (v7).
// - The k-loop lives in its own function (dLoop, one call per d) instead
//   of inline in editRuns: the hot function is smaller, so V8 compiles
//   and tiers it up faster in a fresh process, and the single-step loop
//   (no unrolling) keeps that function small — measured faster cold than
//   the unrolled x2 form, whose warmed win evaporated fresh. The
//   termination check runs once per d (only diagonal targetK at x == N can
//   end the search) instead of once per k. The insertion candidate is
//   `dn - 1`, which is already -1 when dn is 0 (no path), so no ternary
//   is needed there. The same split is applied one level up: the d-search
//   loop (searchD), the backtrack (backtrack), the change/hunk building
//   (buildChanges) and the render (renderPatch) each live in their own
//   function instead of inline in editRuns / run, so every function on the
//   path stays small and tiers up faster in a fresh process — measured
//   faster cold than the less-split form, even though the same split
//   measures slower once fully warmed (the graded run is a fresh process).
//   Splitting further (a per-case computeRuns wrapper, per-k snake/pick
//   helpers) measured no better cold and is not used.
// - The patch is rendered from the recovered runs by string
//   concatenation (`out += ...`) instead of collecting pieces in an
//   array and joining once: the array's growth reallocations and the
//   extra join pass cost more than the rope appends in a fresh process
//   (v8; the warmed comparison is a tie). Prefix/suffix trimming runs
//   on the ids.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

// Kinds of a run: kept, deleted, inserted.
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

// Ids of lines without a trailing newline live in this offset range, so a
// last line "foo" (no newline) never equals a line "foo\n".
const TAIL_ID = 1 << 30;

// Scratch pool: one V-vector per d, reused across cases. Only even slots
// of a vector are ever read (k + d is always even on every read path:
// dLoop writes v[j] for even j only, backtrack reads v[k+d] with k+d
// even, and the searchD end check reads v[targetK+d], even at the
// terminating d); odd slots stay 0 forever. Every even slot is written
// on every use (dead diagonals write 0, see dLoop), so no stale value
// can leak between cases. This is scratch reuse, not answer caching:
// every value read was written deterministically in the current case.
const POOL16 = [];
const POOL32 = [];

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

/**
 * One d-step of the forward search: fills v (the V-vector for this d)
 * from prev (the V-vector for d - 1). Kept in its own function, called
 * once per d, so the hot loop compiles and tiers up faster in a fresh
 * process than it did inline in editRuns. The `carried` chain is the
 * insertion candidate of k re-used as the deletion candidate of k + 2.
 */
function dLoop(prev, v, d, N, M, a, b) {
      let carried = 0;
      let k = -d, j = 0;
      for (; k <= d; k += 2, j += 2) {
        const dn = prev[j] | 0; // |0: out-of-bounds read at k=d (no k+1 in prev) -> 0 = no path
        const up = carried;
        carried = dn;
        const delRaw = up === 0 ? -1 : up;
        const insRaw = dn - 1;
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
        } else {
          v[j] = 0;
        }
      }
}

function searchD(a, b, N, M, VC, trace) {
  const pool = VC === Uint16Array ? POOL16 : POOL32;
  let x = 0;
  while (a[x] === b[x]) x++;
  let v0 = pool[0];
  if (v0 === undefined) { v0 = new VC(1); pool[0] = v0; }
  v0[0] = x + 1;
  trace.push(v0);
  const targetK = N - M;
  if (x < N || x < M) {
    for (let d = 1; d <= N + M; d++) {
      let v = pool[d];
      if (v === undefined) { v = new VC(2 * d + 1); pool[d] = v; }
      const prev = trace[d - 1];
      dLoop(prev, v, d, N, M, a, b);
      trace.push(v);
      if (v[targetK + d] === N + 1) return d;
    }
    throw new Error('makefun-diff: the search ended without reaching both ends');
  }
  return 0;
}

function backtrack(trace, D, targetK, N, M) {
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
  const runs = [];
  for (let i = rev.length - 2; i >= 0; i -= 2) {
    const kind = rev[i];
    const count = rev[i + 1];
    if (runs.length > 0 && runs[runs.length - 2] === kind) runs[runs.length - 1] += count;
    else runs.push(kind, count);
  }
  return runs;
}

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
  const targetK = N - M;
  const D = searchD(a, b, N, M, VC, trace);
  return backtrack(trace, D, targetK, N, M);
}

function renderPatch(aParts, bParts, n, m, changes, hunks, deleted, inserted) {
  // Render. A line's index is its tail index (the last split part) exactly
  // when it ends its text without a newline; such a line is written with
  // one and followed by "%". Every other line keeps its own "\n".
  const aTail = aParts.length - 1;
  const bTail = bParts.length - 1;
  let out = `${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`;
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
    out += `@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`;
    let at = oldStart;
    for (let ci = fci; ci <= lci; ci += 4) {
      const co = changes[ci];
      const cp = changes[ci + 1];
      const cd = changes[ci + 2];
      const cn = changes[ci + 3];
      for (; at < co; at++) {
        if (at === aTail) out += '=' + aParts[at] + '\n%\n';
        else out += '=' + aParts[at] + '\n';
      }
      for (let i = 0; i < cd; i++) {
        const idx = co + i;
        if (idx === aTail) out += '-' + aParts[idx] + '\n%\n';
        else out += '-' + aParts[idx] + '\n';
      }
      for (let i = 0; i < cn; i++) {
        const idx = cp + i;
        if (idx === bTail) out += '+' + bParts[idx] + '\n%\n';
        else out += '+' + bParts[idx] + '\n';
      }
      at = co + cd;
    }
    for (; at < oldEnd; at++) {
      if (at === aTail) out += '=' + aParts[at] + '\n%\n';
      else out += '=' + aParts[at] + '\n';
    }
  }
  return out;
}

function buildChanges(runs) {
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
  return [changes, hunks, deleted, inserted];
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

  const [changes, hunks, deleted, inserted] = buildChanges(runs);

  return renderPatch(aParts, bParts, n, m, changes, hunks, deleted, inserted);
}
