// Independent nonogram solution checker.
// Usage: node tools/check.mjs <inputDir> <outputDir>
// For each instance <id>: reads <inputDir>/<id>/puzzle.txt and
// <outputDir>/<id>/solution.txt, verifies the grid against every row and
// column clue, and prints the kit score (1000 per fully satisfied puzzle).
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const [inputDir, outputDir] = process.argv.slice(2);
if (!inputDir || !outputDir) {
  console.error('usage: node tools/check.mjs <inputDir> <outputDir>');
  process.exit(2);
}

function parsePuzzle(text) {
  const lines = text.split('\n');
  const [w, h] = lines[0].trim().split(/\s+/).map(Number);
  const clue = (s) => {
    const t = (s ?? '').trim();
    return t === '' || t === '0' ? [] : t.split(/\s+/).map(Number);
  };
  const rows = [];
  for (let r = 0; r < h; r++) rows.push(clue(lines[1 + r]));
  const cols = [];
  for (let c = 0; c < w; c++) cols.push(clue(lines[1 + h + c]));
  return { w, h, rows, cols };
}

function runsOf(bits) {
  const out = [];
  let run = 0;
  for (const b of bits) {
    if (b) run++;
    else if (run > 0) { out.push(run); run = 0; }
  }
  if (run > 0) out.push(run);
  return out;
}

const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

const ids = readdirSync(inputDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

let score = 0;
const misses = [];
for (const id of ids) {
  const p = parsePuzzle(readFileSync(join(inputDir, id, 'puzzle.txt'), 'utf8'));
  const solPath = join(outputDir, id, 'solution.txt');
  let ok = false;
  if (existsSync(solPath)) {
    const grid = readFileSync(solPath, 'utf8').split('\n')
      .filter((l) => l.length > 0)
      .map((l) => [...l].map((ch) => ch === '#'));
    if (grid.length === p.h && grid.every((row) => row.length === p.w)) {
      ok = true;
      for (let r = 0; r < p.h && ok; r++) ok = same(runsOf(grid[r]), p.rows[r]);
      for (let c = 0; c < p.w && ok; c++) {
        ok = same(runsOf(grid.map((row) => row[c])), p.cols[c]);
      }
    }
  }
  if (ok) score += 1000;
  else misses.push(id);
}
console.log(`SCORE: ${score} / ${ids.length * 1000}` + (misses.length ? ` misses: ${misses.join(', ')}` : ''));
