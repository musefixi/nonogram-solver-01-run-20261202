// Nonogram solver for make.fun's "Build the best nonogram solver, 2 December 2026".
//
// One program answers all 10 instances of a set in a single run:
//   node main.ts            (reads /input/<id>/puzzle.txt, writes /output/<id>/solution.txt)
//   MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override the directories for local runs.
//
// Method: exact line solving by forward/backward dynamic programming over each
// line's blocks, propagated to a fixed point, then full probing (every unknown
// cell tried both ways; a value that contradicts is ruled out, cells both
// trials agree on are kept) and depth-first search over the most constrained
// line's first unknown cell. Work is counted in line solves, never the wall
// clock, so two runs on the same set write the same bytes: the whole run is
// bounded by a deterministic global work budget shared across the set.
//
// A grid is an Int8Array, row-major: 0 unknown, 1 filled, 2 empty.
// A puzzle is {width, height, rows, cols}: rows/cols are arrays of block
// lengths, one per row (top to bottom) and per column (left to right); an
// empty line's clue is [].
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

/** Parse puzzle.txt: "<width> <height>", then height row clues, then width column clues. */
function readPuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(' ').map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(' ').map(Number));
  return {
    width,
    height,
    rows: lines.slice(1, 1 + height).map(clue),
    cols: lines.slice(1 + height, 1 + height + width).map(clue),
  };
}

/**
 * Scratch buffers for the line solver, sized to the longest line and the
 * longest clue, and reused across every line solve of a puzzle so no
 * allocation happens in the hot loop. The buffers are shared, so solveLine
 * resets every entry it reads but does not write (the fwd/bwd boundary
 * cells) at the top of each call.
 */
function makeScratch(maxLine, maxBlocks) {
  return {
    emptyPref: new Int32Array(maxLine + 1),
    filledPref: new Int32Array(maxLine + 1),
    fwd: new Uint8Array((maxBlocks + 1) * (maxLine + 1)),
    bwd: new Uint8Array((maxBlocks + 1) * (maxLine + 2)),
    canEmpty: new Uint8Array(maxLine),
    fillMark: new Int32Array(maxLine + 1),
  };
}

/**
 * Solve one line exactly: `line` holds the line's current cells, `clue` its
 * block lengths. Writes every cell all consistent completions agree on into
 * `out` (UNKNOWN where they disagree) and returns true, or returns false
 * when no completion fits the line's known cells (a contradiction).
 *
 * fwd[j][i] says blocks 0..j-1 fit in [0, i); bwd[j][i] says blocks j..k-1
 * fit in [i, L). A cell can be empty when some split (j blocks before it,
 * the rest after it) is feasible; it is filled in every completion covering
 * it with some block whose placement is feasible on both sides.
 */
function solveLine(line, clue, out, s) {
  const L = line.length;
  const k = clue.length;
  const { emptyPref, filledPref, fwd, bwd, canEmpty, fillMark } = s;
  for (let i = 0; i < L; i++) {
    emptyPref[i + 1] = emptyPref[i] + (line[i] === EMPTY ? 1 : 0);
    filledPref[i + 1] = filledPref[i] + (line[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a, b) => emptyPref[b] - emptyPref[a] === 0;
  const noFilled = (a, b) => filledPref[b] - filledPref[a] === 0;
  const W1 = L + 1;
  for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
  // Boundary entries this call never writes: fwd[j][0] is 0 for j >= 1
  // (no block fits in zero cells).
  for (let j = 1; j <= k; j++) fwd[j * W1] = 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * W1;
    const prev = (j - 1) * W1;
    for (let i = 1; i <= L; i++) {
      let ok = fwd[base + i - 1] === 1 && line[i - 1] !== FILLED;
      const start = i - len;
      if (!ok && start >= 0 && noEmpty(start, i)) {
        if (j === 1) ok = fwd[start] === 1;
        else ok = start >= 1 && line[start - 1] !== FILLED && fwd[prev + start - 1] === 1;
      }
      fwd[base + i] = ok ? 1 : 0;
    }
  }
  if (fwd[k * W1 + L] !== 1) return false;
  const W2 = L + 2;
  for (let i = 0; i <= L; i++) bwd[k * W2 + i] = noFilled(i, L) ? 1 : 0;
  // Boundary entries this call never writes: bwd[j][L] is 0 for j < k
  // (blocks remain but no cells are left).
  for (let j = 0; j < k; j++) bwd[j * W2 + L] = 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    const base = j * W2;
    const next = (j + 1) * W2;
    for (let i = L - 1; i >= 0; i--) {
      let ok = line[i] !== FILLED && bwd[base + i + 1] === 1;
      const end = i + len;
      if (!ok && end <= L && noEmpty(i, end)) {
        if (j === k - 1) ok = bwd[k * W2 + end] === 1;
        else ok = end < L && line[end] !== FILLED && bwd[next + end + 1] === 1;
      }
      bwd[base + i] = ok ? 1 : 0;
    }
  }
  canEmpty.fill(0, 0, L);
  for (let c = 0; c < L; c++) {
    if (line[c] === FILLED) continue;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W1 + c] === 1 && bwd[j * W2 + c + 1] === 1) {
        canEmpty[c] = 1;
        break;
      }
    }
  }
  fillMark.fill(0, 0, L + 1);
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    const fbase = j * W1;
    for (let start = 0; start + len <= L; start++) {
      if (!noEmpty(start, start + len)) continue;
      const left = j === 0
        ? fwd[start] === 1
        : start >= 1 && line[start - 1] !== FILLED && fwd[fbase + start - 1] === 1;
      if (!left) continue;
      const end = start + len;
      const right = j === k - 1
        ? bwd[k * W2 + end] === 1
        : end < L && line[end] !== FILLED && bwd[(j + 1) * W2 + end + 1] === 1;
      if (!right) continue;
      fillMark[start]++;
      fillMark[end]--;
    }
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += fillMark[c];
    const filled = run > 0;
    const empty = canEmpty[c] === 1;
    if (!filled && !empty) return false;
    out[c] = filled && empty ? UNKNOWN : filled ? FILLED : EMPTY;
  }
  return true;
}

/** The block lengths of one line of cells (FILLED runs). */
function lineClue(cells) {
  const out = [];
  let run = 0;
  for (const c of cells) {
    if (c === FILLED) run++;
    else if (run > 0) {
      out.push(run);
      run = 0;
    }
  }
  if (run > 0) out.push(run);
  return out;
}

/** Whether a grid with no unknown cell satisfies every row and column clue. */
function verify(puzzle, grid) {
  const { width: W, height: H, rows, cols } = puzzle;
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  for (let y = 0; y < H; y++) {
    if (!same(lineClue(grid.subarray(y * W, (y + 1) * W)), rows[y])) return false;
  }
  for (let x = 0; x < W; x++) {
    const col = new Array(H);
    for (let y = 0; y < H; y++) col[y] = grid[y * W + x];
    if (!same(lineClue(col), cols[x])) return false;
  }
  return true;
}

/**
 * Per-puzzle solver state: the grid, the shared line-solver scratch, the
 * work counter (line solves spent), dirty flags for the fixed-point loop,
 * and the row/column buffers the propagation loop reuses.
 */
function freshState(puzzle, scratch) {
  const { width: W, height: H } = puzzle;
  return {
    grid: new Int8Array(W * H),
    scratch,
    work: 0,
    rowDirty: new Uint8Array(H).fill(1),
    colDirty: new Uint8Array(W).fill(1),
    rowBuf: new Int8Array(W),
    rowOut: new Int8Array(W),
    colBuf: new Int8Array(H),
    colOut: new Int8Array(H),
  };
}

/**
 * Line solving to a fixed point on `st.grid` (changed in place), from the
 * dirty lines given. Returns 'solved' | 'stuck' | 'contradiction' | 'budget'.
 * A line with no unknown cells is skipped: it was already consistent when
 * its last cell was set, and only the dirty lines can have changed.
 */
function propagate(puzzle, st, budget) {
  const { width: W, height: H, rows, cols } = puzzle;
  const { grid, scratch: s } = st;
  const { rowDirty, colDirty, rowBuf, rowOut, colBuf, colOut } = st;
  for (let more = true; more; ) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unknown = 0;
      for (let x = 0; x < W; x++) {
        rowBuf[x] = grid[y * W + x];
        if (rowBuf[x] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++st.work > budget) return 'budget';
      if (!solveLine(rowBuf, rows[y], rowOut, s)) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (rowOut[x] !== rowBuf[x]) {
          grid[y * W + x] = rowOut[x];
          colDirty[x] = 1;
          more = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unknown = 0;
      for (let y = 0; y < H; y++) {
        colBuf[y] = grid[y * W + x];
        if (colBuf[y] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++st.work > budget) return 'budget';
      if (!solveLine(colBuf, cols[x], colOut, s)) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (colOut[y] !== colBuf[y]) {
          grid[y * W + x] = colOut[y];
          rowDirty[y] = 1;
          more = true;
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return verify(puzzle, grid) ? 'solved' : 'contradiction';
}

/**
 * Line solving with one cell set, on a copy of the grid: the trial grid and
 * its status. Only the changed cell's row and column can have changed, so
 * only those two lines start dirty.
 */
function trial(puzzle, st, cell, value, budget) {
  const { width: W, height: H } = puzzle;
  const g = st.grid.slice();
  g[cell] = value;
  const t = {
    grid: g,
    scratch: st.scratch,
    work: st.work,
    rowDirty: new Uint8Array(H),
    colDirty: new Uint8Array(W),
    rowBuf: new Int8Array(W),
    rowOut: new Int8Array(W),
    colBuf: new Int8Array(H),
    colOut: new Int8Array(H),
  };
  t.rowDirty[(cell / W) | 0] = 1;
  t.colDirty[cell % W] = 1;
  const status = propagate(puzzle, t, budget);
  st.work = t.work;
  return { status, grid: g };
}

/**
 * Probing on `st.grid` (changed in place): line solving, then every unknown
 * cell tried filled and empty. A value that contradicts is ruled out (the
 * other value is set, with the whole trial grid); the cells both trials
 * agree on are set; it goes on until a full pass moves nothing.
 */
function probe(puzzle, st, budget) {
  const grid = st.grid;
  let status = propagate(puzzle, st, budget);
  if (status !== 'stuck') return status;
  for (let moved = true; moved; ) {
    moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      const a = trial(puzzle, st, cell, FILLED, budget);
      if (st.work > budget) return 'budget';
      if (a.status === 'solved') {
        st.grid.set(a.grid);
        return 'solved';
      }
      const b = trial(puzzle, st, cell, EMPTY, budget);
      if (st.work > budget) return 'budget';
      if (b.status === 'solved' && a.status === 'contradiction') {
        st.grid.set(b.grid);
        return 'solved';
      }
      if (a.status === 'contradiction' && b.status === 'contradiction') return 'contradiction';
      let changed = false;
      if (a.status === 'contradiction') {
        st.grid.set(b.grid);
        changed = true;
      } else if (b.status === 'contradiction') {
        st.grid.set(a.grid);
        changed = true;
      } else {
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) {
            grid[i] = a.grid[i];
            changed = true;
          }
        }
        if (changed) {
          st.rowDirty.fill(1);
          st.colDirty.fill(1);
          status = propagate(puzzle, st, budget);
          if (status !== 'stuck') return status;
        }
      }
      if (changed) moved = true;
    }
  }
  return 'stuck';
}

/** The unknown cell to branch on: the first unknown cell of the line with the fewest unknown cells. */
function branchCell(puzzle, grid) {
  const { width: W, height: H } = puzzle;
  let best = -1;
  let bestCount = Infinity;
  for (let y = 0; y < H; y++) {
    let n = 0;
    let first = -1;
    for (let x = 0; x < W; x++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = first;
    }
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < H; y++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = first;
    }
  }
  return best;
}

/**
 * Depth-first search for one solution, within `budget` line solves.
 * Each node probes to a fixed point, then branches on the most constrained
 * line's first unknown cell, filled first. Returns the solved grid, or null
 * when the budget runs out or the tree is exhausted without a solution.
 */
function search(puzzle, budget) {
  const maxLine = Math.max(puzzle.width, puzzle.height);
  const maxBlocks = Math.max(
    ...puzzle.rows.map((r) => r.length),
    ...puzzle.cols.map((c) => c.length),
  );
  const st = freshState(puzzle, makeScratch(maxLine, maxBlocks));
  const visit = (grid) => {
    if (st.work > budget) return null;
    st.grid = grid;
    st.rowDirty.fill(1);
    st.colDirty.fill(1);
    const status = probe(puzzle, st, budget);
    if (status === 'budget') return null;
    if (status === 'contradiction') return null;
    if (status === 'solved') return st.grid;
    const cell = branchCell(puzzle, st.grid);
    if (cell < 0) return null;
    const base = st.grid.slice();
    for (const value of [FILLED, EMPTY]) {
      const g = base.slice();
      g[cell] = value;
      const found = visit(g);
      if (found) return found;
      if (st.work > budget) return null;
    }
    return null;
  };
  const solution = visit(new Int8Array(puzzle.width * puzzle.height));
  return { solution, work: st.work };
}

/**
 * Work budget, counted in line solves, never the clock: the two executions
 * of the grader must write the same bytes, so the search is cut off by work,
 * not by time. The whole set shares one global budget; each puzzle also has
 * a per-puzzle cap by size so one hard puzzle cannot eat the whole run.
 * Small and medium puzzles need far less than their caps (the practice set's
 * six smallest need about 86,000 line solves between them), leaving the rest
 * for the four large ones. The global budget is sized so the whole run stays
 * near a quarter of the 60-second wall even if the final draw runs slower:
 * grade-local measured 20 s at 700,000, so 500,000 leaves real headroom.
 */
const WORK_TOTAL = 500000;

function capFor(puzzle) {
  const side = Math.max(puzzle.width, puzzle.height);
  if (side <= 30) return 150000;
  if (side <= 50) return 300000;
  return 250000;
}

/** Render a grid as the checker's solution text: '#' filled, '.' anything else. */
function gridText(puzzle, grid) {
  const { width: W, height: H } = puzzle;
  const lines = [];
  for (let y = 0; y < H; y++) {
    let row = '';
    for (let x = 0; x < W; x++) row += grid[y * W + x] === FILLED ? '#' : '.';
    lines.push(row);
  }
  return lines.join('\n') + '\n';
}

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

let workUsed = 0;
for (const id of readdirSync(INPUT).sort()) {
  const puzzlePath = join(INPUT, id, 'puzzle.txt');
  if (!existsSync(puzzlePath)) continue;
  const puzzle = readPuzzle(readFileSync(puzzlePath, 'utf8'));
  const budget = Math.min(capFor(puzzle), WORK_TOTAL - workUsed);
  let grid = null;
  if (budget > 0) {
    const { solution, work } = search(puzzle, budget);
    workUsed += work;
    grid = solution;
  }
  // No solution in budget: answer with the line-solved partial grid
  // (unknowns empty). It is still a valid-format answer, so the instance
  // stays answered. The fallback pass costs only one propagation.
  if (!grid) {
    const maxLine = Math.max(puzzle.width, puzzle.height);
    const maxBlocks = Math.max(
      ...puzzle.rows.map((r) => r.length),
      ...puzzle.cols.map((c) => c.length),
    );
    const st = freshState(puzzle, makeScratch(maxLine, maxBlocks));
    propagate(puzzle, st, 100000);
    workUsed += st.work;
    grid = st.grid;
  }
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'solution.txt'), gridText(puzzle, grid));
}
