// sonnet-5-5 v2. Same exports as the starter (Observation, Turn, Match, decide); no imports, no I/O.
//
// v1 fought adjacent and stood still next to walls. v2 plays the simultaneous-move tick explicitly:
//  - what the enemy can do this tick (stay, step if its move is ready, dash if its dash is up; ranged if its
//    cooldown is up, repulsor from any tile it can reach next to where we stand now) is enumerated and weighted;
//  - each of our options (stay, every step, every dash) is scored by the damage that model deals to the tile we end
//    on (shots aimed at where we stand now, repulsor rings, slams), by what is already in flight, and by the
//    exposure on the next tick when a step leaves our move on cooldown;
//  - our own attack is chosen from the tile we end on, and a shot is fired only when the enemy cannot step off its
//    line (move on cooldown, stunned, recovering) or has shown it does not;
//  - pads, the zone and a preferred range are small terms on top.
// The three shipped maps are known; the map is told from the steps the engine offers, and walls are learned as
// a fallback when none matches.

type Dir = "N" | "NE" | "E" | "SE" | "S" | "SW" | "W" | "NW";
type Pos = [number, number];

export interface Observation {
  tick: number;
  self: { pos: Pos; hp: number; max_hp: number; state: string; cooldowns: Record<string, number> };
  enemies: { pos: Pos; dash_cooldown: number; slow_ticks_left: number }[];
  moves: { dir: Dir; tile: Pos }[];
  dashes: { dir: Dir; tile: Pos }[];
  danger: { tile: Pos; tick: number }[];
  pickups: { pos: Pos; kind: string; ready_in: number }[];
  zone: { center: Pos; radius: number; next_radius: number | null; shrinks_in: number | null };
}

interface Rules {
  attacks: { frostburst: { range: number } };
  pickups?: { health?: { amount: number } };
}

export interface Turn {
  move?: Dir;
  dash?: Dir;
  attack?: { name: string; target?: Pos };
}

export interface Match {
  id: string;
  rules: Rules;
}

/** Extra fields the engine sends that the exported Observation type does not list. */
interface Extra {
  self?: { id?: number; buffs?: Record<string, number> };
  enemies?: { id?: number; hp?: number; state?: string; state_ticks_left?: number; buffs?: Record<string, number> }[];
  events?: { kind: string; fighter?: number; attack?: string; target?: Pos }[];
  areas?: { owner?: number; ticks_left?: number; tiles?: Pos[]; slow?: number }[];
}

// ---------------------------------------------------------------------------------------------- constants

const RANGED_CD = 6;
const REPULSOR_CD = 12;
const FROST_CD = 14;
const RANGED_DMG = 12;
const REPULSOR_DMG = 5;
const SLAM_DMG = 10;
const FROST_DMG = 14;
const NOISE = 0.8;
/** Worth, in hit points, of the hit that ends the match. */
const KILL_BONUS = 40;

const DELTA: Record<Dir, Pos> = {
  N: [0, -1], NE: [1, -1], E: [1, 0], SE: [1, 1], S: [0, 1], SW: [-1, 1], W: [-1, 0], NW: [-1, -1],
};
const DIRS = Object.keys(DELTA) as Dir[];

const dist = (a: Pos, b: Pos) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]));
const same = (a: Pos, b: Pos) => a[0] === b[0] && a[1] === b[1];
const key = (p: Pos) => `${p[0]},${p[1]}`;
const add = (p: Pos, d: Pos): Pos => [p[0] + d[0], p[1] + d[1]];

// The shipped maps (arena-21 has no interior walls; columns-21 and pillars-21 as in the simulator).
const MAP_ROWS: string[][] = [
  Array.from({ length: 21 }, () => ".".repeat(21)),
  [
    ".....................", ".......#.....#.......", ".....................", ".....................",
    "....#..#..#..#..#....", ".....................", ".....................", ".#..#..#..#..#..#..#.",
    ".....................", ".....................", ".......#..#..#.......", ".....................",
    ".....................", ".#..#..#..#..#..#..#.", ".....................", ".....................",
    "....#..#..#..#..#....", ".....................", ".....................", ".......#.....#.......",
    ".....................",
  ],
  [
    ".....................", ".....................", ".....................", ".....................",
    "..........#..........", "..........#..........", "......##.....##......", "......#.......#......",
    ".....................", ".....................", "..........#..........", ".....................",
    ".....................", "......#.......#......", "......##.....##......", "..........#..........",
    "..........#..........", ".....................", ".....................", ".....................",
    ".....................",
  ],
];
const PADS: { pos: Pos; kind: "health" | "power" }[] = [
  { pos: [10, 2], kind: "health" },
  { pos: [10, 18], kind: "health" },
  { pos: [10, 8], kind: "power" },
  { pos: [10, 12], kind: "power" },
];

// ---------------------------------------------------------------------------------------------- memory

interface Memory {
  rng: () => number;
  /** Shipped maps still consistent with every step list seen; empty means learn walls instead. */
  cand: number[];
  learned: Set<string>;
  lastTick: number;
  prevEnemy: Pos | null;
  prevMe: Pos | null;
  /** Tick on which the enemy was last seen to step, and whether it was slowed then. */
  enemyStepTick: number;
  enemyStepSlow: boolean;
  prevEnemySlow: number;
  enemyRangedAt: number;
  enemyRepulsorAt: number;
  enemyFrostAt: number;
  /** How the enemy behaves, learned: ticks with its move ready, and ticks on which it then stepped / dashed. */
  readyTicks: number;
  stepTicks: number;
  rushOpp: number;
  rushDone: number;
  lastRushTick: number;
  /** Our own shot waiting for a window. */
  readySince: number;
  padReadyAt: number[];
  lastFrostAt: number;
  stillTicks: number;
  /** Consecutive ticks we have ended outside the current safe radius (zone damage grows every 20). */
  outsideTicks: number;
  /** Ticks on which our shot was ready and the enemy's move was ready too, and how often it stepped then. */
  /** Where the enemy was last seen, for contesting pads while it is out of sight. */
  ghost: { pos: Pos; tick: number; dash: number } | null;
  threatN: number;
  threatS: number;
  lastThreat: boolean;
}

function makeRng(text: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const memories = new WeakMap<Match, Memory>();
function memoryOf(match: Match): Memory {
  let m = memories.get(match);
  if (!m) {
    m = {
      rng: makeRng(match.id), cand: [0, 1, 2], learned: new Set(), lastTick: -1, prevEnemy: null, prevMe: null,
      enemyStepTick: -10, enemyStepSlow: false, prevEnemySlow: 0, enemyRangedAt: 0, enemyRepulsorAt: 0, enemyFrostAt: 0,
      readyTicks: 4, stepTicks: 3, rushOpp: 1, rushDone: 1, lastRushTick: -9, readySince: -1, padReadyAt: PADS.map(() => 20), lastFrostAt: -99, stillTicks: 0, outsideTicks: 0, ghost: null, threatN: 2, threatS: 2, lastThreat: false,
    };
    memories.set(match, m);
  }
  return m;
}

// ---------------------------------------------------------------------------------------------- the map

function tileWall(rows: string[], p: Pos): boolean {
  if (p[0] < 0 || p[1] < 0 || p[1] >= rows.length || p[0] >= rows[0]!.length) return true;
  return rows[p[1]]![p[0]] === "#";
}
function mapBlocksStep(rows: string[], from: Pos, d: Dir): boolean {
  const [dx, dy] = DELTA[d];
  if (tileWall(rows, [from[0] + dx, from[1] + dy])) return true;
  if (dx !== 0 && dy !== 0) return tileWall(rows, [from[0] + dx, from[1]]) || tileWall(rows, [from[0], from[1] + dy]);
  return false;
}
/** Drop the shipped maps that contradict the steps the engine offered this tick. */
function identifyMap(obs: Observation, mem: Memory, enemyPos: Pos | null) {
  if (mem.cand.length === 0 || obs.moves.length === 0 || obs.self.state !== "idle") return;
  const have = new Set(obs.moves.map((m) => m.dir));
  mem.cand = mem.cand.filter((i) => {
    const rows = MAP_ROWS[i]!;
    for (const d of DIRS) {
      const blocked = mapBlocksStep(rows, obs.self.pos, d);
      const t = add(obs.self.pos, DELTA[d]);
      if (have.has(d) && blocked) return false;
      if (!have.has(d) && !blocked && !(enemyPos && same(enemyPos, t))) return false;
    }
    return true;
  });
  if (mem.cand.length === 0) learnWalls(obs, mem, enemyPos);
}
function learnWalls(obs: Observation, mem: Memory, enemyPos: Pos | null) {
  const have = new Set(obs.moves.map((m) => m.dir));
  const [x, y] = obs.self.pos;
  for (const d of ["N", "E", "S", "W"] as Dir[]) {
    const t: Pos = [x + DELTA[d][0], y + DELTA[d][1]];
    if (!have.has(d) && !(enemyPos && same(enemyPos, t))) mem.learned.add(key(t));
  }
}
/** Is `p` a wall? With several maps still possible, a wall on any of them counts (the cautious reading). */
function isWall(mem: Memory, p: Pos): boolean {
  if (p[0] < 0 || p[1] < 0 || p[0] > 20 || p[1] > 20) return true;
  if (mem.cand.length === 0) return mem.learned.has(key(p));
  return mem.cand.some((i) => tileWall(MAP_ROWS[i]!, p));
}
function stepBlocked(mem: Memory, from: Pos, d: Dir): boolean {
  const [dx, dy] = DELTA[d];
  if (isWall(mem, [from[0] + dx, from[1] + dy])) return true;
  if (dx !== 0 && dy !== 0) return isWall(mem, [from[0] + dx, from[1]]) || isWall(mem, [from[0], from[1] + dy]);
  return false;
}
function dirOf(from: Pos, to: Pos): Dir | null {
  const dx = Math.sign(to[0] - from[0]);
  const dy = Math.sign(to[1] - from[1]);
  return DIRS.find((d) => DELTA[d][0] === dx && DELTA[d][1] === dy) ?? null;
}
/** The shove of a repulsor from `from` on a fighter at `to`: where it ends, and does it end in a slam? */
function shove(mem: Memory, from: Pos, to: Pos): { slam: boolean; end: Pos } {
  const d = dirOf(from, to);
  if (!d) return { slam: false, end: to };
  let p = to;
  for (let i = 0; i < 3; i++) {
    if (stepBlocked(mem, p, d)) return { slam: true, end: p };
    p = add(p, DELTA[d]);
  }
  return { slam: false, end: p };
}
/** Landing tile of a dash from `from` in direction `d` (3 tiles, stopped by walls and by `other`). */
function dashLanding(mem: Memory, from: Pos, d: Dir, other: Pos | null): Pos {
  let p = from;
  for (let i = 0; i < 3; i++) {
    if (stepBlocked(mem, p, d)) break;
    const n = add(p, DELTA[d]);
    if (other && same(n, other)) break;
    p = n;
  }
  return p;
}
function openNeighbours(mem: Memory, p: Pos): number {
  let n = 0;
  for (const d of DIRS) if (!stepBlocked(mem, p, d)) n++;
  return n;
}

// ---------------------------------------------------------------------------------------------- shots

/** First flight distance (tiles of the major axis) at which a ray from `from` through `aim` passes inside tile `q`. */
function rayReach(mem: Memory, from: Pos, aim: Pos): Map<string, number> {
  const out = new Map<string, number>();
  const dx = aim[0] - from[0];
  const dy = aim[1] - from[1];
  const major = Math.max(Math.abs(dx), Math.abs(dy));
  if (major === 0) return out;
  const ux = dx / major;
  const uy = dy / major;
  for (let t = 0; t <= 9.0001; t += 0.05) {
    const x = from[0] + ux * t;
    const y = from[1] + uy * t;
    const rx = Math.round(x);
    const ry = Math.round(y);
    if (Math.abs(Math.abs(x - rx) - 0.5) < 1e-6 || Math.abs(Math.abs(y - ry) - 0.5) < 1e-6) continue;
    if (Math.abs(x - rx) >= 0.5 || Math.abs(y - ry) >= 0.5) continue;
    if (t > 0.5 && isWall(mem, [rx, ry])) break;
    const k = `${rx},${ry}`;
    if (!out.has(k)) out.set(k, t);
  }
  return out;
}
/** Ticks after the shot is sent at which flight distance `t` is reached: 0 means the tick it is sent. */
const arrivalOffset = (t: number) => (t <= 2.0001 ? 0 : Math.ceil(t / 2 - 1e-9) - 1);

// ---------------------------------------------------------------------------------------------- observing

function observe(obs: Observation, mem: Memory) {
  const ex = obs as Observation & Extra;
  const enemy = obs.enemies[0];
  const enemyId = ex.enemies?.[0]?.id;
  for (const e of ex.events ?? []) {
    if (e.kind !== "attack" || e.fighter === undefined || e.fighter !== enemyId) continue;
    if (e.attack === "ranged") mem.enemyRangedAt = obs.tick - 1 + RANGED_CD;
    else if (e.attack === "repulsor") mem.enemyRepulsorAt = obs.tick - 1 + REPULSOR_CD;
    else if (e.attack === "frostburst") mem.enemyFrostAt = obs.tick - 1 + FROST_CD;
  }
  identifyMap(obs, mem, enemy ? enemy.pos : null);
  if (obs.tick === mem.lastTick) return;
  if (enemy && mem.prevEnemy && mem.lastTick === obs.tick - 1) {
    const moved = dist(enemy.pos, mem.prevEnemy);
    const wasReady = obs.tick - 1 >= mem.enemyStepTick + (mem.enemyStepSlow ? 4 : 2);
    if (moved === 1) {
      if (wasReady) { mem.readyTicks++; mem.stepTicks++; }
      mem.enemyStepTick = obs.tick - 1;
      mem.enemyStepSlow = mem.prevEnemySlow > 0;
    } else if (wasReady && moved === 0) {
      mem.readyTicks++;
    }
    if (mem.lastThreat) {
      mem.threatN++;
      if (moved >= 1) mem.threatS++;
    }
    // Last tick it could have closed in for a repulsor: did it?
    if (mem.lastRushTick === obs.tick - 1) {
      mem.rushOpp++;
      if (ex.events?.some((e) => e.kind === "attack" && e.attack === "repulsor" && e.fighter === enemyId)) mem.rushDone++;
    }
  }
  mem.outsideTicks = dist(obs.self.pos, obs.zone.center) > obs.zone.radius ? mem.outsideTicks + 1 : 0;
  if (enemy) mem.ghost = { pos: enemy.pos, tick: obs.tick, dash: enemy.dash_cooldown };
  mem.stillTicks = mem.prevMe && same(mem.prevMe, obs.self.pos) ? mem.stillTicks + 1 : 0;
  mem.prevEnemySlow = enemy ? enemy.slow_ticks_left : 0;
  mem.prevEnemy = enemy ? enemy.pos : null;
  mem.prevMe = obs.self.pos;
  mem.lastTick = obs.tick;
  for (const p of obs.pickups) {
    const i = PADS.findIndex((q) => same(q.pos, p.pos));
    if (i >= 0) mem.padReadyAt[i] = obs.tick + p.ready_in;
  }
}

function enemyMoveReady(obs: Observation, mem: Memory): boolean {
  return obs.tick >= mem.enemyStepTick + (mem.enemyStepSlow ? 4 : 2);
}
const stepRate = (mem: Memory) => Math.min(0.95, Math.max(0.3, mem.stepTicks / Math.max(1, mem.readyTicks)));

// ---------------------------------------------------------------------------------------------- enemy model

interface EnemyOption {
  tile: Pos;
  w: number;
  kind: "stay" | "step" | "dash";
  rush?: boolean;
}

const rushRate = (mem: Memory) => Math.min(0.95, Math.max(0.1, mem.rushDone / Math.max(1, mem.rushOpp)));

/**
 * Where the enemy may be at the end of this tick, with weights summing to 1. When its repulsor is ready and it can
 * end next to where we stand now (a step, a dash, or already there), most of the weight goes to those tiles: that is
 * how the recorded house bots slammed us, a step or a dash in and the repulsor on the same tick.
 */
function enemyOptions(obs: Observation, mem: Memory, mePos: Pos, repulsorReady: boolean, rateOverride?: number): { opts: EnemyOption[]; rushAvail: boolean } {
  const enemy = obs.enemies[0]!;
  const ex = obs as Observation & Extra;
  const idle = (ex.enemies?.[0]?.state ?? "idle") === "idle";
  if (!idle) return { opts: [{ tile: enemy.pos, w: 1, kind: "stay" }], rushAvail: false };
  const out: EnemyOption[] = [];
  const ready = enemyMoveReady(obs, mem);
  const d0 = dist(enemy.pos, mePos);
  const dashUp = enemy.dash_cooldown === 0;
  const rate = ready ? (rateOverride ?? stepRate(mem)) : 0;
  const dashShare = dashUp ? (d0 >= 3 ? 0.18 : 0.08) : 0;
  out.push({ tile: enemy.pos, w: 1 - rate, kind: "stay" });
  if (ready) {
    const tiles: { tile: Pos; w: number }[] = [];
    for (const d of DIRS) {
      if (stepBlocked(mem, enemy.pos, d)) continue;
      const t = add(enemy.pos, DELTA[d]);
      if (same(t, mePos)) continue;
      const dd = dist(t, mePos);
      tiles.push({ tile: t, w: dd < d0 ? 2 : 1 });
    }
    const tot = tiles.reduce((a, t) => a + t.w, 0) || 1;
    for (const t of tiles) out.push({ tile: t.tile, w: (rate * (1 - dashShare) * t.w) / tot, kind: "step" });
  }
  if (dashUp) {
    const tiles: Pos[] = [];
    for (const d of DIRS) {
      const t = dashLanding(mem, enemy.pos, d, mePos);
      if (!same(t, enemy.pos)) tiles.push(t);
    }
    const share = ready ? rate * dashShare : dashShare;
    for (const t of tiles) out.push({ tile: t, w: share / tiles.length, kind: "dash" });
    out[0]!.w = Math.max(0, out[0]!.w - (ready ? 0 : dashShare));
  }
  let total = out.reduce((a, o) => a + o.w, 0) || 1;
  for (const o of out) o.w /= total;
  // The rush: repulsor ready and a way to end adjacent to us.
  let rushAvail = false;
  if (repulsorReady) {
    const adj = out.filter((o) => dist(o.tile, mePos) <= 1 && !same(o.tile, mePos));
    rushAvail = adj.length > 0;
    if (rushAvail) {
      const pr = rushRate(mem);
      // prefer tiles that end the enemy next to us by the shortest way: stay/step before dash
      const weights = adj.map((o) => (o.kind === "dash" ? 0.6 : 1));
      const wt = weights.reduce((a, x) => a + x, 0);
      for (const o of out) o.w *= 1 - pr;
      adj.forEach((o, i) => { o.w += (pr * weights[i]!) / wt; o.rush = true; });
    }
  }
  return { opts: out, rushAvail };
}

// ---------------------------------------------------------------------------------------------- scoring

interface Candidate {
  turn: Turn;
  tile: Pos;
  dash: boolean;
  step: boolean;
}

function candidates(obs: Observation): Candidate[] {
  const out: Candidate[] = [{ turn: {}, tile: obs.self.pos, dash: false, step: false }];
  for (const m of obs.moves) out.push({ turn: { move: m.dir }, tile: m.tile, dash: false, step: true });
  for (const d of obs.dashes) out.push({ turn: { dash: d.dir }, tile: d.tile, dash: true, step: false });
  return out;
}

function hitIn(obs: Observation, p: Pos, first: number, last: number): number {
  let n = 0;
  for (const d of obs.danger as (Observation["danger"][number] & { damage?: number })[]) {
    const o = d.tick - obs.tick;
    if (same(d.tile, p) && o >= first && o <= last) n = Math.max(n, d.damage ?? RANGED_DMG);
  }
  return n;
}
/** Enemy frostburst squares in the world: the tiles each covers and the ticks until it explodes (1 = this tick). */
function enemyAreas(obs: Observation): { tiles: Set<string>; left: number }[] {
  const ex = obs as Observation & Extra;
  const me = ex.self?.id;
  return (ex.areas ?? [])
    .filter((a) => a.tiles && (a.owner === undefined || a.owner !== me))
    .map((a) => ({ tiles: new Set(a.tiles!.map(key)), left: a.ticks_left ?? 1 }));
}
/** Steps from `p` to the nearest tile outside every square in `areas` (0 when already outside), through open ground. */
function exitDistance(mem: Memory, p: Pos, areas: { tiles: Set<string> }[]): number {
  const inside = (q: Pos) => areas.some((a) => a.tiles.has(key(q)));
  if (!inside(p)) return 0;
  let frontier: Pos[] = [p];
  for (let d = 1; d <= 3; d++) {
    const next: Pos[] = [];
    for (const f of frontier) {
      for (const dir of DIRS) {
        if (stepBlocked(mem, f, dir)) continue;
        const q = add(f, DELTA[dir]);
        if (!inside(q)) return d;
        next.push(q);
      }
    }
    frontier = next;
  }
  return 4;
}
/**
 * Expected frostburst damage for ending this tick on the candidate's tile. A step that starts inside a square costs 4
 * ticks of cooldown, so walking out of the middle takes a step now and one 4 ticks later: it works only while the square
 * still has 5 ticks to run; from an edge tile one step is enough. A dash leaves at once.
 */
function areaPenalty(ctx: Ctx, c: Candidate, areas: { tiles: Set<string>; left: number }[]): number {
  if (areas.length === 0) return 0;
  const { mem, me } = ctx;
  const q = c.tile;
  const here = areas.filter((a) => a.tiles.has(key(q)));
  if (here.length === 0) return 0;
  const left = Math.min(...here.map((a) => a.left));
  const exitFromQ = exitDistance(mem, q, areas);
  if (c.dash) return FROST_DMG * 0.9;
  if (c.step) return FROST_DMG * (exitFromQ <= 1 && left >= 5 ? 0.15 : 0.85);
  // staying: we may still step later while there is time
  const exitHere = exitDistance(mem, me.pos, areas);
  const canLater = me.cooldowns.move <= 1 && (exitHere <= 1 ? left >= 2 : left >= 6);
  return FROST_DMG * (canLater ? 0.3 : 0.85);
}
function inSafeZone(obs: Observation, p: Pos): boolean {
  const radius = obs.zone.shrinks_in === null ? obs.zone.radius : obs.zone.next_radius!;
  return dist(p, obs.zone.center) <= radius;
}

interface Plan {
  turn: Turn;
  score: number;
  attack: Turn["attack"];
}

interface Ctx {
  obs: Observation;
  mem: Memory;
  match: Match;
  me: Observation["self"];
  enemy: Observation["enemies"][number] | undefined;
  enemyImmobile: boolean;
  /** Ticks (this one included) for which the enemy cannot act; 0 when it can. */
  enemyLeft: number;
  opts: EnemyOption[];
  /** The enemy's options when it expects our shot: how it behaves when threatened. */
  optsOff: EnemyOption[];
  /** Reach maps of the shots the enemy might send this tick, per option. */
  reach: Map<string, number>[];
  enemyRangedPossible: boolean;
  enemyRepulsorPossible: boolean;
  enemyRepulsorSoon: boolean;
  pRepulsorRush: number;
  rushAvail: boolean;
  areas: { tiles: Set<string>; left: number }[];
  buffMine: number;
  enemyHp: number;
}

function buffs(obj: { buffs?: Record<string, number> } | undefined): number {
  const b = obj?.buffs;
  return b && Object.keys(b).some((k) => (b[k] ?? 0) > 0 && /power/.test(k)) ? 1.5 : 1;
}

/** Expected damage this tick on tile `q` (we end there; `dash` means we are invulnerable this tick). */
function expectedDamage(ctx: Ctx, c: Candidate): number {
  const { obs, mem, me, enemy } = ctx;
  const q = c.tile;
  let dmg = 0;
  // Things already in the world.
  if (!c.dash) dmg += hitIn(obs, q, 0, 0);
  const later1 = hitIn(obs, q, 1, 1);
  if (later1) dmg += later1 * (c.step || c.dash ? 0.95 : obs.self.cooldowns.move <= 1 ? 0.25 : 0.8);
  const later2 = hitIn(obs, q, 2, 4);
  if (later2) dmg += later2 * 0.3;
  dmg += areaPenalty(ctx, c, ctx.areas);
  if (!enemy || ctx.enemyImmobile) return dmg;
  if (c.dash) return dmg; // invulnerable on the dash tick
  const mult = buffs((obs as Observation & Extra).enemies?.[0]);
  for (let i = 0; i < ctx.opts.length; i++) {
    const o = ctx.opts[i]!;
    // Collisions: dashes resolve before steps, and two steps onto one tile both fail.
    let eT = o.tile;
    let qT = q;
    let ri = i;
    if (c.step && same(o.tile, q)) {
      qT = me.pos;
      if (o.kind === "step") { eT = enemy.pos; ri = 0; }
    } else if (c.dash && same(o.tile, q) && o.kind === "step") {
      eT = enemy.pos;
      ri = 0;
    }
    // Repulsor from the tile the enemy ends on: it fires when it believes we are next to it (where we stand now).
    if (ctx.enemyRepulsorPossible && dist(o.tile, ctx.me.pos) <= 1 && !same(o.tile, ctx.me.pos)) {
      if (dist(eT, qT) <= 1 && !same(eT, qT)) {
        const sh = shove(mem, eT, qT);
        dmg += o.w * 0.95 * mult * (REPULSOR_DMG + (sh.slam ? SLAM_DMG + 7 : 2));
      }
      continue; // one attack per turn: the repulsor replaces the shot
    }
    if (ctx.enemyRangedPossible) {
      const t = ctx.reach[ri]!.get(key(qT));
      if (t !== undefined) {
        const off = arrivalOffset(t);
        const w = off === 0 ? 1 : off === 1 ? (c.step ? 0.9 : me.cooldowns.move <= 1 ? 0.2 : 0.7) : 0.2;
        dmg += o.w * 0.9 * mult * RANGED_DMG * w;
      }
    }
  }
  return dmg;
}

/**
 * Exposure after a step or dash: our move is on cooldown (2 ticks, 4 when we start the step slowed by a frostburst
 * square, one recovery tick after a dash) and we cannot dodge a shot or a rush that comes in that window.
 */
function nextTickRisk(ctx: Ctx, c: Candidate): number {
  const { obs, mem } = ctx;
  if (ctx.enemyImmobile || (!c.step && !c.dash)) return 0;
  // The enemy in sight, or where it was last seen (it cannot see us either until we step into its line of sight).
  let foe: Pos | null = null;
  let foeDash = 0;
  let weight = 1;
  if (ctx.enemy) { foe = ctx.enemy.pos; foeDash = ctx.enemy.dash_cooldown; }
  else if (mem.ghost && obs.tick - mem.ghost.tick <= 30) {
    foe = mem.ghost.pos;
    foeDash = Math.max(0, mem.ghost.dash - (obs.tick - mem.ghost.tick));
    weight = 0.75;
  }
  if (!foe) return 0;
  const q = c.tile;
  const d = dist(foe, q);
  if (!ctx.enemy && (d > 8 || rayReach(mem, foe, q).get(key(q)) === undefined)) return 0;
  const slowed = ((obs.self as Observation["self"] & { slow_ticks_left?: number }).slow_ticks_left ?? 0) > 0;
  const W = c.step ? (slowed ? 3 : 1) : 1;
  let risk = 0;
  if (d <= 4 + (W - 1)) {
    // it fires within the window from within 1-2 tiles of here; a shot already sent is in `danger`
    const p = mem.enemyRangedAt <= obs.tick ? (W > 1 ? 0.65 : 0.35) : mem.enemyRangedAt <= obs.tick + W ? 0.85 : 0;
    risk += RANGED_DMG * p * (d <= 3 + (W - 1) ? 0.9 : 0.35);
  }
  if (mem.enemyRepulsorAt <= obs.tick + W) {
    const dashes = foeDash <= W;
    const reach = dashes ? 4 + (W - 1) : 2 + (W - 1);
    if (d <= reach) {
      let worst = 0;
      for (const dd of DIRS) {
        const e = add(q, DELTA[dd]);
        if (isWall(mem, e) || dist(e, foe) > (dashes ? 3 : 1) + (W - 1)) continue;
        const sh = shove(mem, e, q);
        worst = Math.max(worst, sh.slam ? REPULSOR_DMG + SLAM_DMG + 7 : REPULSOR_DMG + 2);
      }
      risk += worst * ctx.pRepulsorRush * 0.7;
    }
  }
  return risk * weight * (c.dash ? 1.15 : 1);
}

/** Probability that a shot or ring from `from` at the enemy's current tile finds the enemy where it ends up. */
function hitModel(ctx: Ctx, from: Pos, kind: "ranged" | "repulsor"): number {
  const { enemy, obs } = ctx;
  if (!enemy) return 0;
  if (ctx.enemyImmobile) {
    if (kind === "repulsor") return dist(from, enemy.pos) <= 1 ? 0.97 : 0;
    const t0 = rayReach(ctx.mem, from, enemy.pos).get(key(enemy.pos));
    if (t0 !== undefined && arrivalOffset(t0) < ctx.enemyLeft) return 0.97;
  }
  const reach = kind === "ranged" ? rayReach(ctx.mem, from, enemy.pos) : null;
  const d = dist(from, enemy.pos);
  let p = 0;
  for (const o of ctx.optsOff) {
    if (kind === "repulsor") {
      if (dist(from, o.tile) <= 1 && !same(from, o.tile)) p += o.w;
    } else {
      const t = reach!.get(key(o.tile));
      if (t === undefined) continue;
      const off = arrivalOffset(t);
      if (off === 0) p += o.w;
      else if (o.kind === "stay" && !enemyMoveReady(obs, ctx.mem) && off <= 1) p += o.w * 0.9;
      else p += o.w * 0.12;
    }
  }
  if (kind === "ranged" && d >= 3) p = Math.min(p, 0.55);
  return p;
}

function chooseAttack(ctx: Ctx, c: Candidate): { attack: Turn["attack"]; value: number } {
  const { obs, mem, me, enemy, match } = ctx;
  if (!enemy) return { attack: undefined, value: 0 };
  const from = c.tile;
  const ready = (n: string) => me.cooldowns[n] === 0;
  const d = dist(from, enemy.pos);
  const mine = ctx.buffMine;
  let best: { attack: Turn["attack"]; value: number } = { attack: undefined, value: 0 };
  if (d === 1 && ready("repulsor")) {
    const p = hitModel(ctx, from, "repulsor");
    // value of the shove: damage, a slam and the stun that follows it, and getting the enemy out of our face
    let v = 0;
    for (const o of ctx.optsOff) {
      if (dist(from, o.tile) > 1 || same(from, o.tile)) continue;
      const sh = shove(mem, from, o.tile);
      v += o.w * mine * (REPULSOR_DMG + (sh.slam ? SLAM_DMG + 14 : 0));
    }
    if (ctx.enemyImmobile) {
      const sh = shove(mem, from, enemy.pos);
      v = mine * (REPULSOR_DMG + (sh.slam ? SLAM_DMG + 14 : 0));
    }
    // a plain shove (no slam) breaks contact; worth little unless the enemy's repulsor is up
    const defensive = ctx.enemyRepulsorPossible || ctx.enemyRepulsorSoon ? 3 * p : 0;
    const value = v + defensive + (ctx.enemyHp <= REPULSOR_DMG * mine ? KILL_BONUS * p : 0);
    if (p >= 0.45 && value >= 3.5) best = { attack: { name: "repulsor" }, value: value + 1 };
  }
  if (ready("ranged")) {
    const p = hitModel(ctx, from, "ranged");
    const waited = mem.readySince >= 0 ? obs.tick - mem.readySince : 0;
    const need = d <= 2 ? (waited >= 3 ? 0.5 : 0.75) : waited >= 6 ? 0.3 : 0.5;
    let target = enemy.pos;
    if (d >= 4 && mem.prevEnemy && !same(mem.prevEnemy, enemy.pos) && p < 0.3) {
      target = [enemy.pos[0] + (enemy.pos[0] - mem.prevEnemy[0]), enemy.pos[1] + (enemy.pos[1] - mem.prevEnemy[1])];
    }
    const value = p * (RANGED_DMG * mine + (ctx.enemyHp <= RANGED_DMG * mine ? KILL_BONUS : 0));
    if (p >= need && value > best.value) best = { attack: { name: "ranged", target }, value };
  }
  const range = match.rules.attacks.frostburst.range;
  const still = same(from, me.pos);
  if (ready("frostburst") && still && d <= range && d >= 2 && ctx.enemyLeft >= 3 && enemy.dash_cooldown > ctx.enemyLeft && !enemy.slow_ticks_left) {
    // a slammed (stunned) enemy cannot leave the square in time and its dash is down: the one safe frostburst
    const value = FROST_DMG * 0.95 * mine + 6;
    if (value > best.value) best = { attack: { name: "frostburst", target: enemy.pos }, value };
  }
  return best;
}

// ---------------------------------------------------------------------------------------------- positions

function bestPad(ctx: Ctx): { pos: Pos; value: number } | null {
  const { obs, mem, me, enemy } = ctx;
  const heal = ctx.match.rules.pickups?.health?.amount ?? 32;
  const deficit = me.max_hp - me.hp;
  let best: { pos: Pos; value: number; score: number } | null = null;
  PADS.forEach((p, i) => {
    if (!inSafeZone(obs, p.pos)) return;
    const eta = dist(me.pos, p.pos) * 2;
    const at = Math.max(mem.padReadyAt[i]!, obs.tick);
    const wait = Math.max(0, at - (obs.tick + eta));
    if (wait > 30) return;
    const myArrive = obs.tick + eta + wait;
    const foe = enemy ? enemy.pos : mem.ghost && obs.tick - mem.ghost.tick <= 30 ? mem.ghost.pos : null;
    if (foe) {
      const theirs = obs.tick + dist(foe, p.pos) * 2;
      if (theirs + 2 < myArrive && dist(foe, p.pos) < dist(me.pos, p.pos)) return; // not ours
    }
    let value = 0;
    if (p.kind === "health") value = Math.min(heal, deficit) * 0.7 + (enemy ? 2 : 4);
    else value = obs.tick < 520 ? 11 : 0;
    if (deficit < 8 && p.kind === "health") value = 1.5;
    if (value <= 0) return;
    const score = value - 0.35 * (eta + wait);
    if (!best || score > best.score) best = { pos: p.pos, value, score };
  });
  return best && best.score > 0 ? best : null;
}

function plan(ctx: Ctx): Plan {
  const { obs, mem, me, enemy } = ctx;
  const pad = bestPad(ctx);
  const padIdx = pad ? PADS.findIndex((p) => same(p.pos, pad.pos)) : -1;
  const dEnemy = enemy ? dist(me.pos, enemy.pos) : 99;
  let best: Plan | null = null;
  for (const c of candidates(obs)) {
    const q = c.tile;
    let score = 0;
    // the lower our hp, the more each point of damage costs: a hit that kills ends the match
    const dmgWeight = 1 + Math.max(0, (45 - me.hp) / 45);
    score -= (expectedDamage(ctx, c) + nextTickRisk(ctx, c)) * dmgWeight;
    if (!inSafeZone(obs, q)) {
      // zone damage is 5 a tick and grows by 5 every 20 ticks outside: leaving costs more the longer we have stayed out
      const per = 5 + 5 * Math.floor(mem.outsideTicks / 20);
      score -= 25 + 6 * per + 1.5 * Math.min(10, dist(q, obs.zone.center));
    }
    if (enemy) {
      const d = dist(q, enemy.pos);
      if (d === 0) score -= 1000;
      // range preference: close when the enemy's repulsor is down, a little out when it is up
      const repUp = ctx.enemyRepulsorPossible || ctx.enemyRepulsorSoon;
      const pref = repUp ? 3 : 2;
      score -= (repUp ? 1.6 : 1.1) * Math.abs(d - pref);
      score -= 0.6 * (8 - openNeighbours(mem, q)) * (d <= 3 ? 1 : 0.3);
    } else {
      const g = obs.zone.center;
      score -= 0.6 * dist(q, g);
    }
    if (pad) {
      const w = Math.min(4.5, Math.max(1, pad.value / 5)) * (enemy && dEnemy <= 3 ? 0.5 : 1);
      score -= w * dist(q, pad.pos);
      if (same(q, pad.pos) && mem.padReadyAt[padIdx]! <= obs.tick + 1) score += pad.value;
    }
    const atk = chooseAttack(ctx, c);
    score += atk.value * 0.8;
    // Never sit two ticks in the enemy's line: a ready shot is aimed at where we stand.
    if (enemy && !c.step && !c.dash && !ctx.enemyImmobile && mem.stillTicks >= 1 && ctx.enemyRangedPossible && dEnemy <= 6) score -= 5;
    // dashing is a reserve
    if (c.dash) score -= enemy ? 4 : 12;
    // standing still wastes a ready move when something may come
    score += mem.rng() * NOISE;
    if (!best || score > best.score) best = { turn: c.turn, score, attack: atk.attack };
  }
  return best ?? { turn: {}, score: 0, attack: undefined };
}

export function decide(obs: Observation, match: Match): Turn {
  try {
    return think(obs, match);
  } catch {
    // A bug must cost one idle tick, not the match.
    return {};
  }
}

function think(obs: Observation, match: Match): Turn {
  const mem = memoryOf(match);
  observe(obs, mem);
  if (obs.self.state !== "idle") return {};
  const ex = obs as Observation & Extra;
  const enemy = obs.enemies[0];
  const enemyState = ex.enemies?.[0]?.state ?? "idle";
  const enemyImmobile = !!enemy && enemyState !== "idle";
  const enemyLeft = enemyImmobile ? Math.max(1, ex.enemies?.[0]?.state_ticks_left ?? 1) : 0;
  const repReady = obs.tick >= mem.enemyRepulsorAt;
  const eo = enemy ? enemyOptions(obs, mem, obs.self.pos, repReady) : { opts: [] as EnemyOption[], rushAvail: false };
  const opts = eo.opts;
  const optsOff = enemy ? enemyOptions(obs, mem, obs.self.pos, repReady, Math.min(0.97, Math.max(0.1, mem.threatS / Math.max(1, mem.threatN)))).opts : [];
  mem.lastRushTick = eo.rushAvail ? obs.tick : -9;
  const reach = enemy ? opts.map((o) => rayReach(mem, o.tile, obs.self.pos)) : [];
  const ctx: Ctx = {
    obs, mem, match, me: obs.self, enemy, enemyImmobile, enemyLeft, opts, optsOff, reach,
    enemyRangedPossible: obs.tick >= mem.enemyRangedAt,
    enemyRepulsorPossible: obs.tick >= mem.enemyRepulsorAt,
    enemyRepulsorSoon: obs.tick + 1 >= mem.enemyRepulsorAt,
    pRepulsorRush: rushRate(mem),
    rushAvail: eo.rushAvail,
    areas: enemyAreas(obs),
    buffMine: buffs(ex.self),
    enemyHp: ex.enemies?.[0]?.hp ?? 130,
  };
  // Track how long a ready shot has been waiting for a window.
  if (obs.self.cooldowns.ranged === 0) { if (mem.readySince < 0) mem.readySince = obs.tick; } else mem.readySince = -1;
  mem.lastThreat = !!enemy && !enemyImmobile && obs.self.cooldowns.ranged === 0 && enemyMoveReady(obs, mem) && dist(obs.self.pos, enemy.pos) <= 4;
  const p = plan(ctx);
  if (p.attack && p.attack.name === "ranged") mem.readySince = -1;
  return p.attack ? { ...p.turn, attack: p.attack } : p.turn;
}
