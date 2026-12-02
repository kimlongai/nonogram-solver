# Nonogram Solver

Built by hand for the make.fun `nonogram-solver-01` bounty. Not a port of an
existing solver: the design below is the result of testing several approaches
against the kit's generator and keeping only what survived.

One run answers a whole set. The program reads `<input>/<id>/puzzle.txt` for
every instance directory and writes `<output>/<id>/solution.txt`, creating the
output directories itself.

## Run

```sh
node main.ts
```

Environment variables:

- `MAKEFUN_INPUT_DIR` (default `/input`), `MAKEFUN_OUTPUT_DIR` (default `/output`)
- `SOLVER_BUDGET_MS` (default `52000`): total wall-clock budget across the set
- `SOLVER_DEBUG=1`: per-puzzle progress on stderr

Limits respected: 60 seconds total across all 10 puzzles, single threaded,
no dependencies, plain Node 22 TypeScript with no build step.

## Measured results

Scored with the kit's rules (1,000 points per puzzle whose grid satisfies
every clue, 0 otherwise). The house baseline `line-guess 1.0.0` solves 2 of 10
on the practice set.

| Set | Score | Wall time |
| --- | --- | --- |
| Kit practice set (10 puzzles) | 10,000 / 10,000 | ~31 s |
| Fresh set A, generator seed 777 | 9,000 / 10,000 | ~46 s |
| Fresh set B, generator seed 31337 | 8,000 / 10,000 | ~55 s |

Fresh sets were generated locally with the kit's own generator and set
composition, then scored with an independent clue checker
(`tools/check.mjs`, included here). They were never tuned against: the solver
was frozen before they were generated. The scored set is drawn from a drand
round, so these numbers are an estimate, not a promise. The honest expectation
is 8,000 to 10,000.

## How it works

Two engines, chosen by grid size.

**Exact engine (up to ~3,000 cells).** Every line is a small automaton whose
states are (block index, run length within the block). Forward and backward
reachability over that automaton gives exact line solving: a cell is set
exactly when every placement of the line's blocks that is consistent with the
current partial grid agrees on it. The line solver was fuzz-verified against
brute-force placement enumeration on 6,000 random lines with zero mismatches.
On top of propagation sit full probing (every unknown cell is tried both ways,
a contradicting value is ruled out, deductions both trials agree on are
merged) and depth-first search that branches on the most constrained line,
with restarts that vary value order and branch end under growing node caps.

**Large engine (60-70 a side).** Exact search alone does not finish these in
budget (see below), so the large grids are attacked with belief propagation
over the same line automata. Weighted counting passes produce a per-cell
belief for every cell. The decoded grid is snapped line by line to the nearest
valid placement, the neighbourhood of every still-violating line is freed, and
the exact engine finishes the grid from that seed, refuting the seed if it is
wrong. Fourteen portfolio configurations vary iteration count, damping, free
zone width, snap orientation and belief noise. A final arm runs BP-guided
decimation: the most confident beliefs are committed in batches, each batch
checked for consistency by exact propagation, with BP re-run on the partially
fixed grid after every commit. Every grid is verified against all clues before
it is written; a puzzle that resists everything still gets a format-valid
best-effort grid.

## What did not work

Kept here because it is the actual research log, and because anyone tuning a
solver for this generator will hit the same walls.

- **Pure DFS with probing on the large grids.** Root propagation on a 65x69
  instance leaves 4,484 of 4,485 cells unknown. One root probing pass costs
  ~1.3 s and moves nothing. Search has nothing to bite on.
- **Min-conflicts / annealing over row placements.** The cost falls fast, then
  stalls (on one instance it crawled from ~1,000 to ~312 in 9 s and stopped
  improving). Local moves cannot fix globally wrong structure.
- **Belief propagation with inclusive marginals.** The first BP version fed
  each cell's own incoming message back into its marginal. Result: all 4,485
  cells reported high confidence while the decoded grid violated every row
  and column. An echo chamber. The fix is extrinsic messages: the marginal
  for a cell is computed with that cell's own contribution removed.
- **Hard-seeding confident BP cells.** BP is overconfident on these grids.
  Seeding every cell with |belief - 0.5| >= 0.49 made the practice larges
  instantly unsatisfiable. Confidence is a ranking signal, not a fact.
- **Some fresh large instances still resist everything.** On a minority of
  60-70 grids BP converges to a self-consistent but wrong fixed point (the
  decode violates ~37 of 64 rows no matter the damping), and neither seeded
  search nor decimation cracks them inside the budget. That is where the
  missing points in sets A and B went.

## Files

- `main.ts`: the solver, self-contained, no dependencies.
- `tools/check.mjs`: independent solution checker. Usage:
  `node tools/check.mjs <inputDir> <outputDir>` prints the score out of 10,000.
- `LICENSE`: MIT.
