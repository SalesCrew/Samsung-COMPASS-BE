import type { ExcelCell } from '../shared/admin.ts';
import type { ServerSheet } from './workbook.ts';
import { marketKey, marketSimilarity } from './roster.ts';

/**
 * Sales races are extra Samsung targets per market for a few categories (HE, IM).
 * The file looks like a tracker ("Type: Sales Race" instead of "Standard"), but it is
 * never a weekly stand: it is stored per market in sec_sales_races and shown as its own block.
 * Only store names and numbers leave the workbook. The SEC/HOURS columns are never read.
 */
export type SalesRaceDepartment = 'HE' | 'IM';
export type SalesRaceCategory = { key: string; label: string; unit: string; weight: number | null };
export type SalesRaceResult = { key: string; target: number | null; sellout: number | null; actual: number | null; achievement: number | null };
export type SalesRaceMarket = { store: string; index: number | null; results: SalesRaceResult[]; overall: number | null; cutoff: number | null };
export type SalesRaceSource = {
  department: SalesRaceDepartment; name: string; raceKey: string; startsOn: string; endsOn: string;
  dataFrom: string | null; asOf: string; sourceUpdatedAt: string | null; progress: number | null;
  categories: SalesRaceCategory[]; markets: SalesRaceMarket[];
};
export type SalesRaceIssue = { row: number; column: string; message: string };
export type SalesRaceParse = { sheet: string; race: SalesRaceSource | null; issues: SalesRaceIssue[] };
/** A stored race row as read from sec_sales_races. */
export type StoredSalesRace = {
  id: string; department_id: string; name: string; race_key: string; starts_on: string; ends_on: string; data_from: string | null;
  as_of: string; source_updated_at: string | null; progress: number | string | null; categories: SalesRaceCategory[]; markets: SalesRaceMarket[];
  status: 'published' | 'hidden'; published_at: string;
};
/** What one SEC sees: the race frame plus only the row of the own market. */
export type OwnSalesRace = {
  id: string; department: SalesRaceDepartment; name: string; startsOn: string; endsOn: string; dataFrom: string | null; asOf: string;
  sourceUpdatedAt: string | null; publishedAt: string; progress: number | null; categories: SalesRaceCategory[]; market: SalesRaceMarket;
};

/** Days after the race end during which the final stand stays visible. */
export const SALES_RACE_AFTERGLOW_DAYS = 14;

const text = (cell: ExcelCell | undefined) => cell?.kind === 'value' && cell.value !== null ? String(cell.value).trim() : '';
const squash = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const columnIndex = (name: string) => [...name].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
const byColumn = (a: string, b: string) => columnIndex(a) - columnIndex(b);
const UNIT_OR_ROLE = /^(pcs|stk|stuck|amt|%|target|achieved|weighted|tgt|so|ttl|ta)$/;

export function isSalesRaceType(value: string) { return squash(value) === 'salesrace'; }

/** HE stays HE; Samsung labels the IM division MX. */
export function raceDepartment(value: string): SalesRaceDepartment | null {
  const key = squash(value);
  return key === 'he' ? 'HE' : key === 'mx' || key === 'im' ? 'IM' : null;
}

/** Which race divisions a dashboard assignment receives. Lighthouse SECs carry HE and IM goals. */
export function raceDepartmentsFor(department: string): SalesRaceDepartment[] {
  return department === 'HE' ? ['HE'] : department === 'IM' ? ['IM'] : department === 'LH' ? ['HE', 'IM'] : [];
}

export function raceKey(name: string) { return name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }

function isoDate(day: number, month: number, year: number) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date.toISOString().slice(0, 10) : null;
}
/** "01.12.2026 - 31.12.2026" → ISO pair. */
export function readDateRange(value: string) {
  const m = value.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})\s*[-–—]\s*(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (!m) return null;
  const from = isoDate(+m[1], +m[2], +m[3]), through = isoDate(+m[4], +m[5], +m[6]);
  return from && through && from <= through ? { from, through } : null;
}
/** Excel serial date (wall-clock time of the source) → "YYYY-MM-DDTHH:MM:SS" without zone. */
function excelDateTime(cell: ExcelCell | undefined, date1904 = false) {
  if (cell?.kind !== 'value') return null;
  if (typeof cell.value === 'number' && Number.isFinite(cell.value) && cell.value > 20000 && cell.value < 80000) {
    const ms = Math.round((cell.value - 25569 + (date1904 ? 1462 : 0)) * 86400000);
    return new Date(ms).toISOString().slice(0, 19);
  }
  if (typeof cell.value === 'string' && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(cell.value)) return cell.value.slice(0, 19).replace(' ', 'T');
  return null;
}
const number = (cell: ExcelCell | undefined) => cell?.kind === 'value' && typeof cell.value === 'number' && Number.isFinite(cell.value) ? cell.value : null;

type Row = ServerSheet['allRows'][number];
/** Header-block value: "Name"/"Updated at" carry the value below, the others to the right. */
function labelled(rows: Row[], label: string, below = false) {
  for (const row of rows) for (const [column, cell] of Object.entries(row.cells)) {
    if (squash(text(cell)) !== squash(label)) continue;
    if (below) return { row: row.row + 1, column, cell: rows.find(r => r.row === row.row + 1)?.cells[column] };
    const right = Object.entries(row.cells).filter(([c, v]) => byColumn(c, column) > 0 && text(v)).sort(([a], [b]) => byColumn(a, b))[0];
    return { row: row.row, column: right?.[0] ?? column, cell: right?.[1] };
  }
  return null;
}

/** Finds the first sheet with "Type: Sales Race". Returns null for every other workbook. */
export function findSalesRaceSheet(sheets: ServerSheet[]) {
  const ordered = [...sheets].sort((a, b) => Number(b.name.trim().toLowerCase() === 'result') - Number(a.name.trim().toLowerCase() === 'result'));
  return ordered.find(sheet => { const type = labelled(sheet.allRows.slice(0, 15), 'Type'); return type ? isSalesRaceType(text(type.cell)) : false; }) ?? null;
}

export function readSalesRace(sheets: ServerSheet[], filename = ''): SalesRaceParse | null {
  const sheet = findSalesRaceSheet(sheets);
  if (!sheet) return null;
  const issues: SalesRaceIssue[] = [];
  const issue = (row: number, column: string, message: string) => { issues.push({ row, column, message }); };
  const top = sheet.allRows.filter(r => r.row <= 25);
  const header = top.find(r => Object.values(r.cells).some(c => squash(text(c)) === 'store') && Object.values(r.cells).some(c => squash(text(c)) === 'tgt'));
  const headerBlock = top.filter(r => !header || r.row < header.row);
  const nameCell = labelled(headerBlock, 'Name', true);
  const name = text(nameCell?.cell);
  if (!name) issue(nameCell?.row ?? 2, nameCell?.column ?? 'A', 'Der Name des Sales Race fehlt (Zelle unter „Name“).');
  const updated = labelled(headerBlock, 'Updated at', true);
  const sourceUpdatedAt = excelDateTime(updated?.cell, sheet.date1904);
  const periodCell = labelled(headerBlock, 'Date');
  const period = readDateRange(text(periodCell?.cell));
  if (!period) issue(periodCell?.row ?? 4, periodCell?.column ?? 'B', 'Der Aktionszeitraum fehlt oder ist kein gültiger Zeitraum (TT.MM.JJJJ - TT.MM.JJJJ).');
  const divisionCell = labelled(headerBlock, 'Division');
  const department = raceDepartment(text(divisionCell?.cell));
  if (!department) issue(divisionCell?.row ?? 5, divisionCell?.column ?? 'B', 'Sales Races sind für HE und IM (MX) vorgesehen. Die Division in der Datei passt nicht dazu.');
  const prefix = filename.match(/^(HE|IM|DA|HA|LH|ST)\b/i)?.[1].toUpperCase();
  if (department && prefix && prefix !== department) issue(divisionCell?.row ?? 5, divisionCell?.column ?? 'B', `Der Dateiname beginnt mit ${prefix}, die Datei nennt aber ${department}. Bitte die richtige Datei wählen.`);
  const ediCell = labelled(headerBlock, 'EDI Data period');
  const edi = readDateRange(text(ediCell?.cell));
  if (!edi) issue(ediCell?.row ?? 9, ediCell?.column ?? 'B', 'Der Datenstand fehlt: Die Zeile „EDI Data period“ braucht einen gültigen Zeitraum.');
  if (period && edi && (edi.through < period.from || edi.through > period.through)) issue(ediCell?.row ?? 9, ediCell?.column ?? 'B', 'Der Datenstand liegt außerhalb des Aktionszeitraums.');
  // "Progress: 23%" is the share of the race period covered by the data; the exact value sits two rows below.
  const progressRow = headerBlock.find(r => Object.values(r.cells).some(c => /^progress:/i.test(text(c))));
  const progressEntry = progressRow ? Object.entries(progressRow.cells).find(([, c]) => /^progress:/i.test(text(c))) : undefined;
  const progressExact = progressEntry ? number(headerBlock.find(r => r.row === progressRow!.row + 2)?.cells[progressEntry[0]]) : null;
  const progressText = progressEntry ? Number(text(progressEntry[1]).match(/(\d+(?:[.,]\d+)?)\s*%/)?.[1].replace(',', '.')) / 100 : NaN;
  const progressValue = progressExact ?? (Number.isFinite(progressText) ? progressText : null);
  const progress = progressValue !== null && progressValue >= 0 && progressValue <= 1 ? progressValue : null;

  if (!header) {
    issue(10, 'C', 'Die Kopfzeile mit „Store“ und „TGT“ fehlt. Bitte die unveränderte Samsung-Datei verwenden.');
    return { sheet: sheet.name, race: null, issues };
  }
  const headings = Object.entries(header.cells).map(([column, cell]) => ({ column, label: squash(text(cell)) })).filter(h => h.label).sort((a, b) => byColumn(a.column, b.column));
  const storeColumn = headings.find(h => h.label === 'store')!.column;
  const above = headerBlock.filter(r => r.row >= header.row - 7);
  const labelAbove = (column: string) => above.map(r => text(r.cells[column])).filter(v => squash(v) && !/^[-+]?\d+(?:[.,]\d+)?%?$/.test(v) && !UNIT_OR_ROLE.test(squash(v)));
  const weightRow = above.find(r => Object.values(r.cells).some(c => squash(text(c)) === 'weight'));
  const weightColumn = weightRow ? Object.entries(weightRow.cells).find(([, c]) => squash(text(c)) === 'weight')![0] : null;
  const weightFor = (label: string) => {
    if (!weightRow || !weightColumn) return null;
    const column = Object.keys(weightRow.cells).concat(...above.map(r => Object.keys(r.cells)))
      .filter((c, i, all) => all.indexOf(c) === i && byColumn(c, weightColumn) > 0)
      .find(c => above.some(r => r.row < weightRow.row && squash(text(r.cells[c])) === squash(label)));
    const value = column ? number(weightRow.cells[column]) : null;
    return value !== null && value >= 0 && value <= 1 ? value : null;
  };
  const targets = headings.filter(h => h.label === 'tgt');
  const categories: (SalesRaceCategory & { columns: { target: string; sellout?: string; actual?: string; achievement?: string } })[] = [];
  for (const [index, target] of targets.entries()) {
    const end = targets[index + 1]?.column;
    const block = headings.filter(h => byColumn(h.column, target.column) > 0 && (!end || byColumn(h.column, end) < 0));
    const achievement = block.find(h => h.label === 'ta')?.column;
    // Everything after the last category's T/A % belongs to OVERALL.
    const own = achievement ? block.filter(h => byColumn(h.column, achievement) <= 0) : block;
    const labels = labelAbove(target.column);
    const label = labels[0] ?? `Kategorie ${index + 1}`;
    const key = raceKey(label).replace(/ /g, '-') || 'kategorie-' + (index + 1);
    const unitLabel = squash(text(above.find(r => UNIT_OR_ROLE.test(squash(text(r.cells[target.column]))) && /^(pcs|stk|stuck|amt)$/.test(squash(text(r.cells[target.column]))))?.cells[target.column]));
    categories.push({ key, label, unit: unitLabel === 'amt' ? '€' : 'Stk.', weight: weightFor(label), columns: { target: target.column, sellout: own.find(h => h.label === 'so')?.column, actual: own.find(h => h.label === 'ttl')?.column, achievement } });
  }
  if (!categories.length) issue(header.row, 'F', 'Es wurde keine Kategorie mit „TGT“ gefunden.');
  if (new Set(categories.map(c => c.key)).size !== categories.length) issue(header.row, 'F', 'Zwei Kategorien haben denselben Namen. Bitte die Kopfzeilen der Datei prüfen.');
  for (const category of categories) if (!category.columns.actual) issue(header.row, category.columns.target, `Für ${category.label} fehlt die Spalte „TTL“.`);
  const lastAchievement = categories.at(-1)?.columns.achievement;
  const overallColumn = lastAchievement ? headings.find(h => byColumn(h.column, lastAchievement) > 0 && h.label === 'ta')?.column : undefined;
  const cutoffColumn = headings.find(h => h.label === 'cutoff')?.column;
  const weights = categories.map(c => c.weight);
  if (weights.every(w => w !== null) && categories.length && Math.abs(weights.reduce((sum, w) => sum + w!, 0) - 1) > 0.001) issue(weightRow?.row ?? 8, weightColumn ?? 'S', 'Die Gewichtung der Kategorien ergibt nicht 100 %.');

  const markets: SalesRaceMarket[] = [];
  const seen = new Map<string, number>();
  for (const row of sheet.allRows.filter(r => r.row > header.row)) {
    const storeCell = row.cells[storeColumn];
    const store = text(storeCell);
    if (!store) continue;
    if (/^(total|gesamt|summe)$/i.test(store)) continue;
    const key = marketKey(store);
    if (seen.has(key)) { issue(row.row, storeColumn, `Der Markt „${store}“ kommt doppelt vor (auch Zeile ${seen.get(key)}).`); continue; }
    seen.set(key, row.row);
    const read = (column: string | undefined) => {
      if (!column) return null;
      const cell = row.cells[column];
      if (!cell || cell.kind === 'blank' || (cell.kind === 'value' && cell.value === '')) return null;
      if (cell.kind === 'value' && typeof cell.value === 'number' && Number.isFinite(cell.value)) return cell.value;
      issue(row.row, column, cell.kind === 'uncached-formula' ? 'Formel ohne gespeicherten Wert. Bitte die Datei in Excel öffnen, speichern und erneut hochladen.' : 'Kein gültiger Zahlenwert.');
      return null;
    };
    const results = categories.map(c => {
      const target = read(c.columns.target), actual = read(c.columns.actual), sellout = read(c.columns.sellout);
      const stated = read(c.columns.achievement);
      return { key: c.key, target, sellout, actual, achievement: stated ?? (target !== null && actual !== null && target > 0 ? actual / target : null) };
    });
    const indexCell = number(Object.entries(row.cells).find(([column]) => byColumn(column, storeColumn) === -1)?.[1]);
    markets.push({ store, index: indexCell, results, overall: read(overallColumn), cutoff: read(cutoffColumn) });
  }
  if (!markets.length) issue(header.row + 1, storeColumn, 'Die Datei enthält keine Marktzeilen.');
  if (markets.length > 500) issue(header.row + 1, storeColumn, 'Die Datei enthält mehr als 500 Marktzeilen.');
  const ready = name && period && department && edi && categories.length && markets.length;
  const race: SalesRaceSource | null = ready ? {
    department: department!, name, raceKey: raceKey(name), startsOn: period!.from, endsOn: period!.through, dataFrom: edi!.from, asOf: edi!.through,
    sourceUpdatedAt, progress, categories: categories.map(({ columns, ...c }) => { void columns; return c; }), markets,
  } : null;
  return { sheet: sheet.name, race, issues };
}

/** The race row for one SEC market. A missing or ambiguous match shows nothing rather than a wrong store. */
export function raceMarketFor(market: string, markets: readonly SalesRaceMarket[]) {
  // Assignments for a second person at the same store carry a technical suffix ("MM Wien 10 Columbus_01").
  const own = market.replace(/\s*_\d+\s*$/, '');
  const scored = markets.map(entry => ({ entry, score: marketSimilarity(own, entry.store) })).sort((a, b) => b.score - a.score);
  const best = scored[0]?.score ?? 0;
  if (best < .84 || marketKey(own).length < 3) return null;
  const top = scored.filter(s => s.score === best);
  if (top.length > 1) return null;
  const runner = scored[1];
  if (best < 1 && runner && best - runner.score < .10) return null;
  return top[0].entry;
}

const addDays = (day: string, days: number) => new Date(Date.parse(day + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);
/** Earliest race end that is still shown on this calendar day. */
export const visibleRaceEnd = (calendarDay: string) => addDays(calendarDay, -SALES_RACE_AFTERGLOW_DAYS);

/** Latest delivered stand per race. A race is shown only while its latest upload is published,
 * from its start until two weeks after its end, and never with a stand from the future. */
export function currentRaces(rows: readonly StoredSalesRace[], calendarDay: string) {
  const latest = new Map<string, StoredSalesRace>();
  for (const row of [...rows].filter(r => r.as_of <= calendarDay && r.starts_on <= calendarDay && r.published_at.slice(0, 10) <= calendarDay)
    .sort((a, b) => b.as_of.localeCompare(a.as_of) || Date.parse(b.published_at) - Date.parse(a.published_at))) {
    const key = row.department_id + '|' + row.race_key;
    if (!latest.has(key)) latest.set(key, row);
  }
  return [...latest.values()].filter(r => r.status === 'published' && r.ends_on >= visibleRaceEnd(calendarDay))
    .sort((a, b) => a.department_id.localeCompare(b.department_id) || a.ends_on.localeCompare(b.ends_on) || a.name.localeCompare(b.name));
}

/** Only the own market's row leaves the backend; other markets' figures stay private. */
export function ownSalesRaces(rows: readonly StoredSalesRace[], assignment: { department_id: string; market: string }, calendarDay: string): OwnSalesRace[] {
  const departments = raceDepartmentsFor(assignment.department_id);
  return currentRaces(rows.filter(r => departments.includes(r.department_id as SalesRaceDepartment)), calendarDay).flatMap(race => {
    const market = raceMarketFor(assignment.market, race.markets);
    if (!market) return [];
    const progress = race.progress === null ? null : Number(race.progress);
    return [{ id: race.id, department: race.department_id as SalesRaceDepartment, name: race.name, startsOn: race.starts_on, endsOn: race.ends_on, dataFrom: race.data_from, asOf: race.as_of,
      sourceUpdatedAt: race.source_updated_at, publishedAt: race.published_at, progress: Number.isFinite(progress) ? progress : null, categories: race.categories, market }];
  });
}

/** Admin check before publishing: which current SEC markets of the race division get a row. */
export function raceCoverage(race: SalesRaceSource, assignments: readonly { department_id: string; market: string }[]) {
  const relevant = assignments.filter(a => raceDepartmentsFor(a.department_id).includes(race.department));
  const matched = new Set<string>(), unmatched = new Map<string, string>();
  for (const assignment of relevant) {
    const row = raceMarketFor(assignment.market, race.markets);
    if (row) matched.add(row.store); else unmatched.set(marketKey(assignment.market), assignment.market);
  }
  return { matched: matched.size, matchedStores: [...matched].sort((a, b) => a.localeCompare(b, 'de')), unmatched: [...unmatched.values()].sort((a, b) => a.localeCompare(b, 'de')) };
}
