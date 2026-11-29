// Search budgets (node counts, deterministic) and the wall-clock safety stop.
export const CFG = {
  myK: 12, // my candidate actions kept for the payoff matrix
  oppK: 10, // enemy candidate actions kept
  refM: 4, // rows refined with the 2-ply look-ahead
  refN: 4, // columns refined with the 2-ply look-ahead
  refBlend: 0.7, // weight of the 2-ply value over the 1-ply value
  leafNash: 0, // 1 = 2-ply leaf is a small Nash solve, 0 = maximin
  nashW: 0.72, // weight of the Nash EV over the soft-opponent EV
  oppLead: 1, // model enemy shots aimed at the tiles I can step to
  myLead: 1, // consider my shots aimed at the tiles the enemy can step to
  leadRange: 4, // a lead shot only lands on a move-locked target within this range
  brPrune: 1, // keep every best response when pruning, not only the best averages
  brPruneMy: 0, // 1 = also best-response prune my own actions (costly), 0 = the cheap 4-probe prune
  oppLeadStay: 1, // 1 = enemy lead shots only from where the enemy stands
  myLeadStay: 0, // 1 = my lead shots only when I stand still
  safetyMs: 300, // wall-clock stop from decide() entry: return the best move found so far
};
