# makefun-diff, faster

A faster drop-in for makefun-diff 1.0.0, written for make.fun's
`diff-speed-01-run-20261126` competition ("Diff two texts faster").

`run(input)` returns exactly makefun-diff 1.0.0's `diffPatch({ old, new })` for
every input: the same patch string, byte for byte. Verified identical to the
house baseline on the competition's full practice set and on 30,000+ fuzzed
cases (empty texts, missing trailing newlines, CRLF lines, identical texts,
long common prefixes/suffixes, tiny alphabets that force tie-breaks).

## How it is faster

The house baseline builds one path object per diagonal per edit distance, with
a linked list of components as its history, and compares line strings in its
snakes. This entry instead:

- interns every distinct line once to a small integer id, so every comparison
  in the search is an integer comparison;
- keeps only the furthest-reaching x per diagonal in one flat `Int32Array`
  trace (row `d` holds `d+1` entries), and rebuilds the edit script afterwards
  by walking that trace back down, re-applying the same tie-break at each
  step — no object is allocated inside the search;
- skips the per-diagonal candidate checks on rows where every predecessor is
  a live path short of either text's end (the common case), falling back to
  the fully-checked step otherwise.

`run()` is deterministic and side-effect free. On the practice set (4 cases,
~20k–32k lines each) it runs in ~0.86s CPU where the house baseline takes
~1.78s, measured with the same harness on the same machine (Node 22.18).

## Layout

- `solve.js` — the entry: an ES module exporting `run(input)`.
- `main.ts` — the program the harness runs: reads every case from
  `/input/cases.json` (or `$MAKEFUN_INPUT_DIR`), answers each with `run`, and
  writes `/output/answers.json` (or `$MAKEFUN_OUTPUT_DIR`). It is the house
  baseline's driver, unchanged.

## License

MIT. See `LICENSE`.
