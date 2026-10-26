// ── My Team analysis: lineups, roster strength, advice, trades, matchups ──────
// Everything here works off real league rosters (league connection), this week's
// injury-adjusted projections, and rest-of-season values (rosRankings). No data
// is invented: players we have no projection for count as 0 and are flagged.

import { matchupFor, difficultyLabel } from './fantasyOutlook';
import { isOutType, INJURY_META } from './injuries';

export const SLOT_ELIGIBLE = {
  QB: ['QB'], RB: ['RB'], WR: ['WR'], TE: ['TE'], K: ['K'], DEF: ['DEF'],
  FLEX: ['RB', 'WR', 'TE'], WRRB_FLEX: ['RB', 'WR'], REC_FLEX: ['WR', 'TE'],
  SUPER_FLEX: ['QB', 'RB', 'WR', 'TE'],
};
export const SLOT_LABEL = {
  FLEX: 'FLEX', WRRB_FLEX: 'W/R', REC_FLEX: 'W/T', SUPER_FLEX: 'SFLEX', DEF: 'D/ST',
};
export const TRADE_POSITIONS = ['QB', 'RB', 'WR', 'TE'];

// Weekly boom/bust spread by position (std dev as a share of projection)
const POS_CV = { QB: 0.28, RB: 0.45, WR: 0.55, TE: 0.6, K: 0.4, DEF: 0.6 };
const NEXT_MAN_SHARE = 0.55;

// ── Context helpers ───────────────────────────────────────────────────────────
// ctx = { playersById, index, rosIdx, settings, slots, trendIndex, rostered, outlook, teams }

export function positionOf(ctx, id) {
  return ctx.playersById[id]?.position ?? ctx.index?.[id]?.p ?? null;
}
export function nameOf(ctx, id) {
  return ctx.playersById[id]?.player_name ?? ctx.index?.[id]?.n ?? `Player ${id}`;
}

// This week's projected points in the league's format (6-pt passing TDs adjusted)
export function weeklyPoints(ctx, id) {
  const p = ctx.playersById[id];
  if (!p) return 0;
  const s = ctx.settings ?? {};
  let pts = s.scoring === 'ppr' ? p.proj_pts_ppr
    : s.scoring === 'half_ppr' ? (p.proj_pts_half_ppr ?? p.proj_pts_ppr)
    : (p.proj_pts_std ?? p.proj_pts_ppr);
  if (pts == null) return 0;
  if (p.position === 'QB' && s.passTDPts === 6 && p.proj_pass_td) pts += p.proj_pass_td * 2;
  return Math.round(pts * 10) / 10;
}
export function rosPerGame(ctx, id) { return ctx.rosIdx[id]?.perGame ?? 0; }
export function rosTotal(ctx, id)   { return ctx.rosIdx[id]?.rosPoints ?? 0; }

// ── Lineup solver ─────────────────────────────────────────────────────────────
// Exact: take players best-first and seat each one, re-seating already-placed
// players along an augmenting path when that frees a slot. Because a player's
// value doesn't depend on which slot he fills, best-first + augmenting paths is
// optimal (transversal matroid) — unlike slot-by-slot greedy, which can strand a
// slot when flexes overlap (e.g. W/R and W/T both wanting the same WR).
export function optimalLineup(ctx, ids, valueOf, slots) {
  const pool = ids.map(id => ({ id, pos: positionOf(ctx, id), value: valueOf(id) }))
    .filter(p => p.pos)
    .sort((a, b) => b.value - a.value);
  const seats = slots.map((slot, i) => ({ slot, i, elig: SLOT_ELIGIBLE[slot] ?? [] })).filter(s => s.elig.length);
  const owner = new Array(seats.length).fill(-1); // seat → pool index

  const place = (pi, seen) => {
    for (let si = 0; si < seats.length; si++) {
      if (seen[si] || !seats[si].elig.includes(pool[pi].pos)) continue;
      seen[si] = true;
      if (owner[si] === -1 || place(owner[si], seen)) { owner[si] = pi; return true; }
    }
    return false;
  };
  for (let pi = 0; pi < pool.length; pi++) {
    if (!owner.includes(-1)) break;
    place(pi, new Array(seats.length).fill(false));
  }

  // Cosmetic: when two seated players could swap slots, put the better one in the
  // earlier slot (QB before SUPER_FLEX, RB before FLEX) so lineups read naturally.
  for (let changed = true; changed;) {
    changed = false;
    for (let a = 0; a < seats.length; a++) for (let b = a + 1; b < seats.length; b++) {
      const pa = owner[a], pb = owner[b];
      if (pb === -1 || (pa !== -1 && pool[pa].value >= pool[pb].value)) continue;
      if (!seats[a].elig.includes(pool[pb].pos) || (pa !== -1 && !seats[b].elig.includes(pool[pa].pos))) continue;
      owner[a] = pb; owner[b] = pa; changed = true;
    }
  }

  const used = new Set(owner.filter(x => x !== -1));
  const filled = seats.map((s, si) => {
    const p = owner[si] === -1 ? null : pool[owner[si]];
    return { slot: s.slot, i: s.i, id: p?.id ?? null, value: p?.value ?? 0 };
  });
  return {
    starters: filled,
    bench: pool.filter((_, pi) => !used.has(pi)).map(p => p.id),
    total: Math.round(filled.reduce((a, s) => a + s.value, 0) * 10) / 10,
  };
}

// ── Roster strength ───────────────────────────────────────────────────────────
// Demand per position = dedicated slots + a share of each flex it can fill.
function positionDemand(slots) {
  const d = Object.fromEntries(TRADE_POSITIONS.map(p => [p, 0]));
  for (const slot of slots) {
    const elig = (SLOT_ELIGIBLE[slot] ?? []).filter(p => d[p] != null);
    elig.forEach(p => { d[p] += 1 / elig.length; });
  }
  return d;
}

/** Per-team, per-position strength from ROS per-game values. */
export function teamProfiles(ctx) {
  const demand = positionDemand(ctx.slots);
  const raw = ctx.teams.map(team => {
    const byPos = {};
    for (const pos of TRADE_POSITIONS) {
      const ids = team.playerIds
        .filter(id => positionOf(ctx, id) === pos)
        .sort((a, b) => rosPerGame(ctx, b) - rosPerGame(ctx, a));
      const k = Math.max(1, Math.ceil(demand[pos]));
      const starters = ids.slice(0, k);
      byPos[pos] = {
        ids, k,
        strength: starters.reduce((a, id) => a + rosPerGame(ctx, id), 0),
        weakestStarter: starters.length >= k ? rosPerGame(ctx, starters[k - 1]) : 0,
        weakestStarterId: starters[k - 1] ?? null,
        nextUp: rosPerGame(ctx, ids[k] ?? null),
        nextUpId: ids[k] ?? null,
      };
    }
    return { id: team.id, name: team.name, owner: team.owner, byPos };
  });

  // Compare with the league median; "Deep" also requires a startable bench piece.
  for (const pos of TRADE_POSITIONS) {
    const med = median(raw.map(t => t.byPos[pos].strength));
    const medWeakest = median(raw.map(t => t.byPos[pos].weakestStarter));
    for (const t of raw) {
      const b = t.byPos[pos];
      b.ratio = med > 0 ? b.strength / med : 1;
      const benchStarter = b.nextUp >= medWeakest * 0.9 && b.nextUp > 0;
      b.label = (b.ratio >= 1.12 && benchStarter) || (b.ratio >= 1.25) ? 'Deep'
        : b.ratio <= 0.85 ? 'Thin' : 'Solid';
      b.leagueWeakest = medWeakest;
    }
  }
  return raw;
}

function median(arr) {
  const v = arr.filter(x => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return 0;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

export function needsAndSurplus(profile) {
  const entries = TRADE_POSITIONS.map(pos => ({ pos, ...profile.byPos[pos] }));
  let needs = entries.filter(e => e.label === 'Thin').map(e => e.pos);
  let surplus = entries.filter(e => e.label === 'Deep').map(e => e.pos);
  // Every roster has a relative weak spot / strong spot even if nothing is extreme
  if (!needs.length) needs = [entries.reduce((a, b) => (b.ratio < a.ratio ? b : a)).pos];
  if (!surplus.length) {
    const best = entries.reduce((a, b) => (b.ratio > a.ratio ? b : a));
    if (best.ratio > 1 && best.nextUp > 0 && !needs.includes(best.pos)) surplus = [best.pos];
  }
  return { needs, surplus: surplus.filter(p => !needs.includes(p)) };
}

// ── Advice ────────────────────────────────────────────────────────────────────
export function sellCandidates(ctx, team) {
  const out = [];
  for (const id of team.playerIds) {
    const pos = positionOf(ctx, id);
    const ros = ctx.rosIdx[id];
    if (!TRADE_POSITIONS.includes(pos) || !ros) continue;
    const trend = ctx.trendIndex[id];
    let reason = null;
    if (trend?.tags?.includes('sell_high') && trend.fpoe > 0) {
      reason = `Scoring ${trend.fpoe} FP/g more than his usage supports — sell before it regresses`;
    } else if (ros.sos?.grade === 'hard' && ros.sos.rank > ros.sos.of * 0.8 && ros.rank <= 30) {
      reason = `Brutal remaining schedule (#${ros.sos.rank} of ${ros.sos.of} ${pos}s) — his value peaks now`;
    } else if ((trend?.momentum ?? 0) <= -25 && ros.rank <= 36) {
      reason = `Usage trending down (momentum ${trend.momentum}) while he’s still valued as a starter`;
    } else if (ctx.playersById[id]?.role_bump_from && ros.rank <= 36) {
      reason = `Value inflated while ${ctx.playersById[id].role_bump_from} is out — sell before he returns`;
    }
    if (reason) out.push({ id, pos, value: ros.rosPoints, reason });
  }
  return out.sort((a, b) => b.value - a.value).slice(0, 4);
}

export function handcuffs(ctx, team) {
  const out = [];
  const live = Object.values(ctx.playersById);
  for (const id of team.playerIds) {
    const starter = ctx.playersById[id];
    const ros = ctx.rosIdx[id];
    if (starter?.position !== 'RB' || (starter.depth_chart_order ?? 99) !== 1 || !ros || ros.rank > 40) continue;
    const backup = live
      .filter(p => p.team === starter.team && p.position === 'RB' && p.id !== starter.id && !isOutType(p.injury_key))
      .sort((a, b) => (a.depth_chart_order ?? 99) - (b.depth_chart_order ?? 99))[0];
    if (!backup) continue;
    const bid = String(backup.id);
    const owner = ctx.teams.find(t => t.playerIds.includes(bid));
    const inherit = Math.round(ros.perGame * NEXT_MAN_SHARE * 10) / 10;
    const status = !owner ? 'free' : owner.id === team.id ? 'owned' : 'taken';
    out.push({
      id: bid,
      starterId: String(id),
      status,
      ownerName: owner?.name ?? null,
      reason: `Backs up ${starter.player_name} — would inherit ~${inherit} FP/g if he misses time` +
        (status === 'free' ? '; available on waivers' : status === 'owned' ? '; already on your roster' : `; rostered by ${owner.name}`),
    });
  }
  const rank = { free: 0, taken: 1, owned: 2 };
  return out.sort((a, b) => rank[a.status] - rank[b.status]);
}

export function tradeTargets(ctx, profiles, myTeamId) {
  const mine = profiles.find(p => p.id === myTeamId);
  const me = ctx.teams.find(t => t.id === myTeamId);
  if (!mine || !me) return [];
  const { needs, surplus } = needsAndSurplus(mine);
  const base = lineupWithIds(ctx, me.playerIds);
  const out = [];
  for (const other of profiles) {
    if (other.id === myTeamId) continue;
    const theirs = needsAndSurplus(other);
    const fit = theirs.needs.filter(p => surplus.includes(p));
    for (const pos of TRADE_POSITIONS) {
      const them = other.byPos[pos];
      for (const id of them.ids.slice(0, them.k + 1)) {
        // A team that isn't deep won't give up its best player at the position
        if (them.label !== 'Deep' && id === them.ids[0]) continue;
        // Real lineup gain (handles flex/superflex): add him, re-solve, compare
        const after = lineupWithIds(ctx, [...me.playerIds, id]);
        const gain = after.total - base.total;
        if (gain < 1) continue;
        const replaced = base.ids.filter(x => !after.ids.includes(x));
        const isNeed = needs.includes(pos);
        const score = gain * (isNeed ? 1.3 : 1) * (fit.length ? 1.4 : 1) * (them.label === 'Deep' ? 1.2 : 1);
        const why = them.label === 'Deep' && fit.length
          ? `${other.name} is deep at ${pos} and thin at ${fit.join('/')} — your ${fit.join('/')} depth fits`
          : them.label === 'Deep'
            ? `${other.name} is deep at ${pos} and can spare him`
            : fit.length
              ? `${other.name} needs ${fit.join('/')}, where you have depth`
              : `${other.name} could move him for the right offer`;
        const impact = replaced.length
          ? `He’d start over ${replaced.map(x => nameOf(ctx, x)).join(', ')}`
          : `He’d fill an empty lineup spot`;
        out.push({
          id, pos, teamId: other.id, teamName: other.name, score, fit,
          reason: `${why}. ${impact} (+${gain.toFixed(1)} FP/g ROS).`,
        });
      }
    }
  }
  const seen = new Set();
  return out.sort((a, b) => b.score - a.score).filter(t => !seen.has(t.id) && seen.add(t.id)).slice(0, 6);
}

function lineupWithIds(ctx, ids) {
  const l = optimalLineup(ctx, ids, id => rosPerGame(ctx, id), ctx.slots.filter(sl => sl !== 'K' && sl !== 'DEF'));
  return { total: l.total, ids: l.starters.map(st => st.id).filter(Boolean) };
}

// ── Trade engine ──────────────────────────────────────────────────────────────
// One fairness rule used everywhere (suggested trades, trade-away, targets, builder):
//   • my starting lineup (ROS FP/game) improves
//   • theirs doesn't get meaningfully worse (≥ −THEIR_LOSS_OK)
//   • ROS value exchanged is within a sane band — 1-for-1 ≈ even; the side
//     sending two players pays a consolidation premium (it gets depth, not a stud)
const THEIR_LOSS_OK = 0.3;
const MY_MIN_GAIN   = 0.3;
const BAND = { 1: [0.87, 1.15], 2: [1.0, 1.3] };

function lineupValue(ctx, ids) {
  return optimalLineup(ctx, ids, id => rosPerGame(ctx, id), ctx.slots.filter(s => s !== 'K' && s !== 'DEF')).total;
}

// Per-call cache of each team's current lineup value (the expensive part)
function baseLineups(ctx) {
  const cache = new Map();
  return team => {
    if (!cache.has(team.id)) cache.set(team.id, lineupValue(ctx, team.playerIds));
    return cache.get(team.id);
  };
}

export function fairnessLabel(valueGive, valueGet) {
  const r = valueGive / Math.max(valueGet, 1);
  if (Math.abs(r - 1) <= 0.08) return { label: 'Even value', tone: 'even' };
  return r > 1
    ? { label: `You add ${Math.round((r - 1) * 100)}%`, tone: 'over' }
    : { label: `You save ${Math.round((1 - r) * 100)}%`, tone: 'under' };
}

// Raw numbers for a package, no fairness gates.
function measure(ctx, base, me, them, give, get) {
  const S = give.reduce((a, id) => a + rosTotal(ctx, id), 0);
  const V = get.reduce((a, id) => a + rosTotal(ctx, id), 0);
  if (V <= 0 || S <= 0) return null;
  const myAfter = lineupValue(ctx, [...me.playerIds.filter(id => !give.includes(id)), ...get]);
  const theirAfter = lineupValue(ctx, [...them.playerIds.filter(id => !get.includes(id)), ...give]);
  const myGain = myAfter - base(me);
  const theirGain = theirAfter - base(them);
  const [lo, hi] = BAND[Math.min(give.length, 2)];
  return {
    teamId: them.id, teamName: them.name, give, get,
    valueGive: Math.round(S), valueGet: Math.round(V),
    my:    { before: base(me), after: myAfter, gain: Math.round(myGain * 10) / 10 },
    their: { before: base(them), after: theirAfter, gain: Math.round(theirGain * 10) / 10 },
    fairness: fairnessLabel(S, V),
    ratio: S / V, lo, hi, myGainRaw: myGain, theirGainRaw: theirGain,
    score: Math.min(myGain, theirGain + 1.5) + Math.min(myGain, 4) * 0.25 - Math.abs(S - V) / V,
  };
}

function isFair(m) {
  return m && m.myGainRaw >= MY_MIN_GAIN && m.theirGainRaw >= -THEIR_LOSS_OK && m.ratio >= m.lo && m.ratio <= m.hi;
}

/** Evaluate me giving `give` to `them` for `get`. Returns null if not fair. */
function evaluate(ctx, base, me, them, give, get) {
  const m = measure(ctx, base, me, them, give, get);
  return isFair(m) ? m : null;
}

// When nothing passes the fairness rule, the "most realistic" offer is the one
// that misses it by the least: still helps me, costs them the least lineup value,
// and keeps the value swap closest to the band. `gaps` says exactly what's off.
function closestOffer(measured) {
  const helpful = measured.filter(m => m && m.myGainRaw > 0);
  const pool = helpful.length ? helpful : measured.filter(Boolean);
  if (!pool.length) return null;
  const miss = m =>
    Math.max(0, -m.theirGainRaw - THEIR_LOSS_OK) * 3 +
    Math.max(0, m.lo - m.ratio, m.ratio - m.hi) * 8 +
    Math.max(0, MY_MIN_GAIN - m.myGainRaw);
  const best = [...pool].sort((a, b) => miss(a) - miss(b) || b.myGainRaw - a.myGainRaw)[0];
  const gaps = [];
  if (best.theirGainRaw < -THEIR_LOSS_OK) gaps.push(`${best.teamName}’s lineup drops ${Math.abs(best.their.gain)} FP/g — expect them to ask for a sweetener`);
  if (best.ratio > best.hi) gaps.push(`You’d send ${Math.round((best.ratio - 1) * 100)}% more ROS value than you get`);
  if (best.ratio < best.lo) gaps.push(`You’d get ${Math.round((1 / best.ratio - 1) * 100)}% more ROS value than you send — they’ll likely counter`);
  if (best.myGainRaw < MY_MIN_GAIN) gaps.push(best.myGainRaw > 0 ? 'Only a small upgrade to your lineup' : 'Wouldn’t improve your starting lineup');
  return { ...best, closest: true, gaps, fairness: { label: 'Stretch offer', tone: 'stretch' } };
}

// My tradeable pieces: real ROS value, skill positions, best first
function myPieces(ctx, me, limit = 12) {
  return me.playerIds
    .filter(id => TRADE_POSITIONS.includes(positionOf(ctx, id)) && rosTotal(ctx, id) > 0)
    .sort((a, b) => rosTotal(ctx, b) - rosTotal(ctx, a))
    .slice(0, limit);
}

function packagesFrom(pieces) {
  const out = [];
  for (let i = 0; i < pieces.length; i++) {
    out.push([pieces[i]]);
    for (let j = i + 1; j < pieces.length; j++) out.push([pieces[i], pieces[j]]);
  }
  return out;
}

// Best fair offers for one target; with `fallback`, the closest realistic offer
// when none are fair. Drops padded packages (a smaller one already works).
function offersFor(ctx, base, me, them, targetId, pkgs, limit = 3, fallback = false) {
  const measured = pkgs.map(pkg => measure(ctx, base, me, them, pkg, [String(targetId)]));
  const found = measured.filter(isFair).sort((a, b) => b.score - a.score);
  const lean = found
    .filter(o => !found.some(x => x !== o && x.give.length < o.give.length && x.give.every(id => o.give.includes(id))))
    .slice(0, limit);
  if (lean.length || !fallback) return lean;
  const c = closestOffer(measured);
  return c ? [c] : [];
}

function describeOffer(ctx, o, profiles) {
  const mine = needsAndSurplus(profiles.find(p => p.id === ctx.myTeamId) ?? profiles[0]);
  const theirs = needsAndSurplus(profiles.find(p => p.id === o.teamId));
  const givePos = [...new Set(o.give.map(id => positionOf(ctx, id)))];
  const getPos = positionOf(ctx, o.get[0]);
  const parts = [];
  if (givePos.some(p => mine.surplus.includes(p))) parts.push(`deals from your ${givePos.filter(p => mine.surplus.includes(p)).join('/')} surplus`);
  if (mine.needs.includes(getPos)) parts.push(`fills your ${getPos} need`);
  const fills = givePos.filter(p => theirs.needs.includes(p));
  if (fills.length) parts.push(`gives ${o.teamName} the ${fills.join('/')} help they need`);
  if (!o.closest) parts.push(o.their.gain >= 0.3 ? 'improves their lineup too' : 'about lineup-neutral for them');
  return parts.join(' · ');
}

/** Position-strength labels before/after an offer, for both sides (display only). */
export function offerLabels(ctx, myTeamId, o) {
  const after = ctx.teams.map(t => (t.id === myTeamId
    ? { ...t, playerIds: [...t.playerIds.filter(id => !o.give.includes(id)), ...o.get] }
    : t.id === o.teamId
      ? { ...t, playerIds: [...t.playerIds.filter(id => !o.get.includes(id)), ...o.give] }
      : t));
  const labels = (teams, id) => {
    const p = teamProfiles({ ...ctx, teams }).find(t => t.id === id);
    return Object.fromEntries(TRADE_POSITIONS.map(pos => [pos, p.byPos[pos].label]));
  };
  return {
    myBefore: labels(ctx.teams, myTeamId), myAfter: labels(after, myTeamId),
    theirBefore: labels(ctx.teams, o.teamId), theirAfter: labels(after, o.teamId),
  };
}

/** Offers for one specific player (manual builder). */
export function buildTradeOffers(ctx, myTeamId, targetId) {
  const me = ctx.teams.find(t => t.id === myTeamId);
  const them = ctx.teams.find(t => t.playerIds.includes(String(targetId)));
  if (!me || !them || them.id === me.id) return { offers: [], them: null };
  if (rosTotal(ctx, targetId) <= 0) return { offers: [], them, error: 'No rest-of-season projection for this player yet.' };
  const base = baseLineups(ctx);
  const profiles = teamProfiles(ctx);
  const offers = offersFor(ctx, base, me, them, targetId, packagesFrom(myPieces(ctx, me, 14)), 3, true)
    .map(o => ({ ...o, reason: describeOffer({ ...ctx, myTeamId }, o, profiles) }));
  return { offers, them };
}

/**
 * Whole-league trade plan for my team:
 *   needs / surplus           where I'm thin / deep (vs league median)
 *   targetsByPos[pos]         players on other teams that upgrade my lineup AND have
 *                             at least one fair offer from my roster (best offer attached)
 *   tradeAway                 my players to move (surplus depth or sell-high), with the
 *                             teams that need them and the fair return each could give
 *   suggested                 best complete fair trades, one per partner team
 */
export function buildTradePlan(ctx, myTeamId) {
  const me = ctx.teams.find(t => t.id === myTeamId);
  if (!me) return null;
  const c = { ...ctx, myTeamId };
  const base = baseLineups(c);
  const profiles = teamProfiles(c);
  const mineProfile = profiles.find(p => p.id === myTeamId);
  const { needs, surplus } = needsAndSurplus(mineProfile);
  const myBase = optimalLineup(c, me.playerIds, id => rosPerGame(c, id), c.slots.filter(s => s !== 'K' && s !== 'DEF'));
  const myStarters = new Set(myBase.starters.map(s => s.id).filter(Boolean));
  const pkgs = packagesFrom(myPieces(c, me));

  // ── Targets by position ──
  const targetsByPos = Object.fromEntries(TRADE_POSITIONS.map(p => [p, []]));
  for (const other of profiles) {
    if (other.id === myTeamId) continue;
    const them = c.teams.find(t => t.id === other.id);
    const theirNeeds = needsAndSurplus(other).needs;
    for (const pos of TRADE_POSITIONS) {
      for (const id of other.byPos[pos].ids.slice(0, other.byPos[pos].k + 2)) {
        // Quick prune: does he even improve my lineup if added for free?
        const free = lineupValue(c, [...me.playerIds, id]) - base(me);
        if (free < 0.5) continue;
        const [best] = offersFor(c, base, me, them, id, pkgs, 1);
        if (!best) continue;
        const giveNames = best.give.map(g => nameOf(c, g)).join(' + ');
        targetsByPos[pos].push({
          id, pos, teamId: other.id, teamName: other.name, offer: { ...best, reason: describeOffer(c, best, profiles) },
          reason: `${other.byPos[pos].label === 'Deep' ? `${other.name} is deep at ${pos}` : `On ${other.name}`}` +
            `${theirNeeds.length ? `, thin at ${theirNeeds.join('/')}` : ''}. Fair for ${giveNames} — you +${best.my.gain} FP/g, them ${best.their.gain >= 0 ? '+' : ''}${best.their.gain}.`,
          sortKey: best.my.gain + (needs.includes(pos) ? 1 : 0),
        });
      }
    }
  }
  for (const pos of TRADE_POSITIONS) {
    targetsByPos[pos].sort((a, b) => b.sortKey - a.sortKey).splice(8);
    if (targetsByPos[pos].length) continue;
    // No fair deal at this position: show the most realistic stretch offers for
    // the biggest upgrades so there's always something to take to a league-mate.
    const upgrades = [];
    for (const other of profiles) {
      if (other.id === myTeamId) continue;
      for (const id of other.byPos[pos].ids.slice(0, other.byPos[pos].k + 2)) {
        const free = lineupValue(c, [...me.playerIds, id]) - base(me);
        if (free >= 0.5) upgrades.push({ id, other, free });
      }
    }
    upgrades.sort((a, b) => b.free - a.free);
    for (const u of upgrades.slice(0, 3)) {
      const them = c.teams.find(t => t.id === u.other.id);
      const [o] = offersFor(c, base, me, them, u.id, pkgs, 1, true);
      if (!o) continue;
      targetsByPos[pos].push({
        id: u.id, pos, teamId: u.other.id, teamName: u.other.name, closest: true,
        offer: { ...o, reason: describeOffer(c, o, profiles) },
        reason: `No fair ${pos} deal exists — this is the closest: ${o.gaps.join('; ') || 'slightly outside the fairness band'}.`,
        sortKey: o.my.gain,
      });
    }
  }

  // ── Trade away ──
  const sells = new Map(sellCandidates(c, me).map(s => [s.id, s.reason]));
  const away = [];
  for (const id of myPieces(c, me, 16)) {
    const pos = positionOf(c, id);
    const isSurplus = surplus.includes(pos) && !myStarters.has(id);
    const sellReason = sells.get(id);
    if (!isSurplus && !sellReason) continue;
    // Which teams would actually start him, and what fair return each offers
    const fits = [];
    for (const other of profiles) {
      if (other.id === myTeamId) continue;
      const them = c.teams.find(t => t.id === other.id);
      const theirGain = lineupValue(c, [...them.playerIds, id]) - base(them);
      if (theirGain < 0.5) continue;
      // Best fair return from their roster, ideally at my need positions
      let best = null;
      const returns = them.playerIds
        .filter(r => TRADE_POSITIONS.includes(positionOf(c, r)) && rosTotal(c, r) > 0)
        .sort((a, b) => (needs.includes(positionOf(c, b)) - needs.includes(positionOf(c, a))) || rosTotal(c, b) - rosTotal(c, a))
        .slice(0, 8);
      const tried = returns.map(r => measure(c, base, me, them, [id], [r]));
      for (const o of tried.filter(isFair)) if (!best || o.score > best.score) best = o;
      if (!best) best = closestOffer(tried);
      fits.push({ teamId: other.id, teamName: other.name, theirGain: Math.round(theirGain * 10) / 10, need: needsAndSurplus(other).needs.includes(pos), best });
    }
    const rankFit = f => (f.best ? (f.best.closest ? 1 : 2) : 0);
    fits.sort((a, b) => rankFit(b) - rankFit(a) || (b.need - a.need) || b.theirGain - a.theirGain);
    away.push({
      id, pos,
      reason: sellReason ?? `Bench depth at ${pos}, where you’re deep — worth more to a team that would start him`,
      fits: fits.slice(0, 3).map(f => ({ ...f, best: f.best ? { ...f.best, reason: describeOffer(c, f.best, profiles) } : null })),
    });
  }

  // ── Suggested trades: best fair deal per partner, from all of the above ──
  const pool = [
    ...Object.values(targetsByPos).flat().map(t => t.offer),
    ...away.flatMap(a => a.fits.map(f => f.best).filter(Boolean)),
  ];
  const byTeam = new Map();
  for (const o of pool) {
    const cur = byTeam.get(o.teamId);
    const better = !cur || (!!cur.closest - !!o.closest) > 0 || (!!cur.closest === !!o.closest && o.score > cur.score);
    if (better) byTeam.set(o.teamId, o);
  }
  const fairFirst = o => (o.closest ? 0 : 1);
  const suggested = [...byTeam.values()].sort((a, b) => fairFirst(b) - fairFirst(a) || b.score - a.score).slice(0, 5);

  return { needs, surplus, profile: mineProfile, targetsByPos, tradeAway: away.slice(0, 6), suggested };
}

// ── Weekly matchup prediction ─────────────────────────────────────────────────
function erf(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
}
const normCdf = z => 0.5 * (1 + erf(z / Math.SQRT2));

function sideProjection(ctx, ids) {
  const rows = ids.map(id => {
    const pos = positionOf(ctx, id);
    const proj = weeklyPoints(ctx, id);
    const p = ctx.playersById[id];
    return {
      id, pos, proj, sd: proj * (POS_CV[pos] ?? 0.5),
      missing: !p, injury: p?.injury_key ?? null,
      opponent: p?.opponent ?? null,
    };
  });
  const total = rows.reduce((a, r) => a + r.proj, 0);
  const sd = Math.sqrt(rows.reduce((a, r) => a + r.sd * r.sd, 0));
  return { rows, total: Math.round(total * 10) / 10, sd };
}

/**
 * mine / theirs: { starters: ids (as set in the league; may be empty), all: roster ids }
 * Returns projections, win probability, key swing players and lineup fixes.
 */
export function predictMatchup(ctx, mine, theirs) {
  const weekly = id => weeklyPoints(ctx, id);
  const myOpt = optimalLineup(ctx, mine.all, weekly, ctx.slots);
  const theirOpt = optimalLineup(ctx, theirs.all, weekly, ctx.slots);
  const theirIds = theirs.starters.length ? theirs.starters : theirOpt.starters.map(s => s.id).filter(Boolean);
  const mySetIds = mine.starters.length ? mine.starters : null;
  const myOptIds = myOpt.starters.map(s => s.id).filter(Boolean);

  const A = sideProjection(ctx, myOptIds);
  const B = sideProjection(ctx, theirIds);
  const winProb = Math.round(normCdf((A.total - B.total) / Math.max(Math.sqrt(A.sd ** 2 + B.sd ** 2), 1)) * 100);

  // Biggest swing = highest variance players on each side, plus their matchup
  const describe = (r) => {
    const m = r.opponent ? matchupFor(ctx.outlook, r.pos, r.opponent, ctx.settings?.scoring) : null;
    const diff = m ? difficultyLabel(m.ratio) : null;
    const inj = r.injury ? INJURY_META[r.injury]?.long : null;
    const parts = [`${r.proj} proj`];
    if (m) parts.push(`vs ${r.opponent} (#${m.rank} in FP allowed to ${r.pos === 'DEF' ? 'D/ST' : r.pos}, ${diff})`);
    if (inj) parts.push(inj.toLowerCase());
    return { id: r.id, pos: r.pos, proj: r.proj, sd: r.sd, injury: r.injury, text: parts.join(' · ') };
  };
  const keyMine = [...A.rows].sort((a, b) => b.sd - a.sd).slice(0, 3).map(describe);
  const keyTheirs = [...B.rows].sort((a, b) => b.sd - a.sd).slice(0, 3).map(describe);

  // Lineup fixes: set lineup vs the app's lineup
  const fixes = [];
  if (mySetIds) {
    const set = sideProjection(ctx, mySetIds);
    for (const r of set.rows) {
      if (r.injury && (isOutType(r.injury) || r.injury === 'doubtful')) {
        fixes.push(`${nameOf(ctx, r.id)} is ${INJURY_META[r.injury].long.toLowerCase()} but in your lineup`);
      }
    }
    const gain = Math.round((A.total - set.total) * 10) / 10;
    if (gain >= 0.5) {
      const ins = myOptIds.filter(id => !mySetIds.includes(id)).map(id => nameOf(ctx, id));
      const outs = mySetIds.filter(id => !myOptIds.includes(id)).map(id => nameOf(ctx, id));
      if (ins.length) fixes.push(`Start ${ins.join(', ')} over ${outs.join(', ')} (+${gain} projected)`);
    }
  }

  // Slot-by-slot battles: seat each side's starters into the league's slots
  const theirSeated = optimalLineup(ctx, theirIds, weekly, ctx.slots);
  const battles = myOpt.starters.map((m, i) => {
    const t = theirSeated.starters[i] ?? { id: null, value: 0 };
    const diff = Math.round((m.value - t.value) * 10) / 10;
    return { slot: m.slot, mine: m.id, theirs: t.id, myProj: m.value, theirProj: t.value, diff };
  });
  const edge = Math.round((A.total - B.total) * 10) / 10;
  const verdict = winProb >= 65 ? 'Favorite' : winProb >= 55 ? 'Slight favorite'
    : winProb > 45 ? 'Toss-up' : winProb > 35 ? 'Slight underdog' : 'Underdog';

  return {
    my: { total: A.total, lineup: myOpt, setTotal: mySetIds ? sideProjection(ctx, mySetIds).total : null },
    their: { total: B.total, ids: theirIds, usedOptimal: !theirs.starters.length },
    winProb, keyMine, keyTheirs, fixes, battles, edge, verdict,
    slotsWon: battles.filter(b => b.diff > 0.5).length,
    slotsLost: battles.filter(b => b.diff < -0.5).length,
  };
}
