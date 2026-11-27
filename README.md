[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/Skyzo07/diff-speed-01/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/Skyzo07/diff-speed-01/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

# diff-speed-01 — a faster drop-in for makefun-diff 1.0.0

`run(input)` returns exactly what makefun-diff 1.0.0 returns for every
`{old, new}` — the same patch string, line for line — but roughly 2.85×
faster on the practice set. Dependency-free, Node 22, no network, no
installs, deterministic: the same cases always produce the same
`answers.json`, byte for byte.

## How it is faster

The reference spends its time allocating a linked path object per Myers
step and comparing strings. This entry removes both costs without
changing the rule:

- **Intern lines to integer ids.** Each case gets one fresh `Map` from
  line string to id (never shared across cases). The bare `split('\n')`
  parts are interned directly — no line string is ever built by
  concatenation — and a last line without `"\n"` shares the same map but
  gets its id offset by 2³⁰, so `"foo"` (no newline) can never equal
  `"foo\n"`. Every comparison in the search is then an integer equality.
- **Flat V-vectors instead of path objects.** Myers's greedy search
  keeps one flat `Int32Array`/`Uint16Array` per `d` (values stored as
  `x + 1`, so `0` means "no path" and a fresh vector needs no fill) and
  backtracks once at the end to recover the edit script. Same greedy
  rule as the reference — furthest into the old text on each diagonal,
  deletion wins ties, no edge diagonal pruned, every equal run followed
  as far as it goes. The insertion candidate of one diagonal is the
  deletion candidate of the next, so one rolling read serves both.
- **Speculative candidate pick.** Each step compares the raw post-move
  `x` of both candidates (deletion winning ties) and checks the end-bound
  of only the chosen one, falling back to the other when the chosen one
  moved past its text's end. A dead diagonal leaves its V slot `0`
  (an `xs >= 0` guard, never `continue`), which also lets the k-loop be
  unrolled ×2 (one iteration handles diagonals `k` and `k + 2`). The
  termination check runs once per `d` instead of once per `k` — only
  diagonal `targetK` at `x == N` can end the search.
- **Sentinel-padded snake.** The trimmed id arrays are copied with a
  `-1` / `-2` sentinel appended that matches nothing, so the snake loop
  needs no bounds checks.
- **Prefix/suffix trimming on ids**, then the patch is rendered straight
  from the recovered runs as an array of string pieces joined once —
  no repeated concatenation in hot loops.

`main.ts` is the same driver shape as the house baseline: it turns V8
incremental marking off before importing `solve.js`, reads
`/input/cases.json` (or `MAKEFUN_INPUT_DIR`), answers each case alone
with `run()`, and writes `/output/answers.json` with a single
`writeFileSync` (never `rmSync` on the output dir).

## Measured speedup (practice set, 4 cases, local Node v24.22.1)

Full `node main.ts` runs, practice input, 5 runs each, median
(the v3 rows were re-measured side by side, interleaved, in one
session; the v2 rows are the earlier session's numbers):

| Entry | Run 1 | Run 2 | Run 3 | Run 4 | Run 5 | Median |
| --- | --- | --- | --- | --- | --- | --- |
| House baseline (makefun-diff 1.0.0) | 2.239 s | 2.406 s | 2.495 s | 2.571 s | 2.467 s | **2.467 s** |
| This entry (v2) | 0.967 s | 0.970 s | 1.044 s | 1.026 s | 0.910 s | **0.970 s** |
| This entry (v3) | 0.852 s | 0.862 s | 0.906 s | 0.883 s | 0.866 s | **0.866 s** |

**Speedup: 2.85×** (2.467 / 0.866) vs the house baseline; **1.12×**
(0.970 / 0.866) vs v2 — every v3 run beat every v2 run in the
interleaved set (v3 slowest 0.906 s vs v2 fastest 0.910 s).
Correctness: **4/4** — every answer byte-identical (`string ===`) to
`practice/reference/expected.json` on every run; two executions produce
byte-identical `answers.json`. In-process, `run()` alone takes ~0.40 s
warmed for the 4 cases (vs ~0.47 s for v2 and ~2.2 s for the reference's
diff); the rest of the wall time is the fixed driver cost both entries
pay (TypeScript stripping of `main.ts`, reading and parsing the 8.5 MB
`cases.json`, writing answers).

Optimization rounds (median of 3 full runs each): first working version
1.293 s (flat `Int32Array` V-trace, string-built lines) → 0.979 s after
the `x + 1` encoding, rolling diagonal reads, sentinel-padded snake,
bare-part interning, and piece-wise rendering → **0.866 s** after the
v3 round (speculative candidate pick with a ternary restructure,
k-loop unrolled ×2, termination check once per `d`, single shared
interning map). See `bench.md` in the competition folder for the
per-run tables.

## Layout

- `solve.js` — the fast implementation (`export function run(input)`).
- `main.ts` — the driver the harness runs with `node /bot/main.ts`.

## Correctness notes

- `run()` validates its input exactly like the reference: it throws a
  `TypeError` unless the input is `{old: string, new: string}`.
- Nothing is cached from one case to the next: the interning maps, the
  id arrays, and the V-trace are all built fresh inside each `run()`.
- The V-trace stores `x + 1` in a `Uint16Array` while both texts stay
  under 65,535 lines (the practice cases peak at ~31,800) and falls back
  to `Int32Array` above that, so no case can overflow the trace.
- Edge cases follow the reference literally: empty texts, `"\n"` as one
  empty line, a last line without a newline (written with one, followed
  by a `%` line), identical texts (header line only), and lines that
  differ only by their trailing newline.
