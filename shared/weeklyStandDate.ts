import { validISODate } from './targetPeriod.ts';

/** A reporting week can carry up to six days outside the campaign month. */
export function weeklyStandInMonth(month: string, asOf: string): boolean {
  const first = month + '-01';
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !validISODate(first) || !validISODate(asOf)) return false;
  const start = new Date(first + 'T00:00:00Z');
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1);
  start.setUTCDate(start.getUTCDate() - 6);
  end.setUTCDate(end.getUTCDate() + 6);
  return asOf >= start.toISOString().slice(0, 10) && asOf < end.toISOString().slice(0, 10);
}
