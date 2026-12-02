// Nonogram solver: exact line-automaton propagation + probing search for small and
// medium puzzles; belief-propagation-guided seeded exact search for the large ones.
// Reads <input>/<id>/puzzle.txt, writes <output>/<id>/solution.txt for every instance.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

interface Puzzle {
  w: number;
  h: number;
  rows: number[][];
  cols: number[][];
}

function parsePuzzle(text: string): Puzzle {
  const lines = text.split('\n');
  const [w, h] = lines[0]!.trim().split(/\s+/).map(Number) as [number, number];
  const clue = (s: string | undefined): number[] => {
    const t = (s ?? '').trim();
    return t === '' || t === '0' ? [] : t.split(/\s+/).map(Number);
  };
  const rows: number[][] = [];
  const cols: number[][] = [];
  for (let r = 0; r < h; r++) rows.push(clue(lines[1 + r]));
  for (let c = 0; c < w; c++) cols.push(clue(lines[1 + h + c]));
  return { w, h, rows, cols };
}

// ---------------------------------------------------------------------------
// Line automaton: states are (block index, run length) encoded as prefix sums.
// ---------------------------------------------------------------------------
interface LineAuto {
  S: number;
  DONE: number;
  lastDone: number;
  tf: Int32Array;
  te: Int32Array;
}

function buildAuto(clue: number[]): LineAuto {
  const k = clue.length;
  let S = 1;
  const prefix = [0];
  for (let b = 0; b < k; b++) {
    S += clue[b]! + 1;
    prefix.push(S - 1);
  }
  const DONE = S - 1;
  const tf = new Int32Array(S).fill(-1);
  const te = new Int32Array(S).fill(-1);
  for (let b = 0; b < k; b++) {
    const base = prefix[b]!;
    const len = clue[b]!;
    te[base] = base;
    tf[base] = base + 1;
    for (let r = 1; r < len; r++) tf[base + r] = base + r + 1;
    te[base + len] = prefix[b + 1]!;
  }
  te[DONE] = DONE;
  const lastDone = k > 0 ? prefix[k - 1]! + clue[k - 1]! : DONE;
  return { S, DONE, lastDone, tf, te };
}

interface LineScratch {
  F: Float64Array;
  B: Float64Array;
}

// Exact line solving: forward/backward reachability over the automaton.
// Fills every cell that has the same value in all placements consistent with the
// line's current partial assignment. Returns -1 on contradiction, else the number
// of newly determined cells. Mutates `line` in place.
function solveLine(line: Int8Array, n: number, auto: LineAuto, sc: LineScratch): number {
  const { S, DONE, lastDone, tf, te } = auto;
  const F = sc.F;
  const B = sc.B;
  F.fill(0, 0, (n + 1) * S);
  B.fill(0, 0, (n + 1) * S);
  F[0] = 1;
  for (let i = 0; i < n; i++) {
    const v = line[i]!;
    const off = i * S;
    const noff = (i + 1) * S;
    let any = 0;
    for (let s = 0; s < S; s++) {
      if (F[off + s] === 0) continue;
      if (v !== EMPTY && tf[s]! >= 0) { F[noff + tf[s]!] = 1; any = 1; }
      if (v !== FILLED && te[s]! >= 0) { F[noff + te[s]!] = 1; any = 1; }
    }
    if (!any) return -1;
  }
  if (F[n * S + DONE] === 0 && F[n * S + lastDone] === 0) return -1;
  B[n * S + DONE] = 1;
  B[n * S + lastDone] = 1;
  for (let i = n - 1; i >= 0; i--) {
    const v = line[i]!;
    const off = i * S;
    const noff = (i + 1) * S;
    for (let s = 0; s < S; s++) {
      let ok = 0;
      if (v !== EMPTY && tf[s]! >= 0 && B[noff + tf[s]!] === 1) ok = 1;
      if (v !== FILLED && te[s]! >= 0 && B[noff + te[s]!] === 1) ok = 1;
      B[off + s] = ok;
    }
  }
  let changed = 0;
  for (let i = 0; i < n; i++) {
    if (line[i] !== UNKNOWN) continue;
    const off = i * S;
    const noff = (i + 1) * S;
    let canF = 0;
    let canE = 0;
    for (let s = 0; s < S; s++) {
      if (F[off + s] === 0) continue;
      if (tf[s]! >= 0 && B[noff + tf[s]!] === 1) canF = 1;
      if (te[s]! >= 0 && B[noff + te[s]!] === 1) canE = 1;
    }
    if (!canF && !canE) return -1;
    if (canF && !canE) { line[i] = FILLED; changed++; }
    else if (canE && !canF) { line[i] = EMPTY; changed++; }
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Exact solver: queue propagation over all lines, full probing, DFS.
// ---------------------------------------------------------------------------
class Solver {
  p: Puzzle;
  cells: Int8Array;
  rowAuto: LineAuto[];
  colAuto: LineAuto[];
  sc: LineScratch;
  lineBuf: Int8Array;
  deadline = Infinity;
  nodes = 0;

  constructor(p: Puzzle) {
    this.p = p;
    this.cells = new Int8Array(p.w * p.h);
    this.rowAuto = p.rows.map(buildAuto);
    this.colAuto = p.cols.map(buildAuto);
    const maxN = Math.max(p.w, p.h);
    const size = (maxN + 1) * (maxN + 140);
    this.sc = { F: new Float64Array(size), B: new Float64Array(size) };
    this.lineBuf = new Int8Array(maxN);
  }

  unknownsList(): number[] {
    const out: number[] = [];
    for (let i = 0; i < this.cells.length; i++) if (this.cells[i] === UNKNOWN) out.push(i);
    return out;
  }

  propagate(seedCells: number[] | null): boolean {
    const { w, h } = this.p;
    const line = this.lineBuf;
    const rowQ: number[] = [];
    const colQ: number[] = [];
    const rowIn = new Uint8Array(h);
    const colIn = new Uint8Array(w);
    if (seedCells === null) {
      for (let r = 0; r < h; r++) { rowQ.push(r); rowIn[r] = 1; }
      for (let c = 0; c < w; c++) { colQ.push(c); colIn[c] = 1; }
    } else {
      for (const idx of seedCells) {
        const r = (idx / w) | 0;
        const c = idx % w;
        if (!rowIn[r]) { rowQ.push(r); rowIn[r] = 1; }
        if (!colIn[c]) { colQ.push(c); colIn[c] = 1; }
      }
    }
    while (rowQ.length || colQ.length) {
      while (rowQ.length) {
        const r = rowQ.pop()!;
        rowIn[r] = 0;
        for (let c = 0; c < w; c++) line[c] = this.cells[r * w + c]!;
        const res = solveLine(line, w, this.rowAuto[r]!, this.sc);
        if (res < 0) return false;
        if (res > 0) {
          for (let c = 0; c < w; c++) {
            const v = line[c]!;
            const idx = r * w + c;
            if (v !== this.cells[idx]) {
              this.cells[idx] = v;
              if (!colIn[c]) { colQ.push(c); colIn[c] = 1; }
            }
          }
        }
      }
      while (colQ.length) {
        const c = colQ.pop()!;
        colIn[c] = 0;
        for (let r = 0; r < h; r++) line[r] = this.cells[r * w + c]!;
        const res = solveLine(line, h, this.colAuto[c]!, this.sc);
        if (res < 0) return false;
        if (res > 0) {
          for (let r = 0; r < h; r++) {
            const v = line[r]!;
            const idx = r * w + c;
            if (v !== this.cells[idx]) {
              this.cells[idx] = v;
              if (!rowIn[r]) { rowQ.push(r); rowIn[r] = 1; }
            }
          }
        }
      }
    }
    return true;
  }

  probeSliceMs = 1200;
  probeAborts = 0;

  // Full probing: for every unknown cell, tentatively assign both values and
  // propagate; a value that contradicts is ruled out, and cells that agree in
  // both surviving trials are merged in. Repeats to a fixed point. Aborts when
  // its time slice (probeDeadline) runs out, so a costly probing pass cannot
  // starve the search.
  probeAll(probeDeadline: number): 'solved' | 'stuck' | 'contra' {
    for (;;) {
      let moved = false;
      const unk = this.unknownsList();
      if (unk.length === 0) return 'solved';
      for (const cell of unk) {
        if (this.cells[cell] !== UNKNOWN) continue;
        if (Date.now() > probeDeadline) return 'stuck';
        const base = this.cells.slice();
        this.cells[cell] = FILLED;
        const okF = this.propagate([cell]);
        const afterF = okF ? this.cells.slice() : null;
        this.cells.set(base);
        this.cells[cell] = EMPTY;
        const okE = this.propagate([cell]);
        const afterE = okE ? this.cells.slice() : null;
        this.cells.set(base);
        if (!okF && !okE) return 'contra';
        if (!okF || !okE) {
          this.cells.set(okF ? afterF! : afterE!);
          if (!this.propagate(null)) return 'contra';
          moved = true;
          continue;
        }
        const seeds: number[] = [];
        for (let i = 0; i < this.cells.length; i++) {
          if (this.cells[i] === UNKNOWN && afterF![i] !== UNKNOWN && afterF![i] === afterE![i]) {
            this.cells[i] = afterF![i]!;
            seeds.push(i);
          }
        }
        if (seeds.length) {
          if (!this.propagate(seeds)) return 'contra';
          moved = true;
        }
      }
      if (!moved) return this.unknownsList().length === 0 ? 'solved' : 'stuck';
    }
  }

  mostConstrainedLineCells(): number[] {
    const { w, h } = this.p;
    let bestCount = Infinity;
    let bestCells: number[] = [];
    for (let r = 0; r < h; r++) {
      let cnt = 0;
      const cells: number[] = [];
      for (let c = 0; c < w; c++) {
        if (this.cells[r * w + c] === UNKNOWN) { cnt++; cells.push(r * w + c); }
      }
      if (cnt > 0 && cnt < bestCount) { bestCount = cnt; bestCells = cells; }
    }
    for (let c = 0; c < w; c++) {
      let cnt = 0;
      const cells: number[] = [];
      for (let r = 0; r < h; r++) {
        if (this.cells[r * w + c] === UNKNOWN) { cnt++; cells.push(r * w + c); }
      }
      if (cnt > 0 && cnt < bestCount) { bestCount = cnt; bestCells = cells; }
    }
    return bestCells;
  }

  dfs(order: number[], pickLast: boolean, nodeCap: number): boolean {
    const unk = this.unknownsList().length;
    if (unk === 0) return true;
    if (unk <= 2600 && this.probeAborts < 3) {
      const slice = Math.min(this.deadline, Date.now() + this.probeSliceMs);
      const st = this.probeAll(slice);
      if (st === 'contra') return false;
      if (st === 'solved') return true;
      if (Date.now() < this.deadline && Date.now() >= slice) this.probeAborts++;
    }
    if (Date.now() > this.deadline || this.nodes > nodeCap) return false;
    const cands = this.mostConstrainedLineCells();
    if (!cands.length) return false;
    const cell = pickLast ? cands[cands.length - 1]! : cands[0]!;
    const saved = this.cells.slice();
    for (const v of order) {
      this.cells.set(saved);
      this.cells[cell] = v;
      this.nodes++;
      if (this.propagate([cell]) && this.dfs(order, pickLast, nodeCap)) return true;
      if (Date.now() > this.deadline || this.nodes > nodeCap) { this.cells.set(saved); return false; }
    }
    this.cells.set(saved);
    return false;
  }

  // Exact search with restarts: each attempt re-runs from the propagated root
  // with a different value order / branch pick and a growing node cap, so one
  // unlucky early choice cannot eat the whole budget.
  solve(deadline: number): boolean {
    this.deadline = deadline;
    // The starting assignment (empty for a fresh solve, or a seed planted by
    // the caller) is restored at every restart.
    const initial = this.cells.slice();
    const configs: { order: number[]; pickLast: boolean; cap: number }[] = [
      { order: [FILLED, EMPTY], pickLast: false, cap: 4000 },
      { order: [EMPTY, FILLED], pickLast: false, cap: 16000 },
      { order: [FILLED, EMPTY], pickLast: true, cap: 64000 },
      { order: [EMPTY, FILLED], pickLast: true, cap: Infinity },
    ];
    for (const cfg of configs) {
      if (Date.now() > deadline) return false;
      this.cells.set(initial);
      this.nodes = 0;
      this.probeAborts = 0;
      if (!this.propagate(null)) return false;
      if (this.dfs(cfg.order, cfg.pickLast, cfg.cap)) return true;
    }
    return false;
  }

  gridString(): string {
    const { w, h } = this.p;
    const out: string[] = [];
    for (let r = 0; r < h; r++) {
      let row = '';
      for (let c = 0; c < w; c++) row += this.cells[r * w + c] === FILLED ? '#' : '.';
      out.push(row);
    }
    return out.join('\n') + '\n';
  }
}

// ---------------------------------------------------------------------------
// Belief propagation over the line automata (extrinsic messages), used to seed
// the exact solver on large puzzles where plain inference is too weak.
// ---------------------------------------------------------------------------
function lineMarginals(
  auto: LineAuto,
  wIn: Float64Array,
  fixedLine: Int8Array | null,
  out: Float64Array,
  F: Float64Array,
  B: Float64Array,
): boolean {
  const n = wIn.length;
  const { S, DONE, lastDone, tf, te } = auto;
  const a = new Float64Array(n);
  const b = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    if (fixedLine && fixedLine[i] === FILLED) { a[i] = 1; b[i] = 0; }
    else if (fixedLine && fixedLine[i] === EMPTY) { a[i] = 0; b[i] = 1; }
    else {
      a[i] = Math.min(0.999, Math.max(0.001, wIn[i]!));
      b[i] = 1 - a[i];
    }
  }
  F.fill(0);
  B.fill(0);
  F[0] = 1;
  for (let i = 0; i < n; i++) {
    const off = i * S;
    const noff = (i + 1) * S;
    let mx = 0;
    for (let s = 0; s < S; s++) {
      const f0 = F[off + s]!;
      if (f0 === 0) continue;
      if (tf[s]! >= 0) F[noff + tf[s]!] += f0 * a[i]!;
      if (te[s]! >= 0) F[noff + te[s]!] += f0 * b[i]!;
    }
    for (let s = 0; s < S; s++) if (F[noff + s]! > mx) mx = F[noff + s]!;
    if (mx === 0) return false;
    for (let s = 0; s < S; s++) F[noff + s] /= mx;
  }
  B[n * S + DONE] = 1;
  B[n * S + lastDone] = 1;
  for (let i = n - 1; i >= 0; i--) {
    const off = i * S;
    const noff = (i + 1) * S;
    let mx = 0;
    for (let s = 0; s < S; s++) {
      let v = 0;
      if (tf[s]! >= 0) v += a[i]! * B[noff + tf[s]!]!;
      if (te[s]! >= 0) v += b[i]! * B[noff + te[s]!]!;
      B[off + s] = v;
      if (v > mx) mx = v;
    }
    if (mx === 0) return false;
    for (let s = 0; s < S; s++) B[off + s] /= mx;
  }
  for (let i = 0; i < n; i++) {
    const off = i * S;
    const noff = (i + 1) * S;
    let pf = 0;
    let pe = 0;
    for (let s = 0; s < S; s++) {
      const f0 = F[off + s]!;
      if (f0 === 0) continue;
      if (tf[s]! >= 0) pf += f0 * B[noff + tf[s]!]!;
      if (te[s]! >= 0) pe += f0 * B[noff + te[s]!]!;
    }
    if (pf + pe === 0) return false;
    out[i] = Math.min(0.999, Math.max(0.001, pf / (pf + pe)));
  }
  return true;
}

function computeBeliefs(p: Puzzle, iters: number, damp: number, noiseSeed = 0, fixedGrid: Int8Array | null = null): Float64Array {
  const { w, h, rows, cols } = p;
  const rowAuto = rows.map(buildAuto);
  const colAuto = cols.map(buildAuto);
  const maxN = Math.max(w, h);
  let maxS = 0;
  for (const au of rowAuto) maxS = Math.max(maxS, au.S);
  for (const au of colAuto) maxS = Math.max(maxS, au.S);
  const F = new Float64Array((maxN + 1) * maxS);
  const B = new Float64Array((maxN + 1) * maxS);
  const R = new Float64Array(w * h).fill(0.5);
  const C = new Float64Array(w * h).fill(0.5);
  const wIn = new Float64Array(maxN);
  const mOut = new Float64Array(maxN);
  const fxLine = new Int8Array(maxN);
  const rowFill = rows.map((cl) => cl.reduce((s, x) => s + x, 0));
  for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) R[r * w + c] = rowFill[r]! / w;
  const colFill = cols.map((cl) => cl.reduce((s, x) => s + x, 0));
  for (let c = 0; c < w; c++) for (let r = 0; r < h; r++) C[r * w + c] = colFill[c]! / h;
  if (noiseSeed > 0) {
    // Perturb the initial messages so this BP run settles in a different basin.
    let s = noiseSeed >>> 0;
    const rnd = () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
    for (let i = 0; i < w * h; i++) {
      R[i] = Math.min(0.98, Math.max(0.02, R[i]! + (rnd() * 2 - 1) * 0.09));
      C[i] = Math.min(0.98, Math.max(0.02, C[i]! + (rnd() * 2 - 1) * 0.09));
    }
  }
  for (let it = 0; it < iters; it++) {
    for (let r = 0; r < h; r++) {
      for (let c = 0; c < w; c++) wIn[c] = C[r * w + c]!;
      let fx: Int8Array | null = null;
      if (fixedGrid) { for (let c = 0; c < w; c++) fxLine[c] = fixedGrid[r * w + c]!; fx = fxLine.subarray(0, w) as Int8Array; }
      if (!lineMarginals(rowAuto[r]!, wIn.subarray(0, w) as Float64Array, fx, mOut, F, B)) continue;
      for (let c = 0; c < w; c++) R[r * w + c] = Math.pow(R[r * w + c]!, 1 - damp) * Math.pow(mOut[c]!, damp);
    }
    for (let c = 0; c < w; c++) {
      for (let r = 0; r < h; r++) wIn[r] = R[r * w + c]!;
      let fx: Int8Array | null = null;
      if (fixedGrid) { for (let r = 0; r < h; r++) fxLine[r] = fixedGrid[r * w + c]!; fx = fxLine.subarray(0, h) as Int8Array; }
      if (!lineMarginals(colAuto[c]!, wIn.subarray(0, h) as Float64Array, fx, mOut, F, B)) continue;
      for (let r = 0; r < h; r++) C[r * w + c] = Math.pow(C[r * w + c]!, 1 - damp) * Math.pow(mOut[r]!, damp);
    }
  }
  const bel = new Float64Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const num = R[i]! * C[i]!;
    bel[i] = num / (num + (1 - R[i]!) * (1 - C[i]!) + 1e-12);
  }
  return bel;
}

// Snap one line to the valid placement nearest (min Hamming distance) to the
// target bits. Reconstruction follows stored predecessors, so the result is
// always a genuine placement of the clue.
function snapLine(auto: LineAuto, target: Uint8Array): Int8Array {
  const n = target.length;
  const { S, DONE, lastDone, tf, te } = auto;
  const INF = 1e9;
  const cost = new Float64Array((n + 1) * S).fill(INF);
  const pred = new Int32Array((n + 1) * S).fill(-1);
  const choice = new Int8Array((n + 1) * S);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const off = i * S;
    const noff = (i + 1) * S;
    for (let s = 0; s < S; s++) {
      const c0 = cost[off + s]!;
      if (c0 >= INF) continue;
      if (tf[s]! >= 0) {
        const c1 = c0 + (target[i] === 1 ? 0 : 1);
        if (c1 < cost[noff + tf[s]!]!) { cost[noff + tf[s]!] = c1; pred[noff + tf[s]!] = s; choice[noff + tf[s]!] = 1; }
      }
      if (te[s]! >= 0) {
        const c1 = c0 + (target[i] === 0 ? 0 : 1);
        if (c1 < cost[noff + te[s]!]!) { cost[noff + te[s]!] = c1; pred[noff + te[s]!] = s; choice[noff + te[s]!] = 2; }
      }
    }
  }
  let end = cost[n * S + DONE]! <= cost[n * S + lastDone]! ? DONE : lastDone;
  const out = new Int8Array(n);
  for (let i = n; i > 0; i--) {
    out[i - 1] = choice[i * S + end]! === 1 ? FILLED : EMPTY;
    end = pred[i * S + end]!;
  }
  return out;
}

function clueOfCells(cells: Int8Array): number[] {
  const out: number[] = [];
  let run = 0;
  for (const v of cells) {
    if (v === FILLED) run++;
    else if (run) { out.push(run); run = 0; }
  }
  if (run) out.push(run);
  return out;
}

function sameClue(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

interface AttemptCfg {
  iters: number;
  damp: number;
  K: number;
  transpose: boolean;
  freeTau?: number;
  noise?: number;
}

const ATTEMPTS: AttemptCfg[] = [
  { iters: 60, damp: 0.5, K: 1, transpose: false },
  { iters: 60, damp: 0.5, K: 2, transpose: true },
  { iters: 60, damp: 0.5, K: 2, transpose: false },
  { iters: 40, damp: 0.35, K: 2, transpose: true },
  { iters: 90, damp: 0.65, K: 3, transpose: true },
  { iters: 70, damp: 0.4, K: 3, transpose: false },
  { iters: 120, damp: 0.5, K: 2, transpose: false },
  { iters: 30, damp: 0.3, K: 2, transpose: true },
  { iters: 120, damp: 0.5, K: 2, transpose: true },
  { iters: 50, damp: 0.55, K: 4, transpose: false },
  { iters: 80, damp: 0.45, K: 2, transpose: false, freeTau: 0.3 },
  { iters: 80, damp: 0.45, K: 2, transpose: true, freeTau: 0.3 },
  { iters: 60, damp: 0.5, K: 2, transpose: false, noise: 7 },
  { iters: 60, damp: 0.5, K: 2, transpose: true, freeTau: 0.25, noise: 13 },
];

// Large-puzzle route: BP decode, snap the lines of one orientation to valid
// placements, free the neighbourhood of the lines that still mismatch, seed the
// exact solver with the rest, and let it finish (or refute) the seed. A refuted
// seed just moves the portfolio to the next configuration.
function solveLarge(p: Puzzle, deadline: number, attemptOffset = 0): string | null {
  const { w, h, rows, cols } = p;
  // The snap portfolio gets the first ~55% of the window; decimation the rest.
  const portfolioDeadline = Date.now() + Math.floor((deadline - Date.now()) * 0.55);
  for (let a = 0; a < ATTEMPTS.length; a++) {
    const cfg = ATTEMPTS[(a + attemptOffset) % ATTEMPTS.length]!;
    const remaining = portfolioDeadline - Date.now();
    if (remaining < 1500) break;
    const perAttempt = Math.max(2000, Math.min(12000, remaining / (ATTEMPTS.length - a)));
    const bel = computeBeliefs(p, cfg.iters, cfg.damp, cfg.noise ?? 0);
    const freeTau = cfg.freeTau ?? 0;
    const isFree = (idx: number): boolean => freeTau > 0 && Math.abs(bel[idx]! - 0.5) < freeTau;
    const snapped = new Int8Array(w * h);
    const solver = new Solver(p);
    if (!cfg.transpose) {
      const target = new Uint8Array(w);
      for (let r = 0; r < h; r++) {
        for (let c = 0; c < w; c++) target[c] = bel[r * w + c]! > 0.5 ? 1 : 0;
        const sn = snapLine(solver.rowAuto[r]!, target);
        for (let c = 0; c < w; c++) snapped[r * w + c] = sn[c]!;
      }
      const freeCol = new Uint8Array(w);
      const col = new Int8Array(h);
      for (let c = 0; c < w; c++) {
        for (let r = 0; r < h; r++) col[r] = snapped[r * w + c]!;
        if (!sameClue(clueOfCells(col), cols[c]!)) {
          for (let d = -cfg.K; d <= cfg.K; d++) if (c + d >= 0 && c + d < w) freeCol[c + d] = 1;
        }
      }
      for (let r = 0; r < h; r++) {
        for (let c = 0; c < w; c++) {
          const idx = r * w + c;
          if (!freeCol[c] && !isFree(idx)) solver.cells[idx] = snapped[idx]!;
        }
      }
    } else {
      const target = new Uint8Array(h);
      for (let c = 0; c < w; c++) {
        for (let r = 0; r < h; r++) target[r] = bel[r * w + c]! > 0.5 ? 1 : 0;
        const sn = snapLine(solver.colAuto[c]!, target);
        for (let r = 0; r < h; r++) snapped[r * w + c] = sn[r]!;
      }
      const freeRow = new Uint8Array(h);
      for (let r = 0; r < h; r++) {
        if (!sameClue(clueOfCells(snapped.subarray(r * w, (r + 1) * w)), rows[r]!)) {
          for (let d = -cfg.K; d <= cfg.K; d++) if (r + d >= 0 && r + d < h) freeRow[r + d] = 1;
        }
      }
      for (let r = 0; r < h; r++) {
        for (let c = 0; c < w; c++) {
          const idx = r * w + c;
          if (!freeRow[r] && !isFree(idx)) solver.cells[idx] = snapped[idx]!;
        }
      }
    }
    if (solver.solve(Date.now() + perAttempt)) return solver.gridString();
  }
  // BP-guided decimation: commit the most confident beliefs in batches
  // (each batch checked for consistency by exact propagation), re-running BP
  // on the partially fixed grid so its beliefs can snap into the right phase.
  if (deadline - Date.now() >= 6000) {
    const grid = solveLargeDecimate(p, deadline - 500);
    if (grid !== null) return grid;
  }
  // Last resort: plain exact search with whatever time is left.
  const solver = new Solver(p);
  if (Date.now() < deadline && solver.solve(deadline)) return solver.gridString();
  return null;
}

// Fix cells by BP confidence in batches. A batch is committed only if exact
// propagation keeps it consistent (halving the batch on contradiction). Once
// few enough cells remain open, the exact solver finishes the grid.
function solveLargeDecimate(p: Puzzle, deadline: number): string | null {
  const { w, h } = p;
  const fixed = new Int8Array(w * h);
  let bel = computeBeliefs(p, 60, 0.5, 0, fixed);
  for (;;) {
    const open: number[] = [];
    for (let i = 0; i < w * h; i++) if (fixed[i] === UNKNOWN) open.push(i);
    if (open.length === 0) break;
    if (open.length <= 2600 || Date.now() > deadline) {
      const solver = new Solver(p);
      solver.cells.set(fixed);
      if (Date.now() < deadline && solver.solve(deadline)) return solver.gridString();
      return null;
    }
    open.sort((x, y) => Math.abs(bel[y]! - 0.5) - Math.abs(bel[x]! - 0.5));
    let batch = Math.max(120, Math.floor(open.length * 0.12));
    let committed = false;
    while (batch >= 30 && Date.now() < deadline) {
      const trial = new Solver(p);
      trial.cells.set(fixed);
      for (let j = 0; j < batch; j++) {
        const idx = open[j]!;
        trial.cells[idx] = bel[idx]! > 0.5 ? FILLED : EMPTY;
      }
      if (trial.propagate(null)) {
        for (let j = 0; j < batch; j++) {
          const idx = open[j]!;
          fixed[idx] = bel[idx]! > 0.5 ? FILLED : EMPTY;
        }
        committed = true;
        break;
      }
      batch = Math.floor(batch / 2);
    }
    if (!committed) return null;
    bel = computeBeliefs(p, 40, 0.5, 0, fixed);
  }
  const solver = new Solver(p);
  solver.cells.set(fixed);
  if (solver.solve(deadline)) return solver.gridString();
  return null;
}

// Best-effort grid for an unsolved puzzle (BP decode snapped by rows); scores 0
// unless it happens to satisfy every clue, but always format-valid.
function fallbackGrid(p: Puzzle): string {
  const { w, h } = p;
  const bel = computeBeliefs(p, 40, 0.5);
  const solver = new Solver(p);
  const target = new Uint8Array(w);
  const out: string[] = [];
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) target[c] = bel[r * w + c]! > 0.5 ? 1 : 0;
    const sn = snapLine(solver.rowAuto[r]!, target);
    let row = '';
    for (let c = 0; c < w; c++) row += sn[c] === FILLED ? '#' : '.';
    out.push(row);
  }
  return out.join('\n') + '\n';
}

function verifyGrid(p: Puzzle, grid: string): boolean {
  const lines = grid.trim().split('\n');
  if (lines.length !== p.h) return false;
  for (let r = 0; r < p.h; r++) {
    const cells = new Int8Array(p.w);
    for (let c = 0; c < p.w; c++) cells[c] = lines[r]![c] === '#' ? FILLED : EMPTY;
    if (!sameClue(clueOfCells(cells), p.rows[r]!)) return false;
  }
  for (let c = 0; c < p.w; c++) {
    const cells = new Int8Array(p.h);
    for (let r = 0; r < p.h; r++) cells[r] = lines[r]![c] === '#' ? FILLED : EMPTY;
    if (!sameClue(clueOfCells(cells), p.cols[c]!)) return false;
  }
  return true;
}

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const budgetMs = Number(process.env.SOLVER_BUDGET_MS ?? 52000);
  const startAll = Date.now();
  const deadlineAll = startAll + budgetMs;
  const debug = process.env.SOLVER_DEBUG === '1';

  const ids = readdirSync(inputDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  const puzzles = ids.map((id) => ({ id, p: parsePuzzle(readFileSync(join(inputDir, id, 'puzzle.txt'), 'utf8')) }));
  // Small first: bank the easy points, keep the big budget for the large grids.
  puzzles.sort((a, b) => a.p.w * a.p.h - b.p.w * b.p.h);

  const results = new Map<string, string>();
  const unsolved: { id: string; p: Puzzle }[] = [];

  const solveOne = (id: string, p: Puzzle, deadline: number, mode: 'exact' | 'portfolio', offset = 0): boolean => {
    const cells = p.w * p.h;
    let grid: string | null = null;
    if (mode === 'portfolio' || cells > 3000) {
      grid = solveLarge(p, deadline, offset);
    } else {
      const solver = new Solver(p);
      if (solver.solve(deadline)) grid = solver.gridString();
    }
    if (grid !== null && verifyGrid(p, grid)) {
      results.set(id, grid);
      if (debug) console.error(id, 'solved,', Date.now() - startAll, 'ms elapsed');
      return true;
    }
    if (debug) console.error(id, 'not solved in this pass');
    return false;
  };

  // Pass 1: hard caps per size class, so no single puzzle can eat the budget
  // the others need.
  for (const { id, p } of puzzles) {
    if (Date.now() >= deadlineAll) { unsolved.push({ id, p }); continue; }
    const cells = p.w * p.h;
    const cap = cells <= 900 ? 3000 : cells <= 3000 ? 9000 : 12000;
    const deadline = Math.min(deadlineAll, Date.now() + cap);
    if (!solveOne(id, p, deadline, 'exact')) unsolved.push({ id, p });
  }
  // Pass 2: leftover time goes to the unsolved, largest first; mediums switch
  // to the BP portfolio, larges resume it at a different configuration offset.
  unsolved.sort((a, b) => b.p.w * b.p.h - a.p.w * a.p.h);
  for (let i = 0; i < unsolved.length; i++) {
    const { id, p } = unsolved[i]!;
    if (Date.now() >= deadlineAll) break;
    const left = unsolved.length - i;
    const share = Math.max(4000, ((deadlineAll - Date.now()) / left) * 1.5);
    const deadline = Math.min(deadlineAll, Date.now() + share);
    const cells = p.w * p.h;
    if (solveOne(id, p, deadline, 'portfolio', cells > 3000 ? 5 : 3)) continue;
    if (Date.now() < deadlineAll && cells <= 3000) solveOne(id, p, Math.min(deadlineAll, Date.now() + share), 'exact');
  }

  for (const { id, p } of puzzles) {
    const dir = join(outputDir, id);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'solution.txt'), results.get(id) ?? fallbackGrid(p));
  }
  if (debug) console.error('done:', results.size, 'of', puzzles.length, 'solved in', Date.now() - startAll, 'ms');
}

main();
