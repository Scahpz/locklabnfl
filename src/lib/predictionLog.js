// ── Prediction snapshot storage ───────────────────────────────────────────────
// Captures graded props before games start so accuracy can be reviewed afterward.
// All data lives in localStorage under locklab_pred_* keys.

const INDEX_KEY  = 'locklab_pred_index';
const SNAP_KEY   = (season, week) => `locklab_pred_${season}_w${week}`;
const MAX_WEEKS  = 20; // keep at most 20 weeks of history

import { buildNameToIdFull, normName } from './propsNoBackend';
import { getNFLWeek, getNFLSeason } from './nflWeek';
import { setItemSafe } from './storage';

// Map prop_type → Sleeper stat field(s) for result lookup. Arrays are summed
// (Sleeper has no combined rush+rec field). Sleeper omits zero-valued stats,
// so a missing field on a player who played counts as 0.
const PROP_TO_SLEEPER = {
  receiving_yards:   'rec_yd',
  receptions:        'rec',
  rushing_yards:     'rush_yd',
  rushing_attempts:  'rush_att',
  passing_yards:     'pass_yd',
  passing_tds:       'pass_td',
  passing_ints:      'pass_int',
  rushing_tds:       'rush_td',
  receiving_tds:     'rec_td',
  rush_rec_yards:    ['rush_yd', 'rec_yd'],
  rush_rec_tds:      ['rush_td', 'rec_td'],
  fantasy_points:    'pts_half_ppr',
};

// A game is treated as final this long after kickoff.
const GAME_FINAL_MS = 4 * 60 * 60 * 1000;
// Older snapshots have no kickoff time; give the week this long before giving up.
const LEGACY_WAIT_MS = 7 * 24 * 60 * 60 * 1000;

export function propTypeToSleeperKey(propType) {
  return PROP_TO_SLEEPER[propType] ?? null;
}

function readStat(playerStats, key) {
  const keys = Array.isArray(key) ? key : [key];
  return keys.reduce((sum, k) => sum + (Number(playerStats[k]) || 0), 0);
}

// ── Index helpers ─────────────────────────────────────────────────────────────
function readIndex() {
  try { return JSON.parse(localStorage.getItem(INDEX_KEY) || '[]'); }
  catch { return []; }
}

function writeIndex(idx) {
  setItemSafe(INDEX_KEY, JSON.stringify(idx));
}

const itemKey = i => `${i.player_name}__${i.prop_type}`;

function toItem(p) {
  return {
    player_id:   p.player_id   ?? p.id ?? '',
    player_name: p.player_name,
    team:        p.team        ?? '',
    opponent:    p.opponent    ?? '',
    position:    p.position    ?? '',
    prop_type:   p.prop_type,
    line:        p.line,
    direction:   p.verdict === 'OVER' || p.verdict === 'UNDER' ? p.verdict : (p.lean ?? 'OVER'),
    confidence:  p.confidence  ?? 50,
    grade:       p.letterGrade ?? '',
    over_prob:   p.overProb    ?? 50,
    rank:        p.rankIdx     ?? 0,
    scheduled_at: p.scheduled_at ?? '',
    over_odds:   p.over_odds   ?? null,
    under_odds:  p.under_odds  ?? null,
  };
}

// Merge items into the (season, week) snapshot — existing pre-game picks are never
// overwritten, so later visits can only ADD props that weren't on the board yet.
function mergeIntoWeek(season, week, items) {
  const existing = getSnapshot(season, week);
  const have = new Set((existing?.items ?? []).map(itemKey));
  const added = items.filter(i => !have.has(itemKey(i)));
  if (existing && !added.length) return 0;
  const snap = {
    season, week,
    ts: existing?.ts ?? Date.now(),
    updated: Date.now(),
    items: [...(existing?.items ?? []), ...added],
  };
  if (!setItemSafe(SNAP_KEY(season, week), JSON.stringify(snap))) return 0;

  const idx = readIndex().filter(e => !(e.season === season && e.week === week));
  idx.push({ season, week, ts: snap.ts, count: snap.items.length });
  idx.sort((a, b) => b.season - a.season || b.week - a.week);
  if (idx.length > MAX_WEEKS) {
    idx.splice(MAX_WEEKS).forEach(e => { try { localStorage.removeItem(SNAP_KEY(e.season, e.week)); } catch {} });
  }
  writeIndex(idx);
  return added.length;
}

// ── Save snapshots ────────────────────────────────────────────────────────────
// Call whenever fresh graded props load. Each prop is filed under ITS OWN game's
// week (the board mixes weeks — e.g. Monday night + next week's slate), and only
// props whose game hasn't kicked off are recorded, so nothing is graded in hindsight.
export function savePredictionSnapshots(props, now = Date.now()) {
  const groups = {};
  for (const p of props ?? []) {
    if (!p.player_name || !p.prop_type || p.line == null || !p.scheduled_at) continue;
    const kickoff = Date.parse(p.scheduled_at);
    if (!Number.isFinite(kickoff) || kickoff <= now) continue;
    const week = getNFLWeek(p.scheduled_at);
    if (!week) continue;
    const key = `${getNFLSeason(p.scheduled_at)}_${week}`;
    (groups[key] ??= []).push(toItem(p));
  }
  let added = 0;
  for (const [key, items] of Object.entries(groups)) {
    const [season, week] = key.split('_').map(Number);
    added += mergeIntoWeek(season, week, items);
  }
  return added;
}

// One-time repair: older builds filed the whole board under the earliest game's
// week, so a "week 5" snapshot could hold week 6 picks (graded against the wrong
// week's stats). Move each item to the week its game is actually in.
const REPAIR_FLAG = 'locklab_pred_repaired_v1';
export function repairSnapshots() {
  try { if (localStorage.getItem(REPAIR_FLAG)) return; } catch { return; }
  for (const e of readIndex()) {
    const snap = getSnapshot(e.season, e.week);
    if (!snap?.items?.length) continue;
    const stay = [], move = {};
    for (const i of snap.items) {
      const w = getNFLWeek(i.scheduled_at);
      if (!w || w === e.week) { stay.push(i); continue; }
      (move[`${getNFLSeason(i.scheduled_at)}_${w}`] ??= []).push(i);
    }
    if (!Object.keys(move).length) continue;
    setItemSafe(SNAP_KEY(e.season, e.week), JSON.stringify({ ...snap, items: stay }));
    const idx = readIndex().map(x => (x.season === e.season && x.week === e.week ? { ...x, count: stay.length } : x));
    writeIndex(idx);
    for (const [key, items] of Object.entries(move)) {
      const [season, week] = key.split('_').map(Number);
      mergeIntoWeek(season, week, items);
    }
  }
  setItemSafe(REPAIR_FLAG, '1');
}

// ── Read snapshot ─────────────────────────────────────────────────────────────
export function getSnapshot(season, week) {
  try {
    const raw = localStorage.getItem(SNAP_KEY(season, week));
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

export function getSnapshotIndex() {
  return readIndex();
}

// ── Fetch Sleeper actual results for a week ───────────────────────────────────
export async function fetchActualResults(season, week) {
  try {
    const res = await fetch(
      `https://api.sleeper.app/v1/stats/nfl/regular/${season}/${week}`,
      { signal: AbortSignal.timeout(8000) },
    );
    if (!res.ok) return null;
    return await res.json(); // { player_id: { stat_key: value, ... }, ... }
  } catch { return null; }
}

// ── Score a snapshot against actual results ───────────────────────────────────
// Props come from Underdog and carry no Sleeper ID, so players are matched by
// name. Each item gets a `status`:
//   correct | wrong | push   — graded
//   pending                  — game not final yet
//   void                     — game over but player has no stat line (DNP / unmatched)
//   untracked                — prop type Sleeper doesn't report (quarters, longest, etc.)
export function scoreSnapshot(snapshot, actualStats, nameToId = {}, now = Date.now()) {
  if (!snapshot?.items || !actualStats) return null;

  return snapshot.items.map(pred => {
    const statKey = propTypeToSleeperKey(pred.prop_type);
    const base = { ...pred, actualVal: null, hit: null, correct: null };
    if (!statKey) return { ...base, status: 'untracked' };

    const kickoff = pred.scheduled_at ? Date.parse(pred.scheduled_at) : NaN;
    const isFinal = Number.isFinite(kickoff)
      ? now > kickoff + GAME_FINAL_MS
      : null; // unknown for legacy snapshots
    if (isFinal === false) return { ...base, status: 'pending' };

    const pid = actualStats[pred.player_id] ? pred.player_id : nameToId[normName(pred.player_name)];
    const playerStats = pid ? actualStats[pid] : null;
    const played = playerStats && Number(playerStats.gp ?? 1) > 0;

    if (!played) {
      const stillWaiting = isFinal === null && now < (snapshot.ts ?? 0) + LEGACY_WAIT_MS;
      return { ...base, status: stillWaiting ? 'pending' : 'void' };
    }

    const actualVal = Math.round(readStat(playerStats, statKey) * 100) / 100;
    if (actualVal === pred.line) return { ...base, actualVal, status: 'push' };

    const hit = actualVal > pred.line;
    const correct = (pred.direction === 'OVER') === hit;
    return { ...base, actualVal, hit, correct, status: correct ? 'correct' : 'wrong' };
  });
}

// Fetches results + name map and scores in one call.
export async function scoreWeek(season, week) {
  const snap = getSnapshot(season, week);
  if (!snap) return null;
  const [actual, nameToId] = await Promise.all([
    fetchActualResults(season, week),
    buildNameToIdFull().catch(() => ({})),
  ]);
  return scoreSnapshot(snap, actual || {}, nameToId);
}

// ── Delete a snapshot ─────────────────────────────────────────────────────────
export function deleteSnapshot(season, week) {
  try { localStorage.removeItem(SNAP_KEY(season, week)); } catch {}
  const idx = readIndex().filter(e => !(e.season === season && e.week === week));
  writeIndex(idx);
}

export function clearAllSnapshots() {
  const idx = readIndex();
  idx.forEach(e => {
    try { localStorage.removeItem(SNAP_KEY(e.season, e.week)); } catch {}
  });
  try { localStorage.removeItem(INDEX_KEY); } catch {}
}

// ── Grade arbitrary saved picks (parlay legs, tracked props) ──────────────────
// picks: [{ player_name, prop_type, line, direction: 'OVER'|'UNDER', scheduled_at }]
// Returns a parallel array of statuses (same values as scoreSnapshot). Picks
// without a kickoff time can't be placed in a week and stay 'pending'.
export async function gradePicks(picks) {
  const byWeek = {};
  picks.forEach((p, i) => {
    const week = getNFLWeek(p.scheduled_at);
    if (!week) return;
    const key = `${getNFLSeason(p.scheduled_at)}_${week}`;
    (byWeek[key] ??= []).push(i);
  });

  const statuses = picks.map(() => 'pending');
  const keys = Object.keys(byWeek);
  if (!keys.length) return statuses;

  const nameToId = await buildNameToIdFull().catch(() => ({}));
  await Promise.all(keys.map(async key => {
    const [season, week] = key.split('_').map(Number);
    const actual = await fetchActualResults(season, week);
    if (!actual) return;
    const idx = byWeek[key];
    const scored = scoreSnapshot(
      { ts: Date.now(), items: idx.map(i => ({ ...picks[i], direction: String(picks[i].direction).toUpperCase() })) },
      actual,
      nameToId,
    );
    scored.forEach((r, j) => { statuses[idx[j]] = r.status; });
  }));
  return statuses;
}
