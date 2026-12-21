export const ANNUAL_MAXIMUM = 36;
export const LEADERBOARD_LIMIT = 10;

/**
 * SEC level thresholds. A level belongs to the 12-month window that ends in its month, and the
 * rule of that month applies: levels up to December 2026 keep 21/32 even after the change,
 * levels from January 2027 use 20/30. The calendar date never changes an earlier level.
 */
export type SecLevelRule = { from: string; plus: number; pro: number };
export const SEC_LEVEL_RULES: readonly SecLevelRule[] = [
  { from: '0000-01', plus: 21, pro: 32 },
  { from: '2027-01', plus: 20, pro: 30 },
];
export const SEC_LEVEL_CHANGE_MONTH = '2027-01';

export function secLevelRule(month: string): SecLevelRule {
  // Without a readable month the earlier rule applies, so nothing old can shift by accident.
  const key = /^\d{4}-\d{2}/.test(month ?? '') ? month.slice(0, 7) : SEC_LEVEL_RULES[0].from;
  return SEC_LEVEL_RULES.filter(rule => rule.from <= key).at(-1) ?? SEC_LEVEL_RULES[0];
}

export function annualCategory(points: number, month: string): 'SEC' | 'SEC+' | 'SEC Pro' {
  const { plus, pro } = secLevelRule(month);
  return points >= pro ? 'SEC Pro' : points >= plus ? 'SEC+' : 'SEC';
}

/** The ranges shown in the info sheet for one month's rule. */
export function secLevelRanges(rule: SecLevelRule) {
  return [
    { label: 'SEC', range: `0–${rule.plus - 1} Punkte` },
    { label: 'SEC+', range: `${rule.plus}–${rule.pro - 1} Punkte` },
    { label: 'SEC Pro', range: `ab ${rule.pro} Punkten` },
  ] as const;
}

/** Level history colours describe the SEC level, independently of monthly performance. */
export function secLevelTier(level: string): 'bronze' | 'silver' | 'gold' | 'unavailable' {
  return level === 'SEC' ? 'bronze' : level === 'SEC+' ? 'silver' : level === 'SEC Pro' ? 'gold' : 'unavailable';
}

export function annualDots(points: number) {
  const completed = Math.max(0, Math.min(ANNUAL_MAXIMUM, Math.floor(points)));
  const remaining = ANNUAL_MAXIMUM - completed;
  const regularDotSize = 15.2;
  return Array.from({ length: ANNUAL_MAXIMUM }, (_, index) => {
    const inactive = index < remaining;
    const current = !inactive && index === remaining;
    const previous = !inactive && index === remaining + 1;
    const third = !inactive && index === remaining + 2;
    return {
      angle: 40 + index * 10, inactive, current, previous, third,
      size: current ? regularDotSize * 1.3 : previous ? regularDotSize * 1.07 : third ? regularDotSize * 1.03 : regularDotSize,
    };
  });
}

// Preserve the accepted HE rail's categorical spacing (27 at 68% under the 21/32 rule):
// the SEC+ threshold sits at 34%, the midpoint to SEC Pro at 68%, SEC Pro at 100%.
export function categoryRailPosition(points: number, month: string) {
  const { plus, pro } = secLevelRule(month);
  const stops = [[plus - 1, 0], [plus, 34], [Math.round((plus + pro) / 2), 68], [pro, 100]];
  if (points <= plus - 1) return 0;
  for (let index = 1; index < stops.length; index++) {
    const [value, position] = stops[index];
    const [previousValue, previousPosition] = stops[index - 1];
    if (points <= value) return previousPosition + (points - previousValue) / (value - previousValue) * (position - previousPosition);
  }
  return 100;
}

export function leaderboardState(pool: number, rank: number | null) {
  return {
    visible: pool >= LEADERBOARD_LIMIT,
    places: pool >= LEADERBOARD_LIMIT ? Array.from({ length: LEADERBOARD_LIMIT }, (_, index) => index + 1) : [],
    ownRank: rank !== null && rank >= 1 && rank <= LEADERBOARD_LIMIT && rank <= pool ? rank : null,
    outside: rank !== null && rank > LEADERBOARD_LIMIT,
  };
}
