// ── Safe localStorage writes for user data ────────────────────────────────────
// Browsers cap localStorage at ~5 MB per site (Safari is strictest), and the app's
// caches alone can fill it — one Props visit writes ~6 MB of props, players and
// game logs. Plain setItem then throws and, wrapped in try/catch, user data
// (prediction snapshots, parlays, league connection) silently never saves.
//
// setItemSafe evicts disposable caches — everything here is re-fetched on demand —
// least important first, retrying the write after each one.

const EVICTABLE = [
  k => k.startsWith('locklab_gl_') || k.startsWith('gl_cache_'),  // per-player game logs
  k => k.startsWith('locklab_live_props_'),                        // Props board cache
  k => k.startsWith('locklab_s25_wkstats'),                        // weekly stats cache
  k => k.startsWith('locklab_nfl_nameid'),                         // name → id map
  k => k.startsWith('locklab_trend_'),                             // trend engine cache
  k => k.startsWith('locklab_fantasy_outlook'),                    // season outlook cache
  k => k.startsWith('locklab_nfl_live_'),                          // Start/Sit players cache
  k => k.startsWith('locklab_prev_lines'),
];

export function setItemSafe(key, value) {
  try { localStorage.setItem(key, value); return true; } catch { /* fall through */ }
  for (const match of EVICTABLE) {
    const victims = Object.keys(localStorage).filter(k => k !== key && match(k));
    if (!victims.length) continue;
    victims.forEach(k => { try { localStorage.removeItem(k); } catch {} });
    try { localStorage.setItem(key, value); return true; } catch { /* keep evicting */ }
  }
  console.warn(`[storage] could not save ${key} — browser storage is full`);
  return false;
}
