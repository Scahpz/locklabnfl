/**
 * EV-based verdict engine.
 *
 * Tiers:
 *   GREEN  "BET IT OVER/UNDER" — model beats market by ≥ 8pp
 *   YELLOW "LEAN OVER/UNDER"   — model beats market by 3–8pp
 *   RED    "SKIP"              — edge < 3pp, no clear value
 *   TRAP   "TRAP"              — line is artificially juiced (overround > 10%)
 *                                or grading says UNSAFE — avoid both sides
 */

function impliedProb(odds) {
  if (odds == null) return 0.5;
  return odds < 0
    ? Math.abs(odds) / (Math.abs(odds) + 100)
    : 100 / (odds + 100);
}

/** De-vig: remove the book's margin to get true market probability of OVER. */
function devig(overOdds, underOdds) {
  const rawOver  = impliedProb(overOdds ?? -110);
  const rawUnder = impliedProb(underOdds ?? -110);
  const total    = rawOver + rawUnder;
  return total > 0 ? rawOver / total : 0.5;
}

// Share of the final probability taken from the de-vigged market price
const MARKET_SHRINK = 0.5;
// Raw model-vs-market gap (percentage points) treated as missing information
const MARKET_KNOWS_GAP_PP = 30;
// Fewest games of real data before the model may call a bet
const MIN_SAMPLE_GAMES = 5;

/**
 * @param {object} prop   — prop object with over_odds, under_odds, poisson_hit_prob, etc.
 * @param {object} grade  — result of gradeProp(prop): { verdict, confidence, lean, dataQuality }
 * @returns {{ tier, label, direction, edgePP, modelProb, marketProb, hasRealOdds }}
 */
export function calcEVVerdict(prop, grade) {
  const overOdds  = prop.over_odds  ?? -110;
  const underOdds = prop.under_odds ?? -110;

  // Detect artificially juiced lines: standard vig is ~4-5%, >10% means books are
  // extracting extra margin — the line looks appealing but value is squeezed out both ways
  const rawOver    = impliedProb(overOdds);
  const rawUnder   = impliedProb(underOdds);
  const overround  = rawOver + rawUnder;
  const isJuiced   = overround > 1.10;

  let modelOverProb;
  if (prop.poisson_hit_prob != null) {
    modelOverProb = prop.poisson_hit_prob;
  } else if (grade.overScore != null && grade.dataQuality !== 'market') {
    // Use the market-blended overScore from grading — reflects actual data quality
    modelOverProb = grade.overScore;
  } else {
    modelOverProb = devig(overOdds, underOdds);
  }

  const marketOverProb = devig(overOdds, underOdds);
  const hasRealOdds = overOdds !== -110 || underOdds !== -110;
  // Box-score models don't see injuries, snap-count changes or role shifts; the
  // market does. A huge raw disagreement is usually that missing information,
  // not value — and every estimate gets shrunk halfway toward the market.
  const rawGapPP = Math.abs(modelOverProb - marketOverProb) * 100;
  if (hasRealOdds) {
    modelOverProb = MARKET_SHRINK * marketOverProb + (1 - MARKET_SHRINK) * modelOverProb;
  }
  const direction  = modelOverProb >= 0.5 ? 'OVER' : 'UNDER';
  const modelProb  = direction === 'OVER' ? modelOverProb  : 1 - modelOverProb;
  const marketProb = direction === 'OVER' ? marketOverProb : 1 - marketOverProb;
  const edgePP     = Math.round((modelProb - marketProb) * 1000) / 10;

  // No game logs for this prop (1Q/1H/long props, unmatched players) → no
  // verdict. Matchup context alone used to grade these as BET IT and rank
  // them above props with real history.
  const games = Math.max(prop.last_20_games?.length || 0, prop.last_10_games?.length || 0);
  if (prop.data_unavailable === true || (grade.dataQuality === 'market' && prop.poisson_hit_prob == null) || games === 0) {
    return { tier: 'PRESEASON', label: 'NO DATA', direction, edgePP, modelProb, marketProb, hasRealOdds };
  }

  // TRAP: grading says UNSAFE with full data, the book has inflated the vig, or
  // the market disagrees with recent form so hard that it must know something
  const marketKnows = hasRealOdds && rawGapPP >= MARKET_KNOWS_GAP_PP;
  if ((grade.verdict === 'UNSAFE' && grade.dataQuality === 'full') || isJuiced || marketKnows) {
    return { tier: 'TRAP', label: 'TRAP', direction, edgePP, modelProb, marketProb, hasRealOdds, marketKnows };
  }

  // Too few games for the hit rate to mean anything — never call it a bet
  if (games < MIN_SAMPLE_GAMES) {
    return { tier: 'RED', label: 'SKIP', direction, edgePP, modelProb, marketProb, hasRealOdds, lowSample: true };
  }

  let tier, label;
  if (edgePP >= 8) {
    tier  = 'GREEN';
    label = `BET IT ${direction}`;
  } else if (edgePP >= 3) {
    tier  = 'YELLOW';
    label = `LEAN ${direction}`;
  } else {
    tier  = 'RED';
    label = 'SKIP';
  }

  return { tier, label, direction, edgePP, modelProb, marketProb, hasRealOdds };
}

export const TIER_CONFIG = {
  GREEN: {
    dot:   'bg-emerald-400',
    badge: 'bg-emerald-500/15 border-emerald-500/35 text-emerald-400',
    label: 'BET IT',
  },
  YELLOW: {
    dot:   'bg-amber-400',
    badge: 'bg-amber-500/15 border-amber-500/35 text-amber-400',
    label: 'LEAN',
  },
  RED: {
    dot:   'bg-rose-500',
    badge: 'bg-rose-500/12 border-rose-500/30 text-rose-400',
    label: 'SKIP',
  },
  TRAP: {
    dot:   'bg-orange-500',
    badge: 'bg-orange-500/15 border-orange-500/40 text-orange-400',
    label: 'TRAP',
  },
  PRESEASON: {
    dot:   'bg-sky-400',
    badge: 'bg-sky-500/15 border-sky-500/35 text-sky-400',
    label: 'NO DATA',
  },
};
