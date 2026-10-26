import { TEAM_STATS, NFL_LEAGUE_AVGS } from '@/lib/teamStats';
import { getLeagueSettings } from '@/lib/leagueSettings';
import { normalizeInjury, INJURY_META } from '@/lib/injuries';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

function getDefStatKey(propType, position) {
  if (position === 'K' || position === 'DEF') return null; // no yards-allowed stat for K/DST
  if (propType === 'passing_yards' || propType === 'passing_tds') return 'pass_yds_allowed';
  if (propType === 'rushing_yards' || propType === 'rushing_tds') return 'rush_yds_allowed';
  if (position === 'TE') return 'rec_yds_allowed_te';
  if (position === 'RB') return 'rec_yds_allowed_rb';
  return 'rec_yds_allowed_wr';
}

function letterGrade(total) {
  if (total >= 85) return 'A+';
  if (total >= 78) return 'A';
  if (total >= 72) return 'A-';
  if (total >= 66) return 'B+';
  if (total >= 60) return 'B';
  if (total >= 54) return 'B-';
  if (total >= 48) return 'C+';
  if (total >= 42) return 'C';
  if (total >= 36) return 'C-';
  if (total >= 30) return 'D+';
  if (total >= 24) return 'D';
  if (total >= 18) return 'D-';
  return 'F';
}

function matchupRatingLabel(tier2Score) {
  const pct = tier2Score / 20;
  if (pct >= 0.85) return 'Elite';
  if (pct >= 0.68) return 'Good';
  if (pct >= 0.48) return 'Neutral';
  if (pct >= 0.30) return 'Tough';
  return 'Avoid';
}

// ─── Positional constants ─────────────────────────────────────────────────────

// "Elite week" ceiling per position (not theoretical max, just a great week)
const POS_TOP_FP = { QB: 28, RB: 22, WR: 20, TE: 16, K: 14, DEF: 18 };

// Replacement-level FP — the floor of a waiver-wire starter in a 12-team league.
const REPLACEMENT_LEVEL = { QB: 12, RB: 4, WR: 5, TE: 2, K: 6, DEF: 4 };

// Roster-slot based START/FLEX thresholds for a 12-team 1QB/2RB/2WR/1TE/1FLEX league.
// Scaled proportionally by s.leagueSize at runtime.
const STARTER_COUNTS = { QB: 12, RB: 24, WR: 24, TE: 12, K: 12, DEF: 12 };
const FLEX_COUNTS    = { QB: 6,  RB: 12, WR: 12, TE: 4,  K: 0, DEF: 0  };

// ─── Dynamic variance ─────────────────────────────────────────────────────────
// Coefficient of variation (std / mean) for floor/ceiling spread.
// High-volume players are more consistent; boom/bust players have wider ranges.

function computeCV(player) {
  const pos    = player.position ?? 'WR';
  const rec    = player.proj_rec    ?? null;
  const rushYd = player.proj_rush_yd ?? null;

  if (pos === 'QB') return 0.28;

  if (pos === 'WR') {
    if (rec != null) return Math.max(0.38, 0.72 - rec * 0.024);
    return 0.55;
  }
  if (pos === 'TE') {
    if (rec != null) return Math.max(0.40, 0.78 - rec * 0.030);
    return 0.60;
  }
  if (pos === 'RB') {
    if (rushYd != null) return Math.max(0.35, 0.65 - rushYd * 0.004);
    return 0.52;
  }
  return 0.50;
}

// ─── Format bonus ─────────────────────────────────────────────────────────────
// PPR vs Standard is already baked into Sleeper's pts_ppr / pts_std projections.
// Only bonus for rules Sleeper can't know: TE premium, 6PT passing TDs, superflex.

function formatBonus(position, s) {
  let bonus = 0;
  if (position === 'TE' && s.tePremium) bonus += 5;
  if (position === 'QB' && s.passTDPts === 6) bonus += 4;
  if (position === 'QB' && s.superflex) bonus += 8;
  else if (position === 'QB' && s.flexType === 'RB/WR/TE/QB') bonus += 4;
  if (position === 'TE' && ['RB/WR/TE', 'RB/WR/TE/QB'].includes(s.flexType)) bonus += 2;
  return bonus;
}

// Resolve projected FP for current scoring format
function getProjectedFP(player, s) {
  if (!player) return null;
  if (s.scoring === 'ppr')      return player.proj_pts_ppr      ?? null;
  if (s.scoring === 'half_ppr') return player.proj_pts_half_ppr ?? player.proj_pts_ppr ?? null;
  return player.proj_pts_std ?? player.proj_pts_ppr ?? null;
}

// ─── Main scoring engine ──────────────────────────────────────────────────────

export function fantasyScore(player, prop, settings) {
  if (!player || !prop) return null;
  const s = settings || getLeagueSettings();

  const position   = player.position   ?? 'WR';
  const propType   = prop.prop_type    ?? 'receiving_yards';
  const opponent   = player.opponent   ?? '';
  const depthOrder = player.depth_chart_order ?? (player.is_starter ? 1 : 99);
  const gameTotal  = prop.game_total   ?? 45.5;
  const isHome     = prop.is_home      ?? false;

  const criteria = [];

  // ── TIER 1 – Points Above Replacement (60 pts) ───────────────────────────
  // Primary ranking driver. Uses Sleeper's per-player weekly projection.
  // Normalized against PAR so cross-position comparisons are fair:
  //   a TE 8 FP above replacement ranks higher than an RB 8 FP above replacement
  //   because replacement TEs are easier to stream.

  const rawProjFP  = getProjectedFP(player, s);
  const replLevel  = REPLACEMENT_LEVEL[position] ?? 5;
  const topFP      = POS_TOP_FP[position]        ?? 20;
  const parRange   = topFP - replLevel;

  let tier1Score;
  let projFPBase;

  if (rawProjFP != null) {
    const par = Math.max(0, rawProjFP - replLevel);
    tier1Score = clamp(par / parRange, 0, 1.1) * 60;
    projFPBase = rawProjFP;
    const fmt = s.scoring === 'ppr' ? 'PPR' : s.scoring === 'half_ppr' ? 'Half PPR' : 'Std';
    criteria.push({
      label: 'Projected Fantasy Points',
      score: parseFloat(tier1Score.toFixed(2)),
      maxScore: 60,
      tip: `${rawProjFP.toFixed(1)} proj FP (${fmt}) · ${par.toFixed(1)} pts above replacement`,
    });
  } else {
    // No real Sleeper projection this week. Score purely by depth-chart role so
    // real players always rank above depth-chart guesses, and within no-data players
    // confirmed starters still outrank backups.
    const depthBonus = depthOrder === 1 ? 5 : depthOrder === 2 ? 2 : 0;
    tier1Score = depthBonus;
    projFPBase = null;
    criteria.push({
      label: 'Projected Fantasy Points',
      score: depthBonus,
      maxScore: 60,
      tip: 'No weekly projection — ranked by depth chart position',
    });
  }

  const tier1 = tier1Score;

  // ── TIER 2 – Matchup (20 pts) ─────────────────────────────────────────────

  // D/ST gets its own matchup model (opponent offense, pressure/turnovers, implied
  // points, injuries both sides) — the yards-allowed tables below don't apply.
  if (position === 'DEF') {
    return finishScore(player, prop, s, criteria, tier1, projFPBase, dstMatchup(player, criteria));
  }
  if (position === 'K') {
    return finishScore(player, prop, s, criteria, tier1, projFPBase, kickerMatchup(player, criteria));
  }

  const defStatKey   = getDefStatKey(propType, position);
  const teamDefStats = (defStatKey && opponent) ? TEAM_STATS[opponent] ?? null : null;
  const oppStat      = teamDefStats ? teamDefStats[defStatKey] : null;
  const leagueAvg    = defStatKey ? NFL_LEAGUE_AVGS[defStatKey] ?? 100 : 100;

  let defScore = 0.5 * 12;
  let defTip   = position === 'K' || position === 'DEF'
    ? 'Matchup N/A — scored on projected FP'
    : 'Defense data unavailable — neutral';
  if (oppStat != null) {
    defScore = clamp(0.5 + (oppStat - leagueAvg) / leagueAvg * 2, 0, 1) * 12;
    defTip   = `${opponent} allows ${oppStat} (avg ${leagueAvg})`;
  }
  criteria.push({ label: 'Opponent Defense', score: parseFloat(defScore.toFixed(2)), maxScore: 12, tip: defTip });

  const totalScore = clamp(0.5 + (gameTotal - 45.5) / 12, 0, 1) * 6;
  criteria.push({ label: 'Game Total', score: parseFloat(totalScore.toFixed(2)), maxScore: 6, tip: `O/U ${gameTotal} (avg 45.5)` });

  const homeScore = (isHome ? 0.65 : 0.35) * 2;
  criteria.push({ label: 'Home/Away', score: parseFloat(homeScore.toFixed(2)), maxScore: 2, tip: isHome ? 'Home game' : 'Away game' });

  const tier2 = defScore + totalScore + homeScore;

  return finishScore(player, prop, s, criteria, tier1, projFPBase, { tier2 });
}

// ─── D/ST matchup ─────────────────────────────────────────────────────────────
// player.dst_context comes from the season outlook (attachOutlookContext):
//   oppVsDst  — FP fantasy defenses score per game against this opponent's offense
//   own / opp — per-game sacks + takeaways for this defense / allowed by that offense
// player.opp_implied_pts comes from the betting total + spread; dst_injuries from injuries.js.
function dstMatchup(player, criteria) {
  const ctx = player.dst_context;
  const opp = player.opponent ?? '';
  const pct = (v, max) => parseFloat((clamp(v, 0, 1) * max).toFixed(2));

  // Opponent offense vs fantasy defenses (8)
  let offScore = 0.5, offTip = 'Season data loading — neutral';
  if (ctx?.oppVsDst) {
    const { allowed, leagueAvg, rank, teams } = ctx.oppVsDst;
    offScore = 0.5 + (allowed - leagueAvg) / (Math.abs(leagueAvg) + 5) * 1.2;
    offTip = `${opp} offense gives up ${allowed.toFixed(1)} FP/g to D/STs (#${rank} of ${teams}, avg ${leagueAvg.toFixed(1)})`;
  }
  criteria.push({ label: 'Opponent Offense', score: pct(offScore, 8), maxScore: 8, tip: offTip });

  // Sacks / turnover potential (6)
  let ptScore = 0.5, ptTip = 'Season data loading — neutral';
  if (ctx?.own && ctx?.opp && ctx.avg) {
    const sacks = (ctx.own.sacks + ctx.opp.sacks_allowed) / 2;
    const tos   = (ctx.own.takeaways + ctx.opp.giveaways) / 2;
    ptScore = 0.5 + 0.5 * ((sacks / (ctx.avg.sacks || 1) - 1) + (tos / (ctx.avg.takeaways || 1) - 1));
    ptTip = `~${sacks.toFixed(1)} sacks & ${tos.toFixed(1)} takeaways expected (avg ${ctx.avg.sacks.toFixed(1)} / ${ctx.avg.takeaways.toFixed(1)})`;
  }
  criteria.push({ label: 'Sacks / Turnovers', score: pct(ptScore, 6), maxScore: 6, tip: ptTip });

  // Implied points allowed (4) — fewer opponent points = more D/ST points
  const implied = player.opp_implied_pts;
  const impScore = implied != null ? 0.5 + (22 - implied) / 12 : 0.5;
  criteria.push({
    label: 'Implied Points Allowed', score: pct(impScore, 4), maxScore: 4,
    tip: implied != null ? `${opp} implied for ${implied.toFixed(1)} pts (from total & spread)` : 'No betting line yet — neutral',
  });

  const isHome = player.props?.[0]?.is_home ?? false;
  const homeScore = (isHome ? 0.65 : 0.35) * 2;
  criteria.push({ label: 'Home/Away', score: parseFloat(homeScore.toFixed(2)), maxScore: 2, tip: isHome ? 'Home game' : 'Away game' });

  const tier2 = criteria.slice(-4).reduce((a, c) => a + c.score, 0);

  // Injuries both sides (10) + defense quality (5) replace role/usage, which don't apply to D/ST
  const inj = player.dst_injuries ?? { own_out: [], opp_qb_out: null };
  const injScoreRaw = 0.6 - Math.min(inj.own_out.length, 3) * 0.12 + (inj.opp_qb_out ? 0.3 : 0);
  const injTip = [
    inj.own_out.length ? `Missing ${inj.own_out.slice(0, 3).join(', ')}` : 'No defensive starters out',
    inj.opp_qb_out ? `${opp} QB ${inj.opp_qb_out} out` : null,
  ].filter(Boolean).join(' · ');
  const injC = { label: 'Injuries (both sides)', score: pct(injScoreRaw, 10), maxScore: 10, tip: injTip };

  let qScore = 0.5, qTip = 'Season data loading — neutral';
  if (ctx?.own && ctx.avg) {
    qScore = 0.5 + (ctx.avg.pts_allowed - ctx.own.pts_allowed) / 14;
    qTip = `Allows ${ctx.own.pts_allowed.toFixed(1)} pts/g (avg ${ctx.avg.pts_allowed.toFixed(1)})`;
  }
  const qC = { label: 'Defense Quality', score: pct(qScore, 5), maxScore: 5, tip: qTip };

  return { tier2, tier3Override: { criteria: [injC, qC], score: injC.score + qC.score } };
}

// ─── Kicker matchup ───────────────────────────────────────────────────────────
// Kickers score off their offense's scoring chances and what opponents allow:
//   player.k_context — FP this opponent allows to kickers this season (season outlook)
//   player.implied_pts — own team's implied points from total + spread
function kickerMatchup(player, criteria) {
  const opp = player.opponent ?? '';
  const pct = (v, max) => parseFloat((clamp(v, 0, 1) * max).toFixed(2));

  let oppScore = 0.5, oppTip = 'Season data loading — neutral';
  const m = player.k_context;
  if (m) {
    oppScore = 0.5 + (m.allowed - m.leagueAvg) / Math.max(m.leagueAvg, 1) * 1.2;
    oppTip = `${opp} allows ${m.allowed.toFixed(1)} FP/g to kickers (#${m.rank} of ${m.teams}, avg ${m.leagueAvg.toFixed(1)})`;
  }
  criteria.push({ label: 'Opponent vs Kickers', score: pct(oppScore, 10), maxScore: 10, tip: oppTip });

  const implied = player.implied_pts;
  const impScore = implied != null ? 0.5 + (implied - 22) / 12 : 0.5;
  criteria.push({
    label: 'Team Implied Points', score: pct(impScore, 8), maxScore: 8,
    tip: implied != null ? `${player.team} implied for ${implied.toFixed(1)} pts — more drives, more kicks` : 'No betting line yet — neutral',
  });

  const isHome = player.props?.[0]?.is_home ?? false;
  const homeScore = (isHome ? 0.65 : 0.35) * 2;
  criteria.push({ label: 'Home/Away', score: parseFloat(homeScore.toFixed(2)), maxScore: 2, tip: isHome ? 'Home game' : 'Away game' });

  const tier2 = criteria.slice(-3).reduce((a, c) => a + c.score, 0);

  // Role/usage don't apply to kickers — health is the whole tier
  const injKey = player.injury_key ?? normalizeInjury(player.injury_status);
  const health = injKey ? ({ out: 0, ir: 0, pup: 0, sus: 0, doubtful: 0.1, questionable: 0.5, returning: 0.8 }[injKey] ?? 1) : 1;
  const injC = {
    label: 'Injury Status', score: pct(health, 15), maxScore: 15,
    tip: [injKey ? INJURY_META[injKey].long : 'Healthy', ...(player.injury_reasons ?? [])].join(' · '),
  };
  return { tier2, tier3Override: { criteria: [injC], score: injC.score } };
}

// Tiers 3–4, format bonus, verdict and floor/ceiling — shared by every position.
// `dst` carries D/ST-specific tier-2/3 results so they slot in without forking the model.
function finishScore(player, prop, s, criteria, tier1, projFPBase, { tier2, tier3Override = null }) {
  const position   = player.position   ?? 'WR';
  const depthOrder = player.depth_chart_order ?? (player.is_starter ? 1 : 99);
  const injKey     = player.injury_key ?? normalizeInjury(player.injury_status);
  const snapPct     = prop.snap_pct     ?? null;
  const targetShare = prop.target_share ?? null;

  // ── TIER 3 – Health / Role (15 pts) ──────────────────────────────────────

  // Normalized status — previously IR / PUP / suspended matched none of the
  // checks and scored as fully healthy.
  const INJ_HEALTH = { out: 0, ir: 0, pup: 0, sus: 0, doubtful: 0.1, questionable: 0.45, returning: 0.8 };
  const injMult  = injKey ? (INJ_HEALTH[injKey] ?? 1) : 1;
  const injReasons = player.injury_reasons ?? [];
  if (tier3Override) {
    criteria.push(...tier3Override.criteria);
    const tier3 = tier3Override.score;
    return assemble(player, s, criteria, tier1, tier2, tier3, projFPBase, position);
  }
  const injScore = injMult * 8;
  criteria.push({
    label: 'Injury Status', score: parseFloat(injScore.toFixed(2)), maxScore: 8,
    tip: [injKey ? INJURY_META[injKey].long : 'Healthy', ...injReasons].join(' · '),
  });

  const roleMulti = depthOrder === 1 ? 1.0 : depthOrder === 2 ? 0.5 : 0.15;
  const roleScore = roleMulti * 5;
  criteria.push({
    label: 'Starting Role', score: parseFloat(roleScore.toFixed(2)), maxScore: 5,
    tip: depthOrder === 1 ? 'Confirmed starter' : depthOrder === 2 ? 'Backup (depth 2)' : 'Deep depth chart',
  });

  // Fallback: estimate from player-level volume data when prop doesn't carry usage fields
  // (happens with stale cache or POS_DEFAULTS props). This keeps Grade Breakdown and
  // Player Snapshot showing the same value.
  const catchRateEst = position === 'TE' ? 0.75 : position === 'RB' ? 0.82 : 0.68;
  const estTargetShare = (position !== 'QB' && targetShare == null && player?.proj_rec != null)
    ? Math.min(player.proj_rec / (catchRateEst * 33), 0.45)
    : targetShare;
  const estSnapPct = (position === 'RB' && snapPct == null && player?.proj_rush_yd != null)
    ? Math.min(player.proj_rush_yd / 130, 0.75)
    : snapPct;

  const usageLabel = position === 'QB' ? 'Rushing Volume'
    : position === 'RB' ? 'Snap % / Workload'
    : 'Target Share';

  let usageScore = 0.5 * 2;
  let usageTip   = 'Usage data unavailable';

  if (position === 'QB') {
    const rushYd = player?.proj_rush_yd ?? null;
    if (rushYd != null && rushYd > 5) {
      usageScore = clamp(rushYd / 40, 0, 1) * 2;
      usageTip   = `${Math.round(rushYd)} proj. rush yds — dual-threat upside`;
    } else {
      usageScore = 0.7 * 2;
      usageTip   = 'Projected starter at QB';
    }
  } else if (position === 'RB' && estSnapPct != null) {
    usageScore = clamp(estSnapPct / 0.70, 0, 1) * 2;
    usageTip   = snapPct != null
      ? `Snap % ${Math.round(snapPct * 100)}%`
      : `Snap % ~${Math.round(estSnapPct * 100)}% (est. from rush volume)`;
  } else if (estTargetShare != null) {
    usageScore = clamp(estTargetShare / 0.25, 0, 1) * 2;
    usageTip   = targetShare != null
      ? `Target share ${Math.round(targetShare * 100)}%`
      : `Target share ~${Math.round(estTargetShare * 100)}% (est. from proj. receptions)`;
  }
  criteria.push({ label: usageLabel, score: parseFloat(usageScore.toFixed(2)), maxScore: 2, tip: usageTip });

  const tier3 = injScore + roleScore + usageScore;

  // ── TIER 4 – Situation (5 pts) ────────────────────────────────────────────

  const restScore = (prop.is_back_to_back ? 0.3 : 1.0) * 3;
  criteria.push({ label: 'Rest / Schedule', score: parseFloat(restScore.toFixed(2)), maxScore: 3, tip: prop.is_back_to_back ? 'Short week' : 'Full rest' });

  const trapScore = (prop.trap_warning ? 0.2 : 1.0) * 2;
  criteria.push({ label: 'Trap Warning', score: parseFloat(trapScore.toFixed(2)), maxScore: 2, tip: prop.trap_warning ? 'TRAP: public fade' : 'No trap warning' });

  const tier4 = restScore + trapScore;
  return assemble(player, s, criteria, tier1, tier2, tier3, projFPBase, position, tier4);
}

function assemble(player, s, criteria, tier1, tier2, tier3, projFPBase, position, tier4 = 5) {

  // ── Format Bonus ──────────────────────────────────────────────────────────
  const fmtBonus = formatBonus(position, s);
  if (fmtBonus > 0) {
    const tags = [
      position === 'TE' && s.tePremium                                   ? 'TE Premium' : null,
      position === 'QB' && s.superflex                                    ? 'Superflex'  : null,
      position === 'QB' && s.passTDPts === 6                             ? '6PT TDs'    : null,
      position === 'QB' && !s.superflex && s.flexType === 'RB/WR/TE/QB' ? 'QB Flex'    : null,
      position === 'TE' && ['RB/WR/TE','RB/WR/TE/QB'].includes(s.flexType) ? 'TE Flex' : null,
    ].filter(Boolean).join(' · ');
    criteria.push({
      label: `Format Bonus (${tags})`,
      score: parseFloat(fmtBonus.toFixed(2)),
      maxScore: fmtBonus,
      tip: `+${fmtBonus.toFixed(1)} pts from your league settings`,
    });
  }

  const total   = parseFloat((tier1 + tier2 + tier3 + tier4 + fmtBonus).toFixed(1));
  const grade   = letterGrade(total);
  const verdict = total >= 72 ? 'START' : total >= 52 ? 'FLEX' : 'SIT';

  // ── Floor / Projection / Ceiling ─────────────────────────────────────────
  // Player-specific variance: high-volume players have tighter ranges,
  // boom/bust players have wider ranges. CV derived from projected stats.
  let floor = 0, projection = 0, ceiling = 0;
  if (projFPBase != null && projFPBase > 0) {
    const cv   = computeCV(player);
    floor      = parseFloat(Math.max(0, projFPBase * (1 - cv)).toFixed(1));
    projection = parseFloat(projFPBase.toFixed(1));
    ceiling    = parseFloat((projFPBase * (1 + cv)).toFixed(1));
  }

  return {
    total, grade, verdict,
    tier1: parseFloat(tier1.toFixed(2)),
    tier2: parseFloat(tier2.toFixed(2)),
    tier3: parseFloat(tier3.toFixed(2)),
    tier4: parseFloat(tier4.toFixed(2)),
    criteria,
    projection, ceiling, floor,
    projFPts: projection,
    matchupRating: matchupRatingLabel(tier2),
    scoringFormat: s.scoring,
  };
}

// ─── Head-to-head comparison ──────────────────────────────────────────────────

export function compareStartSit(playerA, propA, playerB, propB, settings) {
  if (!playerA || !propA || !playerB || !propB) return null;
  const s = settings || getLeagueSettings();

  const scoreA = fantasyScore(playerA, propA, s);
  const scoreB = fantasyScore(playerB, propB, s);
  if (!scoreA || !scoreB) return null;

  function dim(label, vA, vB, higherWins = true) {
    let winner = 'tie';
    if (typeof vA === 'number' && typeof vB === 'number') {
      const diff = higherWins ? vA - vB : vB - vA;
      if (diff > 0.01) winner = 'A'; else if (diff < -0.01) winner = 'B';
    }
    return { label, valueA: vA, valueB: vB, winner };
  }

  const posA  = playerA.position ?? 'WR';
  const posB  = playerB.position ?? 'WR';
  const oppA  = playerA.opponent ?? '';
  const oppB  = playerB.opponent ?? '';
  const defKeyA = getDefStatKey(propA.prop_type, posA);
  const defKeyB = getDefStatKey(propB.prop_type, posB);
  const oppStatA = TEAM_STATS[oppA]?.[defKeyA] ?? NFL_LEAGUE_AVGS[defKeyA];
  const oppStatB = TEAM_STATS[oppB]?.[defKeyB] ?? NFL_LEAGUE_AVGS[defKeyB];

  const injA = (playerA.injury_status ?? 'healthy').toLowerCase();
  const injB = (playerB.injury_status ?? 'healthy').toLowerCase();
  function injWeight(inj) {
    if (inj.includes('out'))          return 0;
    if (inj.includes('doubtful'))     return 1;
    if (inj.includes('questionable')) return 2;
    return 3;
  }

  const isHomeA = propA.is_home ?? false;
  const isHomeB = propB.is_home ?? false;

  // Human-readable health & role label (replaces raw tier3 decimal like "14.63")
  function healthRoleLabel(player) {
    const depth = player.depth_chart_order ?? 99;
    const inj   = (player.injury_status ?? 'healthy').toLowerCase();
    const status = inj === 'healthy' ? '' : ` (${inj})`;
    if (depth === 1) return `Starter${status}`;
    if (depth === 2) return `Backup${status}`;
    if (depth <= 4) return `Depth ${depth}${status}`;
    return `Depth${status}`;
  }

  // For usage: RBs are measured by snap%, receivers by target share.
  // QBs don't have a meaningful target share — show N/A instead of 0.
  // Situation Score (tier4) is omitted — it never varies in NFL since there
  // are no back-to-back games and we have no live trap-warning data.
  function usageValue(player, prop) {
    if (player.position === 'QB') return null;
    if (player.position === 'RB') return prop.snap_pct ?? null;
    return prop.target_share ?? null;
  }
  function usageDisplay(player, val) {
    if (player.position === 'QB') return 'N/A';
    if (val == null || val === 0) return '—';
    if (player.position === 'RB') return `${Math.round(val * 100)}% snaps`;
    return `${Math.round(val * 100)}% tgt`;
  }

  const usageA = usageValue(playerA, propA);
  const usageB = usageValue(playerB, propB);
  const bothQB = posA === 'QB' && posB === 'QB';
  const usageLabel = bothQB ? 'Target Share'
    : (posA === 'RB' || posB === 'RB') ? 'Snap % / Target Share'
    : 'Target Share';

  const dimensions = [
    dim('Fantasy Score',   scoreA.total,             scoreB.total),
    dim('Grade',           scoreA.total,             scoreB.total),
    dim('Projected FP',    scoreA.projection,        scoreB.projection),
    dim('Ceiling',         scoreA.ceiling,           scoreB.ceiling),
    dim('Matchup',         oppStatA,                 oppStatB),
    dim('Game Total',      propA.game_total ?? 45.5, propB.game_total ?? 45.5),
    dim(usageLabel,        usageA ?? 0,              usageB ?? 0),
    dim('Injury Status',   injWeight(injA),           injWeight(injB)),
    dim('Home/Away',       isHomeA ? 1 : 0,          isHomeB ? 1 : 0),
    dim('Floor',           scoreA.floor,             scoreB.floor),
    dim('Health & Role',   scoreA.tier3,             scoreB.tier3),
  ];

  dimensions[1] = { label: 'Grade', valueA: scoreA.grade, valueB: scoreB.grade,
    winner: scoreA.total > scoreB.total ? 'A' : scoreA.total < scoreB.total ? 'B' : 'tie' };
  dimensions[4] = { label: 'Matchup', valueA: scoreA.matchupRating, valueB: scoreB.matchupRating,
    winner: scoreA.tier2 > scoreB.tier2 ? 'A' : scoreA.tier2 < scoreB.tier2 ? 'B' : 'tie' };
  // Usage: show formatted string values, not raw decimals
  dimensions[6] = { label: usageLabel, valueA: usageDisplay(playerA, usageA), valueB: usageDisplay(playerB, usageB),
    winner: (usageA ?? 0) > (usageB ?? 0) ? 'A' : (usageA ?? 0) < (usageB ?? 0) ? 'B' : 'tie' };
  dimensions[7] = { label: 'Injury Status', valueA: playerA.injury_status ?? 'Healthy', valueB: playerB.injury_status ?? 'Healthy',
    winner: injWeight(injA) > injWeight(injB) ? 'A' : injWeight(injA) < injWeight(injB) ? 'B' : 'tie' };
  dimensions[8] = { label: 'Home/Away', valueA: isHomeA ? 'Home' : 'Away', valueB: isHomeB ? 'Home' : 'Away',
    winner: (isHomeA && !isHomeB) ? 'A' : (!isHomeA && isHomeB) ? 'B' : 'tie' };
  // Health & Role: show human-readable label instead of raw tier3 decimal
  dimensions[10] = { label: 'Health & Role', valueA: healthRoleLabel(playerA), valueB: healthRoleLabel(playerB),
    winner: scoreA.tier3 > scoreB.tier3 ? 'A' : scoreA.tier3 < scoreB.tier3 ? 'B' : 'tie' };

  const aWins     = dimensions.filter(d => d.winner === 'A').length;
  const bWins     = dimensions.filter(d => d.winner === 'B').length;
  const scoreDiff = Math.abs(scoreA.total - scoreB.total);

  // Always pick a winner — even a 1-point edge is an edge.
  // Tiebreaker when category wins are equal: fantasy score → projection → ceiling.
  let winnerKey;
  if      (aWins > bWins)                   winnerKey = 'A';
  else if (bWins > aWins)                   winnerKey = 'B';
  else if (scoreA.total > scoreB.total)     winnerKey = 'A';
  else if (scoreB.total > scoreA.total)     winnerKey = 'B';
  else if (scoreA.projection >= scoreB.projection) winnerKey = 'A';
  else                                       winnerKey = 'B';

  const confidence = scoreDiff >= 12 ? 'High' : scoreDiff >= 6 ? 'Medium' : 'Low';
  // More useful label when the margin is narrow
  const edgeLabel  = scoreDiff >= 12 ? 'Strong Start'
                   : scoreDiff >= 6  ? 'Clear Edge'
                   : scoreDiff >= 2  ? 'Slight Edge'
                   : 'Lean';

  const wPlayer = winnerKey === 'A' ? playerA : playerB;
  const lPlayer = winnerKey === 'A' ? playerB : playerA;
  const wScore  = winnerKey === 'A' ? scoreA  : scoreB;
  const lScore  = winnerKey === 'A' ? scoreB  : scoreA;
  const wProp   = winnerKey === 'A' ? propA   : propB;
  const lProp   = winnerKey === 'A' ? propB   : propA;
  const wIsHome = winnerKey === 'A' ? isHomeA : isHomeB;
  const lIsHome = winnerKey === 'A' ? isHomeB : isHomeA;

  const reasoning = [];

  if (scoreDiff >= 6) {
    reasoning.push(`${wPlayer.player_name} holds a ${scoreDiff.toFixed(1)}-point fantasy score advantage (${wScore.total} vs ${lScore.total}).`);
  } else {
    // Close matchup — surface the specific differentiating factors
    const gtW = wProp.game_total ?? 45.5;
    const gtL = lProp.game_total ?? 45.5;
    const gtGap = gtW - gtL;

    // 1. Game-total gap is the clearest market signal
    if (Math.abs(gtGap) >= 4) {
      if (gtGap > 0) {
        reasoning.push(`${wPlayer.player_name}'s game has a ${gtW} O/U vs ${gtL} — ${gtGap.toFixed(1)} more expected points creates more scoring opportunities.`);
      } else {
        reasoning.push(`${lPlayer.player_name} gets the higher O/U (${gtL} vs ${gtW}), but ${wPlayer.player_name} still edges out on overall score and projection.`);
      }
    }

    // 2. Matchup quality
    if (wScore.matchupRating !== lScore.matchupRating) {
      reasoning.push(`${wPlayer.player_name} draws a ${wScore.matchupRating} matchup vs ${lPlayer.player_name}'s ${lScore.matchupRating} — a real edge in ceiling.`);
    }

    // 3. Projection gap
    const projDiff = wScore.projection - lScore.projection;
    if (projDiff >= 1) {
      reasoning.push(`${wPlayer.player_name} projects ${wScore.projection} FP vs ${lScore.projection} — a ${projDiff.toFixed(1)}-point individual output edge.`);
    }

    // 4. Usage
    const uW = usageValue(wPlayer, wProp);
    const uL = usageValue(lPlayer, lProp);
    if (uW != null && uL != null && Math.abs(uW - uL) >= 0.03) {
      const label = wPlayer.position === 'RB' ? 'snap share' : 'target share';
      reasoning.push(`${wPlayer.player_name} has the higher ${label} (${Math.round(uW * 100)}% vs ${Math.round(uL * 100)}%) — volume is the most consistent predictor.`);
    }

    // 5. Home field when other factors are tied
    if (wIsHome && !lIsHome && reasoning.length < 2) {
      reasoning.push(`${wPlayer.player_name} plays at home — historically worth ~1–2 extra FP on volume and efficiency.`);
    }

    // 6. Ceiling edge
    if (reasoning.length < 2 && wScore.ceiling - lScore.ceiling >= 2) {
      reasoning.push(`${wPlayer.player_name} has the higher ceiling (${wScore.ceiling} vs ${lScore.ceiling}) — more boom-week upside in a GPP or must-win spot.`);
    }

    // Absolute fallback — always say something specific
    if (reasoning.length === 0) {
      reasoning.push(`${wPlayer.player_name} has a marginal overall score edge (${wScore.total} vs ${lScore.total}) — nearly identical outlook but the data gives a slight lean.`);
    }
  }

  // Injury flag
  if (injA !== injB && (injA !== 'healthy' || injB !== 'healthy')) {
    const concern = injA !== 'healthy' ? playerA.player_name : playerB.player_name;
    const status  = injA !== 'healthy' ? injA : injB;
    reasoning.push(`Injury flag: ${concern} is listed as ${status} — confirm active status before locking in.`);
  }

  // Clear bottom-line recommendation
  const closerNote = confidence === 'Low' ? ` — ${edgeLabel.toLowerCase()}, but a lean is still a lean` : '';
  reasoning.push(`Start ${wPlayer.player_name}${closerNote}.`);

  return { winner: winnerKey, dimensions, reasoning, confidence, edgeLabel, scoreA, scoreB };
}

// ─── Rankings ─────────────────────────────────────────────────────────────────

const PRIMARY_PROP_TYPE = {
  QB:  'passing_yards',
  RB:  'rushing_yards',
  WR:  'receiving_yards',
  TE:  'receiving_yards',
  K:   'field_goal_attempts',
  DEF: 'points_allowed',
};

// Score all players at one position, sort by total, then assign START/FLEX/SIT
// by rank within the position group (not by raw score thresholds).
// This means the top-N projected starters leaguewide always get START regardless
// of how the 0-100 score distributes — fixing compression in mixed "All" views.
function scorePosition(players, position, s) {
  const scale  = (s.leagueSize ?? 12) / 12;
  const startN = Math.round(STARTER_COUNTS[position] * scale);
  let   flexN  = Math.round(FLEX_COUNTS[position]    * scale);
  // QBs can only occupy FLEX slots when the league explicitly enables it.
  if (position === 'QB' && !s.superflex && s.flexType !== 'RB/WR/TE/QB') {
    flexN = 0;
  }

  const scored = players
    .filter(p => p.position === position)
    .map(player => {
      const primaryType = PRIMARY_PROP_TYPE[position] ?? 'receiving_yards';
      const prop = (player.props ?? []).find(p => p.prop_type === primaryType)
        ?? (player.props ?? [])[0];
      if (!prop) return null;

      const score = fantasyScore(player, prop, s);
      if (!score) return null;

      return { player, prop, score };
    })
    .filter(Boolean)
    .sort((a, b) => (b.score?.total ?? 0) - (a.score?.total ?? 0));

  // Assign verdict by position rank, not by score cutoff.
  // rankPlayers() merges these after the fact; the verdict survives unchanged.
  return scored.map((entry, idx) => {
    const rank    = idx + 1;
    const verdict = rank <= startN ? 'START' : rank <= startN + flexN ? 'FLEX' : 'SIT';
    return { ...entry, posRank: rank, score: { ...entry.score, verdict } };
  });
}

export function rankPlayers(players, position = 'all', settings) {
  const s = settings || getLeagueSettings();

  // For "All" tab: explicitly run per-position and merge.
  // This guarantees the same code path as each individual position tab —
  // same prop selection, same PAR normalization, same results.
  const positions = position === 'all' ? ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'] : [position];

  return positions
    .flatMap(pos => scorePosition(players, pos, s))
    .sort((a, b) => (b.score?.total ?? 0) - (a.score?.total ?? 0));
}

export function rankWaiverWire(players, position = 'all', settings) {
  const s = settings || getLeagueSettings();
  const positions = position === 'all' ? ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'] : [position];

  return positions
    .flatMap(pos =>
      players
        .filter(p => p.position === pos)
        .map(player => {
          const primaryType = PRIMARY_PROP_TYPE[pos] ?? 'receiving_yards';
          const prop = (player.props ?? []).find(p => p.prop_type === primaryType)
            ?? (player.props ?? [])[0];
          if (!prop) return null;

          const base = fantasyScore(player, prop, s);
          const opportunityBoost = player.waiver_priority === 'high'   ? 15
                                 : player.waiver_priority === 'medium' ?  8
                                 : player.is_handcuff                  ?  5 : 0;
          const injuryUpside = player.injury_upside ? 10 : 0;
          const waiverTotal  = Math.min(100, (base?.total ?? 0) + opportunityBoost + injuryUpside);

          return {
            player, prop,
            score: { ...base, total: parseFloat(waiverTotal.toFixed(1)), waiverBoost: opportunityBoost + injuryUpside },
            waiverReason:   player.waiver_reason   ?? null,
            injuryUpside:   player.injury_upside   ?? null,
            isHandcuff:     player.is_handcuff     ?? false,
            waiverPriority: player.waiver_priority ?? 'low',
          };
        })
        .filter(Boolean)
    )
    .sort((a, b) => (b.score?.total ?? 0) - (a.score?.total ?? 0));
}

// ─── Model Confidence ─────────────────────────────────────────────────────────
// Measures how many secondary criteria align with the verdict direction.
// Returns 'high' | 'medium' | 'low'
export function computeConfidence(score) {
  if (!score?.criteria?.length) return null;
  const proj = score.criteria.find(c => c.label === 'Projected Fantasy Points');
  if (!proj || proj.score <= 5) return 'low';

  const secondary = score.criteria.filter(
    c => c.label !== 'Projected Fantasy Points' && !c.label.startsWith('Format Bonus')
  );
  if (!secondary.length) return 'medium';

  const positiveSignals = secondary.filter(c => c.maxScore > 0 && c.score / c.maxScore >= 0.55).length;
  const rawRatio = positiveSignals / secondary.length;

  // For SIT verdicts, confidence comes from negative alignment
  const alignedRatio = score.verdict === 'SIT' ? 1 - rawRatio : rawRatio;

  if (alignedRatio >= 0.60) return 'high';
  if (alignedRatio >= 0.38) return 'medium';
  return 'low';
}
