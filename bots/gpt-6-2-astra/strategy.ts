// Candidate 1 (search-bot): Forward-Simulation & Simultaneous-Move Search Bot for Victris Arena.
// Pure TypeScript, zero external packages, deterministic fixed node/iteration budgets.

// geo.ts is not published: it holds the shipped map data and grid math taken from the Victris
// simulator, which has no public licence. This bot does not load without it. See bots/README.md.
import { DIR_TO_IDX, type Dir, type Pos } from "./geo.ts";
import {
  createTracker,
  updateTracker,
  buildSimState,
  type MatchTracker,
  type RawObservation,
  type RawMatch,
  type Turn,
} from "./tracker.ts";
import { chooseBestTurn, exactMoveOrigins, exactDashOrigins, warmUp } from "./search.ts";

const WARM_TICKS = 6; // opening ticks that also run a throw-away search (see warmUp)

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

export interface Match {
  id: string;
  rules: any;
  hello?: any;
}

export type { Turn };

// Strictly match-scoped memory (auto-GC'd when match object ends; keyed by seat for self-play safety).
const matchMemories = new WeakMap<object, Map<number, MatchTracker>>();

/** Final legality guard for the selected turn, using exact possible post-movement origins. */
export function sanitizeTurn(tr: MatchTracker, obs: RawObservation, raw: Turn): Turn {
  if (obs.self.state !== "idle") return {};
  const out: Turn = {};
  const geo = tr.geo;
  const rules = tr.rules;
  const cd = obs.self.cooldowns;
  const myPos = geo.cell(obs.self.pos[0], obs.self.pos[1]);

  let possibleOrigins: number[] | undefined;

  if (raw.move !== undefined && raw.dash === undefined) {
    const found = obs.moves.find((m) => m.dir === raw.move);
    if (found && (cd.move ?? 0) === 0) {
      out.move = raw.move;
      const landPos = geo.cell(found.tile[0], found.tile[1]);
      possibleOrigins = exactMoveOrigins(geo, rules, obs, myPos, landPos);
    }
  } else if (raw.dash !== undefined && raw.move === undefined) {
    const found = obs.dashes.find((d) => d.dir === raw.dash);
    if (found && (cd.dash ?? 0) === 0) {
      out.dash = raw.dash;
      const dIdx = DIR_TO_IDX[raw.dash];
      if (dIdx !== undefined) {
        possibleOrigins = exactDashOrigins(geo, rules, obs, myPos, dIdx, geo.cell(found.tile[0], found.tile[1]));
      }
    }
  }
  possibleOrigins ??= [myPos];

  if (raw.attack && typeof raw.attack.name === "string") {
    const name = raw.attack.name;
    if ((cd[name] ?? 0) === 0) {
      if (name === "repulsor") {
        out.attack = { name: "repulsor" };
      } else if (name === "ranged" && Array.isArray(raw.attack.target) && raw.attack.target.length === 2) {
        const tx = Math.trunc(raw.attack.target[0]);
        const ty = Math.trunc(raw.attack.target[1]);
        if (Number.isFinite(tx) && Number.isFinite(ty) && Math.abs(tx) <= 1000 && Math.abs(ty) <= 1000) {
          let hitsOrigin = false;
          for (let i = 0; i < possibleOrigins.length; i++) {
            if (geo.xs[possibleOrigins[i]] === tx && geo.ys[possibleOrigins[i]] === ty) {
              hitsOrigin = true;
              break;
            }
          }
          if (!hitsOrigin) {
            out.attack = { name: "ranged", target: [tx, ty] };
          }
        }
      } else if (name === "frostburst" && Array.isArray(raw.attack.target) && raw.attack.target.length === 2) {
        const tx = Math.trunc(raw.attack.target[0]);
        const ty = Math.trunc(raw.attack.target[1]);
        if (Number.isFinite(tx) && Number.isFinite(ty) && geo.isOpenXY(tx, ty)) {
          const tc = geo.cell(tx, ty);
          let allLegal = true;
          for (let i = 0; i < possibleOrigins.length; i++) {
            const orig = possibleOrigins[i];
            if (orig === tc || geo.dist(orig, tc) > rules.frostRange || !geo.canSee(orig, tc, rules.sightRadius)) {
              allLegal = false;
              break;
            }
          }
          if (allLegal) {
            out.attack = { name: "frostburst", target: [tx, ty] };
          }
        }
      }
    }
  }

  return out;
}

export function decide(obs: Observation, match: Match): Turn {
  try {
    const rawObs = obs as unknown as RawObservation;
    const rawMatch = match as unknown as RawMatch;
    const seat = rawObs.self.id ?? rawMatch.hello?.bot_id ?? 1;

    let bySeat = matchMemories.get(match);
    if (!bySeat) {
      bySeat = new Map();
      matchMemories.set(match, bySeat);
    }

    let tr = bySeat.get(seat);
    const matchId = rawMatch.id ?? rawMatch.hello?.match_id ?? "unknown";
    if (!tr || tr.matchId !== matchId || rawObs.tick === 0 || rawObs.tick < tr.lastTick) {
      tr = createTracker(rawMatch, rawObs);
      bySeat.set(seat, tr);
    }

    // Idempotent on repeated tick (e.g. reconnect resend)
    if (rawObs.tick === tr.lastTick) {
      return tr.lastTurn;
    }

    updateTracker(tr, rawObs);
    tr.lastTick = rawObs.tick;

    if (rawObs.self.state !== "idle") {
      tr.lastTurn = {};
      tr.prevPlannedPos = tr.geo.cell(rawObs.self.pos[0], rawObs.self.pos[1]);
      tr.prevMyWasMove = false;
      return {};
    }

    const simState = buildSimState(tr, rawObs);
    if (!tr.oppVisible && rawObs.tick < WARM_TICKS) {
      try { warmUp(tr, rawObs, simState); } catch { /* warm-up never decides anything */ }
    }
    const { turn, plannedCell, wasMove } = chooseBestTurn(tr, rawObs, simState);
    const clean = sanitizeTurn(tr, rawObs, turn);

    tr.lastTurn = clean;
    tr.prevPlannedPos = plannedCell;
    tr.prevMyWasMove = wasMove;
    return clean;
  } catch {
    return {};
  }
}
