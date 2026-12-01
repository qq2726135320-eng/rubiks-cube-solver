// Rubik's Cube solver for make.fun's rubiks-cube-solver-01-run-20261129.
// Kociemba two-phase algorithm, written from scratch for this entry.
// Input:  /input/<id>/cube.txt (or $MAKEFUN_INPUT_DIR) — 54-letter facelet string.
// Output: /output/<id>/solution.txt (or $MAKEFUN_OUTPUT_DIR) — moves in half-turn metric.
// The whole set (10 cubes) shares one wall budget of 60 s, so the search is
// budgeted by node count, never by the clock: the same input always yields the
// same output, which the grader's two executions require.
//
// v2: the search tracks coordinates only (twist/flip/slice + corner/edge
// permutations, advanced by flat move tables) and never mutates a cube:
// Cube.apply/undo used to dominate every node with modulo arithmetic, yet the
// cube state is only ever read at G1 states. Move tables are flat typed
// arrays and the per-node move ordering is a counting sort. Search order,
// budgets and heuristics are unchanged, so the solutions are identical to v1
// — only the wall time drops.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- cube model
// Faces in Kociemba order. Corners URF UFL ULB UBR DFR DLF DBL DRB (0..7).
// Edges UR UF UL UB DR DF DL DB FR FL BL BR (0..11).
const FACES = 'URFDLB';

// The six quarter-turn face moves, as cubie permutations and orientation deltas.
// cp[to] / ep[to] name which cubie moves into slot `to`; co/eo the twist it gains.
// This is the cube's definition (the standard Kociemba move table).
const BASIC_CP: number[][] = [
  [3, 0, 1, 2, 4, 5, 6, 7], // U
  [4, 1, 2, 0, 7, 5, 6, 3], // R
  [1, 5, 2, 3, 0, 4, 6, 7], // F
  [0, 1, 2, 3, 5, 6, 7, 4], // D
  [0, 2, 6, 3, 4, 1, 5, 7], // L
  [0, 1, 3, 7, 4, 5, 2, 6], // B
];
const BASIC_CO: number[][] = [
  [0, 0, 0, 0, 0, 0, 0, 0],
  [2, 0, 0, 1, 1, 0, 0, 2],
  [1, 2, 0, 0, 2, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 0, 0, 2, 1, 0],
  [0, 0, 1, 2, 0, 0, 2, 1],
];
const BASIC_EP: number[][] = [
  [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], // U
  [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], // R
  [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], // F
  [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], // D
  [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], // L
  [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], // B
];
const BASIC_EO: number[][] = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1],
];

// The 18 moves: move m = face * 3 + power, power 0 quarter, 1 half, 2 counter.
// Tables are composed from the six basic turns at startup.
const CP18: number[][] = [];
const CO18: number[][] = [];
const EP18: number[][] = [];
const EO18: number[][] = [];
{
  const idC = { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
  const mul = (a: typeof idC, b: typeof idC) => {
    const cp = new Array<number>(8);
    const co = new Array<number>(8);
    const ep = new Array<number>(12);
    const eo = new Array<number>(12);
    for (let to = 0; to < 8; to++) { cp[to] = a.cp[b.cp[to]]; co[to] = (a.co[b.cp[to]] + b.co[to]) % 3; }
    for (let to = 0; to < 12; to++) { ep[to] = a.ep[b.ep[to]]; eo[to] = (a.eo[b.ep[to]] + b.eo[to]) % 2; }
    return { cp, co, ep, eo };
  };
  for (let f = 0; f < 6; f++) {
    const basic = { cp: BASIC_CP[f], co: BASIC_CO[f], ep: BASIC_EP[f], eo: BASIC_EO[f] };
    let cur = { cp: idC.cp.slice(), co: idC.co.slice(), ep: idC.ep.slice(), eo: idC.eo.slice() };
    for (let p = 0; p < 3; p++) {
      cur = mul(cur, basic);
      CP18.push(cur.cp.slice());
      CO18.push(cur.co.slice());
      EP18.push(cur.ep.slice());
      EO18.push(cur.eo.slice());
    }
  }
}

const MOVE_NAME = (m: number): string => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// A cube in cubie form. The search never mutates one (it tracks coordinates
// only); a Cube is used solely to parse the input and read the start coords.
class Cube {
  cp: number[] = [0, 1, 2, 3, 4, 5, 6, 7];
  co: number[] = [0, 0, 0, 0, 0, 0, 0, 0];
  ep: number[] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  eo: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  isSolved(): boolean {
    for (let i = 0; i < 8; i++) if (this.cp[i] !== i || this.co[i] !== 0) return false;
    for (let i = 0; i < 12; i++) if (this.ep[i] !== i || this.eo[i] !== 0) return false;
    return true;
  }
}

// Facelet positions (index into the 54-letter string) of each cubie, from the net:
// U1..U9, R1..R9, F1..F9, D1..D9, L1..L9, B1..B9, row by row as seen from outside.
const F = (face: string, n: number): number => 9 * FACES.indexOf(face) + n - 1;
const CORNER_FACELET: number[][] = [
  [F('U', 9), F('R', 1), F('F', 3)], [F('U', 7), F('F', 1), F('L', 3)],
  [F('U', 1), F('L', 1), F('B', 3)], [F('U', 3), F('B', 1), F('R', 3)],
  [F('D', 3), F('F', 9), F('R', 7)], [F('D', 1), F('L', 9), F('F', 7)],
  [F('D', 7), F('B', 9), F('L', 7)], [F('D', 9), F('R', 9), F('B', 7)],
];
const EDGE_FACELET: number[][] = [
  [F('U', 6), F('R', 2)], [F('U', 8), F('F', 2)], [F('U', 4), F('L', 2)], [F('U', 2), F('B', 2)],
  [F('D', 6), F('R', 8)], [F('D', 2), F('F', 8)], [F('D', 4), F('L', 8)], [F('D', 8), F('B', 8)],
  [F('F', 6), F('R', 4)], [F('F', 4), F('L', 6)], [F('B', 6), F('L', 4)], [F('B', 4), F('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

/** Parse a 54-letter facelet string into a Cube, or null when it names no cube. */
function fromFacelets(s: string): Cube | null {
  if (!/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = new Cube();
  const seenC = new Set<number>();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    c.cp[i] = j;
    c.co[i] = ori;
  }
  const seenE = new Set<number>();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) { j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    c.ep[i] = j;
    c.eo[i] = o;
  }
  return c;
}

// ---------------------------------------------------------------- coordinates
// Phase 1: twist (3^7 = 2187), flip (2^11 = 2048), slice (C(12,4) = 495).
// Phase 2: corner permutation (8! = 40320), UD-edge permutation (8! = 40320),
// middle-edge permutation (4! = 24).
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const BINOM: number[][] = [];
for (let n = 0; n <= 12; n++) {
  BINOM.push([]);
  for (let k = 0; k <= 4; k++) BINOM[n][k] = k > n ? 0 : k === 0 || k === n ? 1 : BINOM[n - 1][k - 1] + BINOM[n - 1][k];
}

function twistOf(co: number[]): number {
  let t = 0;
  for (let i = 6; i >= 0; i--) t = t * 3 + co[i];
  return t;
}
function twistDecode(t: number, co: number[]): void {
  let s = 0;
  for (let i = 0; i < 7; i++) { co[i] = t % 3; s += co[i]; t = (t / 3) | 0; }
  co[7] = (3 - (s % 3)) % 3;
}
function flipOf(eo: number[]): number {
  let f = 0;
  for (let i = 10; i >= 0; i--) f = f * 2 + eo[i];
  return f;
}
function flipDecode(f: number, eo: number[]): void {
  let s = 0;
  for (let i = 0; i < 11; i++) { eo[i] = f % 2; s += eo[i]; f = (f / 2) | 0; }
  eo[11] = s % 2;
}
function sliceCoordFromPositions(q: number[]): number {
  // q is the sorted list of the 4 slots holding middle edges. Positions are
  // counted from the end so the solved state (middle edges at 8,9,10,11) is 0.
  const r0 = 11 - q[3], r1 = 11 - q[2], r2 = 11 - q[1], r3 = 11 - q[0];
  return BINOM[r0][1] + BINOM[r1][2] + BINOM[r2][3] + BINOM[r3][4];
}
function sliceOf(ep: number[]): number {
  const q: number[] = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) q.push(i);
  return sliceCoordFromPositions(q);
}
function sliceDecode(s: number, pos: number[]): void {
  let r = s;
  const rr = [0, 0, 0, 0];
  for (let k = 4; k >= 1; k--) {
    let n = k - 1;
    while (BINOM[n + 1][k] <= r) n++;
    rr[k - 1] = n;
    r -= BINOM[n][k];
  }
  pos[0] = 11 - rr[3]; pos[1] = 11 - rr[2]; pos[2] = 11 - rr[1]; pos[3] = 11 - rr[0];
}
function permRank(p: number[], n: number): number {
  let r = 0;
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) c++;
    r += c * FACT[n - 1 - i];
  }
  return r;
}
function permUnrank(r: number, n: number, p: number[]): void {
  const pool: number[] = [];
  for (let i = 0; i < n; i++) pool.push(i);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const idx = (r / f) | 0;
    r -= idx * f;
    p[i] = pool.splice(idx, 1)[0];
  }
}
function cpermOf(cp: number[]): number { return permRank(cp, 8); }
function epermUDOf(ep: number[]): number { return permRank(ep.slice(0, 8), 8); }
function mpermOf(ep: number[]): number {
  const p = [ep[8] - 8, ep[9] - 8, ep[10] - 8, ep[11] - 8];
  return permRank(p, 4);
}

// Coordinate move tables, built analytically at startup. Flat typed arrays:
// index = state * 18 + move, so a child coordinate is a single load.
const TWIST_MOVE = new Uint16Array(2187 * 18);
const FLIP_MOVE = new Uint16Array(2048 * 18);
const SLICE_MOVE = new Uint16Array(495 * 18);
{
  const co = new Array<number>(8);
  const eo = new Array<number>(12);
  const pos = new Array<number>(4);
  const nc = new Array<number>(8);
  const ne = new Array<number>(12);
  const mask = new Array<boolean>(12);
  const newMask = new Array<boolean>(12);
  for (let t = 0; t < 2187; t++) {
    twistDecode(t, co);
    for (let m = 0; m < 18; m++) {
      for (let to = 0; to < 8; to++) nc[to] = (co[CP18[m][to]] + CO18[m][to]) % 3;
      TWIST_MOVE[t * 18 + m] = twistOf(nc);
    }
  }
  for (let f = 0; f < 2048; f++) {
    flipDecode(f, eo);
    for (let m = 0; m < 18; m++) {
      for (let to = 0; to < 12; to++) ne[to] = (eo[EP18[m][to]] + EO18[m][to]) % 2;
      FLIP_MOVE[f * 18 + m] = flipOf(ne);
    }
  }
  for (let s = 0; s < 495; s++) {
    sliceDecode(s, pos);
    for (let i = 0; i < 12; i++) mask[i] = false;
    for (const p of pos) mask[p] = true;
    for (let m = 0; m < 18; m++) {
      for (let to = 0; to < 12; to++) newMask[to] = mask[EP18[m][to]];
      const q: number[] = [];
      for (let i = 0; i < 12; i++) if (newMask[i]) q.push(i);
      SLICE_MOVE[s * 18 + m] = sliceCoordFromPositions(q);
    }
  }
}

// Phase 2 moves: U U2 U' D D2 D' R2 L2 F2 B2 (indices into the 18 moves).
const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];
// Inverse of each of the 18 moves (quarter <-> counter, half = itself).
const INV18 = [2, 1, 0, 5, 4, 3, 8, 7, 6, 11, 10, 9, 14, 13, 12, 17, 16, 15];

// 18-move corner-permutation table, flat: index = state * 18 + move. Corner
// permutation is closed under all 18 moves, so one table covers it. Built
// from the six quarter turns (unrank/apply/rank), then composed: half =
// quarter twice, counter = half then quarter.
const CPERM18 = new Uint16Array(40320 * 18);
{
  const cp = new Array<number>(8);
  const nc = new Array<number>(8);
  for (let f = 0; f < 6; f++) {
    const q = f * 3;
    for (let v = 0; v < 40320; v++) {
      permUnrank(v, 8, cp);
      for (let to = 0; to < 8; to++) nc[to] = cp[CP18[q][to]];
      CPERM18[v * 18 + q] = permRank(nc, 8);
    }
    for (let v = 0; v < 40320; v++) {
      const qv = CPERM18[v * 18 + q];
      CPERM18[v * 18 + q + 1] = CPERM18[qv * 18 + q];
      CPERM18[v * 18 + q + 2] = CPERM18[CPERM18[v * 18 + q + 1] * 18 + q];
    }
  }
}

// Edge-permutation tables for phase 2 only, flat: index = state * 10 + phase-2
// move index. The UD/middle split is preserved by phase-2 moves alone, so
// these tables cover just the 10 phase-2 moves.
const EPERM_P2 = new Uint16Array(40320 * 10);
const MPERM_P2 = new Uint8Array(24 * 10);
{
  const ep = new Array<number>(8);
  const mp = new Array<number>(4);
  for (let v = 0; v < 40320; v++) {
    permUnrank(v, 8, ep);
    for (let i = 0; i < 10; i++) {
      const m = P2_MOVES[i];
      const ne = new Array<number>(8);
      for (let to = 0; to < 8; to++) ne[to] = ep[EP18[m][to]];
      EPERM_P2[v * 10 + i] = permRank(ne, 8);
    }
  }
  for (let v = 0; v < 24; v++) {
    permUnrank(v, 4, mp);
    for (let i = 0; i < 10; i++) {
      const m = P2_MOVES[i];
      const nm = new Array<number>(4);
      for (let to = 0; to < 4; to++) nm[to] = mp[EP18[m][8 + to] - 8];
      MPERM_P2[v * 10 + i] = permRank(nm, 4);
    }
  }
}

// The edge permutation, the one piece of cube state the search still carries
// as an array: its (UD, middle) split is not closed under quarter turns, so
// no coordinate table covers it in phase 1. Mutated in place by applyEp;
// every apply is undone with the inverse move before the frame returns.
const EP = new Array<number>(12);
// Edge cycles per move, for in-place applyEp. Layout per move (8 bytes):
// [n1, s0, s1, s2, s3, n2, t0, t1] — cycle 1 has n1 slots (a 4-cycle for
// quarter/counter turns, a 2-cycle for half turns), cycle 2 (half turns
// only) has n2 = 2 slots. Slots list values in movement order: the value at
// one slot moves to the next slot in the cycle.
const EP_CYC = new Int8Array(18 * 8);
{
  for (let m = 0; m < 18; m++) {
    const p = EP18[m];
    // new[to] = old[p[to]]: the value at slot s moves to pinv[s].
    const pinv = new Array<number>(12);
    for (let to = 0; to < 12; to++) pinv[p[to]] = to;
    const seen = new Array<boolean>(12).fill(false);
    const o = m * 8;
    let ncyc = 0;
    for (let s = 0; s < 12; s++) {
      if (seen[s] || pinv[s] === s) { seen[s] = true; continue; }
      const cyc: number[] = [];
      let cur = s;
      while (!seen[cur]) { seen[cur] = true; cyc.push(cur); cur = pinv[cur]; }
      if (cyc.length < 2) continue;
      if (ncyc === 0) {
        EP_CYC[o] = cyc.length;
        for (let i = 0; i < cyc.length; i++) EP_CYC[o + 1 + i] = cyc[i];
      } else {
        EP_CYC[o + 5] = cyc.length;
        for (let i = 0; i < cyc.length; i++) EP_CYC[o + 6 + i] = cyc[i];
      }
      ncyc++;
    }
  }
}
function applyEp(m: number): void {
  const o = m * 8;
  const n1 = EP_CYC[o];
  let tmp = EP[EP_CYC[o + n1]];
  for (let i = n1; i >= 2; i--) EP[EP_CYC[o + i]] = EP[EP_CYC[o + i - 1]];
  EP[EP_CYC[o + 1]] = tmp;
  const n2 = EP_CYC[o + 5];
  if (n2) {
    tmp = EP[EP_CYC[o + 5 + n2]];
    for (let i = n2; i >= 2; i--) EP[EP_CYC[o + 5 + i]] = EP[EP_CYC[o + 5 + i - 1]];
    EP[EP_CYC[o + 6]] = tmp;
  }
}

// Pruning tables: BFS distances from solved, one per coordinate.
// flat is a flat move table with the given stride; moves lists the move
// indices (into that table) the BFS may use.
function bfsPrune(size: number, moves: number[], flat: Uint16Array | Uint8Array, stride: number): Int8Array {
  const prun = new Int8Array(size).fill(-1);
  prun[0] = 0;
  const queue = new Int32Array(size);
  let head = 0, tail = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const cur = queue[head++];
    const d = prun[cur];
    for (let i = 0; i < moves.length; i++) {
      const nxt = flat[cur * stride + moves[i]];
      if (prun[nxt] < 0) { prun[nxt] = d + 1; queue[tail++] = nxt; }
    }
  }
  return prun;
}
const ALL18 = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
const P2_IDX = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]; // indices into P2_MOVES
const CPERM_PRUN = bfsPrune(40320, P2_MOVES, CPERM18, 18);
const EPERM_PRUN = bfsPrune(40320, P2_IDX, EPERM_P2, 10);
const MPERM_PRUN = bfsPrune(24, P2_IDX, MPERM_P2, 10);

// Combined phase-1 pruning tables: (twist, slice) and (flip, slice) joint
// distances. Index = coord * 495 + slice. Far stronger than the separate
// tables, because the joint distance is often strictly larger than the max
// of the individual ones.
function buildCombinedPrune(moveA: Uint16Array, sizeA: number): Int8Array {
  const size = sizeA * 495;
  const prun = new Int8Array(size).fill(-1);
  const queue = new Int32Array(size);
  let head = 0, tail = 0;
  prun[0] = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const i = queue[head++];
    const d = prun[i];
    const a = (i / 495) | 0;
    const s = i % 495;
    for (let m = 0; m < 18; m++) {
      const j = moveA[a * 18 + m] * 495 + SLICE_MOVE[s * 18 + m];
      if (prun[j] < 0) { prun[j] = d + 1; queue[tail++] = j; }
    }
  }
  return prun;
}
const SLICE_TWIST_PRUN = buildCombinedPrune(TWIST_MOVE, 2187);
const SLICE_FLIP_PRUN = buildCombinedPrune(FLIP_MOVE, 2048);
function phase1Heuristic(twist: number, flip: number, slice: number): number {
  const a = SLICE_TWIST_PRUN[twist * 495 + slice];
  const b = SLICE_FLIP_PRUN[flip * 495 + slice];
  return a > b ? a : b;
}

// ------------------------------------------------------------------- search
// IDA* over the two phases. All budgets are node counts, never wall time, so
// the same input always produces the same output. Phase 1 tracks twist, flip,
// slice and the corner permutation as coordinates, plus the edge permutation
// in the shared EP array; phase 2 tracks the three G1 coordinates. No cube
// is mutated anywhere in the search.
let nodeCount = 0;
let nodeLimit = 0;
let aborted = false;
let dbgP1 = 0;
let dbgP2 = 0;
let dbgG1 = 0;
// Per phase-2 call node cap: a single G1 state must not eat the whole budget.
// A good G1 state solves in a few thousand nodes; a bad one is abandoned and
// the search moves on to the next G1 state.
let p2NodeCount = 0;
let p2NodeLimit = 50000;
let p2Aborted = false;
// Scratch arrays for heuristics and move order, one row per recursion depth
// (max depth 24). Only the heuristic is stored per move; child coordinates
// are recomputed from the tables when a move is actually tried (about 3
// moves per node, not all 18).
const P1_HA: number[][] = [];
const P1_ORD: number[][] = [];
const P1_CNT: Int32Array[] = [];
const P2_HA: number[][] = [];
const P2_ORD: number[][] = [];
const P2_CNT: Int32Array[] = [];
for (let d = 0; d <= 24; d++) {
  P1_HA.push(new Array<number>(18));
  P1_ORD.push(new Array<number>(18));
  P1_CNT.push(new Int32Array(14));
  P2_HA.push(new Array<number>(10));
  P2_ORD.push(new Array<number>(10));
  P2_CNT.push(new Int32Array(14));
}
// Face of each of the 18 moves (move = face * 3 + power).
const FACE_OF_MOVE = [0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5];

// Stable counting sort of move indices by heuristic (0..13; 99 = disallowed).
// Returns the number of sortable moves; ord[0..n) holds their indices in
// ascending heuristic order, ties in move order — the same order the old
// bucket scan tried them in, without its repeated full scans.
function sortByHeuristic(ha: number[], ord: number[], cnt: Int32Array, n: number): number {
  cnt.fill(0);
  for (let m = 0; m < n; m++) { const v = ha[m]; if (v <= 13) cnt[v]++; }
  let sum = 0;
  for (let v = 0; v <= 13; v++) { const c = cnt[v]; cnt[v] = sum; sum += c; }
  for (let m = 0; m < n; m++) { const v = ha[m]; if (v <= 13) ord[cnt[v]++] = m; }
  return sum;
}

function searchPhase2(cp: number, ep: number, mp: number, depth: number, maxDepth: number, lastFace: number, h: number, path: number[]): boolean {
  if (aborted || p2Aborted) return false;
  if (cp === 0 && ep === 0 && mp === 0) return true;
  if (depth === maxDepth) return false;
  if (depth + h > maxDepth) return false;
  const rem = maxDepth - depth - 1;
  const ha = P2_HA[depth], ord = P2_ORD[depth];
  for (let i = 0; i < 10; i++) {
    const m = P2_MOVES[i];
    const face = FACE_OF_MOVE[m];
    if (face === lastFace || (lastFace >= 3 && face === lastFace - 3)) { ha[i] = 99; continue; }
    const nc = CPERM18[cp * 18 + m];
    const ne = EPERM_P2[ep * 10 + i];
    const nm = MPERM_P2[mp * 10 + i];
    const a = CPERM_PRUN[nc], b = EPERM_PRUN[ne], c = MPERM_PRUN[nm];
    ha[i] = a > b ? (a > c ? a : c) : (b > c ? b : c);
  }
  // Try moves in order of increasing resulting heuristic.
  const nOrd = sortByHeuristic(ha, ord, P2_CNT[depth], 10);
  for (let oi = 0; oi < nOrd; oi++) {
    const i = ord[oi];
    const hv = ha[i];
    if (hv > rem) break;
    const m = P2_MOVES[i];
    nodeCount++;
    dbgP2++;
    p2NodeCount++;
    if (nodeCount > nodeLimit) { aborted = true; return false; }
    if (p2NodeCount > p2NodeLimit) { p2Aborted = true; return false; }
    path.push(m);
    if (searchPhase2(CPERM18[cp * 18 + m], EPERM_P2[ep * 10 + i], MPERM_P2[mp * 10 + i], depth + 1, maxDepth, FACE_OF_MOVE[m], hv, path)) return true;
    path.pop();
    if (aborted || p2Aborted) return false;
  }
  return false;
}

function searchPhase1(twist: number, flip: number, slice: number, cp: number, depth: number, maxP1: number, maxTotal: number, lastFace: number, h: number, path: number[]): boolean {
  if (aborted) return false;
  if (twist === 0 && flip === 0 && slice === 0) {
    dbgG1++;
    if (depth === maxP1) {
      // Deepest allowed phase-1 depth: try phase 2 from here.
      const epc = epermUDOf(EP);
      const mpc = mpermOf(EP);
      const h2 = Math.max(CPERM_PRUN[cp], EPERM_PRUN[epc], MPERM_PRUN[mpc]);
      p2NodeCount = 0;
      p2Aborted = false;
      if (searchPhase2(cp, epc, mpc, 0, maxTotal - depth, -1, h2, path)) return true;
      if (aborted) return false;
      return false;
    }
    // G1 reached before the phase-1 depth limit: phase 2 for this state was
    // already tried in the iteration where maxP1 == depth. Go deeper.
  }
  if (depth === maxP1) return false;
  if (depth + h > maxP1) return false;
  const rem = maxP1 - depth - 1;
  const ha = P1_HA[depth], ord = P1_ORD[depth];
  for (let m = 0; m < 18; m++) {
    const face = FACE_OF_MOVE[m];
    if (face === lastFace || (lastFace >= 3 && face === lastFace - 3)) { ha[m] = 99; continue; }
    const nt = TWIST_MOVE[twist * 18 + m];
    const nf = FLIP_MOVE[flip * 18 + m];
    const ns = SLICE_MOVE[slice * 18 + m];
    const a = SLICE_TWIST_PRUN[nt * 495 + ns];
    const b = SLICE_FLIP_PRUN[nf * 495 + ns];
    ha[m] = a > b ? a : b;
  }
  // Try moves in order of increasing resulting heuristic.
  const nOrd = sortByHeuristic(ha, ord, P1_CNT[depth], 18);
  for (let oi = 0; oi < nOrd; oi++) {
    const m = ord[oi];
    const hv = ha[m];
    if (hv > rem) break;
    nodeCount++;
    dbgP1++;
    if (nodeCount > nodeLimit) { aborted = true; return false; }
    applyEp(m);
    path.push(m);
    if (searchPhase1(TWIST_MOVE[twist * 18 + m], FLIP_MOVE[flip * 18 + m], SLICE_MOVE[slice * 18 + m], CPERM18[cp * 18 + m], depth + 1, maxP1, maxTotal, FACE_OF_MOVE[m], hv, path)) return true;
    path.pop();
    applyEp(INV18[m]);
    if (aborted) return false;
  }
  return false;
}

interface Attempt { solution: number[] | null; nodes: number; aborted: boolean; }

function attempt(cube: Cube, maxDepth: number, maxP1: number, cap: number): Attempt {
  nodeCount = 0;
  nodeLimit = cap;
  aborted = false;
  dbgP1 = 0; dbgP2 = 0; dbgG1 = 0;
  const tw0 = twistOf(cube.co), fl0 = flipOf(cube.eo), sl0 = sliceOf(cube.ep);
  const cp0 = cpermOf(cube.cp);
  for (let i = 0; i < 12; i++) EP[i] = cube.ep[i];
  const h0 = phase1Heuristic(tw0, fl0, sl0);
  // Iterative deepening on the phase-1 depth: shallow G1 states are reached
  // fast, and each G1 state gets exactly one phase-2 try (when its depth
  // equals the current limit).
  const p1Max = Math.min(maxP1, maxDepth);
  for (let p1 = h0; p1 <= p1Max; p1++) {
    const path: number[] = [];
    const ok = searchPhase1(tw0, fl0, sl0, cp0, 0, p1, maxDepth, -1, h0, path);
    if (ok) return { solution: path.slice(), nodes: nodeCount, aborted: false };
    if (aborted) break;
  }
  if (process.env.SOLVER_DEBUG) console.error(`attempt d${maxDepth}/p${maxP1}: nodes=${nodeCount} p1=${dbgP1} p2=${dbgP2} g1=${dbgG1} aborted=${aborted}`);
  return { solution: null, nodes: nodeCount, aborted };
}

/** Solve one cube within a node budget. Returns the best move list and nodes used. */
function solveCube(cube: Cube, budget: number): { moves: number[] | null; nodes: number } {
  if (cube.isSolved()) return { moves: [], nodes: 0 };
  let spent = 0;
  let best: number[] | null = null;
  let bestLen = Infinity;
  // Phase A: try depth 20 first (cheap and already beats the baseline's
  // 21-22 moves). Only go deeper if 20 fails.
  let r = attempt(cube, 20, 12, Math.min(1000000, budget));
  spent += r.nodes;
  if (r.solution) { best = r.solution; bestLen = r.solution.length; }
  else {
    r = attempt(cube, 21, 12, Math.min(Math.max(0, budget - spent), 2000000));
    spent += r.nodes;
    if (r.solution) { best = r.solution; bestLen = r.solution.length; }
    else {
      r = attempt(cube, 22, 12, Math.min(Math.max(0, budget - spent), 3000000));
      spent += r.nodes;
      if (r.solution) { best = r.solution; bestLen = r.solution.length; }
      else {
        // Last resort: deeper total, longer phase 1.
        r = attempt(cube, 24, 14, Math.min(Math.max(0, budget - spent), 4000000));
        spent += r.nodes;
        if (r.solution) { best = r.solution; bestLen = r.solution.length; }
        else return { moves: null, nodes: spent };
      }
    }
  }
  // Phase B: shorten, one depth at a time, while budget remains.
  for (let d = bestLen - 1; d >= 17 && spent < budget; d--) {
    const cap = Math.min(budget - spent, 1000000);
    r = attempt(cube, d, Math.min(12, d), cap);
    spent += r.nodes;
    if (r.solution) { best = r.solution; bestLen = r.solution.length; }
    else break; // proved optimal at bestLen, or cap hit: deeper is no easier.
  }
  return { moves: best, nodes: spent };
}

// -------------------------------------------------------------------- driver
const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
// Total node budget for the whole set of 10 cubes; calibrated to land well
// inside the 60 s wall budget (about a third of it) on a 1-CPU grader.
const TOTAL_BUDGET = 20000000;

function main(): void {
  const ids = readdirSync(INPUT).sort();
  let remaining = TOTAL_BUDGET;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const text = readFileSync(join(INPUT, id, 'cube.txt'), 'utf8').trim();
    const cube = fromFacelets(text);
    const perCube = Math.max(100000, Math.floor(remaining / (ids.length - i)));
    let moves: number[] | null = null;
    let used = 0;
    if (cube) {
      const res = solveCube(cube, perCube);
      moves = res.moves;
      used = res.nodes;
    }
    remaining -= used;
    mkdirSync(join(OUTPUT, id), { recursive: true });
    writeFileSync(join(OUTPUT, id, 'solution.txt'), moves ? moves.map(MOVE_NAME).join(' ') + '\n' : '\n');
  }
}

main();
