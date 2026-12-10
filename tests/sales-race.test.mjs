import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { zipSync, strToU8 } from 'fflate';
import { readWorkbook } from '../src/workbook.ts';
import { readSalesRace, raceMarketFor, ownSalesRaces, currentRaces, raceCoverage, raceDepartmentsFor, raceDepartment } from '../src/salesRace.ts';

// Synthetic Samsung "Result" layout (Type: Sales Race). Store names and figures are invented.
const v = value => ({ kind: 'value', value });
function raceSheet({ type = 'Sales Race', division = 'HE', period = '01.12.2026 - 31.12.2026', edi = '01.12.2026 - 07.12.2026', stores } = {}) {
  const rows = [
    { row: 1, cells: { A: v('Name'), D: v('Updated at') } },
    { row: 2, cells: { A: v('Demo TV-AV Sales Race Q4'), D: v(46364.5) } },
    { row: 3, cells: { A: v('Type'), B: v(type), D: v('Progress: 23%') } },
    { row: 4, cells: { A: v('Date'), B: v(period), F: v('TV'), J: v('AV'), N: v('OVERALL'), S: v('HE'), T: v('TV'), U: v('AV') } },
    { row: 5, cells: { A: v('Division'), B: v(division), D: v(0.2258), N: v('Achievement') } },
    { row: 6, cells: { F: v('TV'), J: v('AV') } },
    { row: 8, cells: { A: v('Requester'), B: v('someone@example.com'), F: v('Pcs'), G: v('Pcs'), H: v('Pcs'), I: v('%'), J: v('Pcs'), K: v('Pcs'), L: v('Pcs'), M: v('%'), N: v('%'), O: v('%'), S: v('Weight'), T: v(0.85), U: v(0.15) } },
    { row: 9, cells: { A: v('EDI Data period'), B: v(edi), F: v('Target'), G: v('Achieved'), H: v('Weighted'), I: v('Achieved'), J: v('Target'), K: v('Achieved'), L: v('Weighted'), M: v('Achieved'), N: v('Achieved'), O: v('Achieved') } },
    { row: 10, cells: { B: v('Index'), C: v('Store'), D: v('SEC'), E: v('HOURS'), F: v('TGT'), G: v('S/O'), H: v('TTL'), I: v('T/A %'), J: v('TGT'), K: v('S/O'), L: v('TTL'), M: v('T/A %'), N: v('T/A %'), O: v('Cut-off') } },
    ...(stores ?? [
      ['MM Musterstadt Nord', 'Anna Beispiel', '35', 40, 7, 10, 10 / 40, 10, 2, 2, .2, .2425, .2425],
      ['MM Beispielhausen 22 Ost', 'TV-Part', '17,5', 20, 25, 30, 1.5, 4, 4, 4, 1, 1.425, 1],
      ['MM Probedorf', '', '', 30, -1, -1, -1 / 30, 5, 0, 0, 0, -.0283, -.0283],
    ]).map((s, i) => ({ row: 11 + i, cells: { B: v(i + 1), C: v(s[0]), D: v(s[1]), E: v(s[2]), F: v(s[3]), G: v(s[4]), H: v(s[5]), I: v(s[6]), J: v(s[7]), K: v(s[8]), L: v(s[9]), M: v(s[10]), N: v(s[11]), O: v(s[12]) } })),
    { row: 20, cells: { B: v(10) } },
  ];
  return { name: 'Result', dimension: 'A1:U70', columns: [], rows: rows.length, headerRow: 10, date1904: false, data: [], allRows: rows };
}

test('a Sales Race workbook is recognised by its type cell and read per store and category', () => {
  const parsed = readSalesRace([{ ...raceSheet(), name: 'SEC' }, raceSheet()], 'HE Tracker_Demo Sales Race.xlsx');
  assert.deepEqual(parsed.issues, []);
  const race = parsed.race;
  assert.equal(parsed.sheet, 'Result');
  assert.equal(race.department, 'HE');
  assert.equal(race.name, 'Demo TV-AV Sales Race Q4');
  assert.deepEqual([race.startsOn, race.endsOn, race.dataFrom, race.asOf], ['2026-12-01', '2026-12-31', '2026-12-01', '2026-12-07']);
  assert.equal(race.sourceUpdatedAt, '2026-12-08T12:00:00');
  assert.equal(race.progress, 0.2258);
  assert.deepEqual(race.categories, [{ key: 'tv', label: 'TV', unit: 'Stk.', weight: .85 }, { key: 'av', label: 'AV', unit: 'Stk.', weight: .15 }]);
  assert.equal(race.markets.length, 3);
  assert.deepEqual(race.markets[0].results[0], { key: 'tv', target: 40, sellout: 7, actual: 10, achievement: .25 });
  assert.deepEqual(race.markets[2].results[0].actual, -1);
  assert.equal(race.markets[1].cutoff, 1);
  // SEC names and HOURS never leave the workbook.
  assert.doesNotMatch(JSON.stringify(race), /Anna|Beispiel\b|TV-Part|17,5|someone@/);
});

test('ordinary trackers are not sales races and keep their weekly path', () => {
  assert.equal(readSalesRace([raceSheet({ type: 'Standard' })], 'HE Tracker_HE SEC Monthly 202612.xlsx'), null);
  assert.equal(readSalesRace([{ name: 'Pivot Liste', allRows: [{ row: 1, cells: { A: v('Type'), B: v('Monthly') } }] }], 'HE.xlsx'), null);
});

test('IM races come as division MX; wrong division, file prefix and periods are reported', () => {
  assert.equal(raceDepartment('MX'), 'IM');
  assert.equal(readSalesRace([raceSheet({ division: 'MX' })], 'IM Tracker_X.xlsx').race.department, 'IM');
  const da = readSalesRace([raceSheet({ division: 'HA' })], 'HA Tracker.xlsx');
  assert.equal(da.race, null);assert.match(da.issues[0].message, /HE und IM/);
  assert.match(readSalesRace([raceSheet({ division: 'MX' })], 'HE Tracker_X.xlsx').issues[0].message, /Dateiname beginnt mit HE/);
  assert.match(readSalesRace([raceSheet({ edi: '01.01.2027 - 07.01.2027' })], 'HE.xlsx').issues[0].message, /außerhalb des Aktionszeitraums/);
  assert.match(readSalesRace([raceSheet({ period: '31.12.2026 - 01.12.2026' })], 'HE.xlsx').issues[0].message, /Aktionszeitraum fehlt/);
});

test('duplicate stores, unreadable cells and weights that do not add up are blocking issues', () => {
  const stores = [['MM Musterstadt', '', '', 10, 1, 1, .1, 2, 0, 0, 0, .085, .085], ['MM Musterstadt', '', '', 10, 1, 1, .1, 2, 0, 0, 0, .085, .085]];
  assert.match(readSalesRace([raceSheet({ stores })], 'HE.xlsx').issues[0].message, /doppelt/);
  const sheet = raceSheet();sheet.allRows.find(r => r.row === 11).cells.H = { kind: 'uncached-formula', value: null };
  assert.match(readSalesRace([sheet], 'HE.xlsx').issues[0].message, /Formel ohne gespeicherten Wert/);
  const weights = raceSheet();weights.allRows.find(r => r.row === 8).cells.U = v(.25);
  assert.match(readSalesRace([weights], 'HE.xlsx').issues[0].message, /100 %/);
});

test('the real xlsx reader path recognises the race (synthetic archive)', () => {
  const cell = (ref, value) => typeof value === 'number' ? `<c r="${ref}"><v>${value}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
  const rows = raceSheet().allRows.map(r => `<row r="${r.row}">${Object.entries(r.cells).map(([c, x]) => cell(c + r.row, x.value)).join('')}</row>`).join('');
  const bytes = zipSync({
    'xl/workbook.xml': strToU8('<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Result" sheetId="1" r:id="r1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/worksheets/sheet1.xml': strToU8(`<worksheet><sheetData>${rows}</sheetData></worksheet>`),
  });
  const race = readSalesRace(readWorkbook(bytes, 'HE Tracker_Demo Sales Race.xlsx'), 'HE Tracker_Demo Sales Race.xlsx').race;
  assert.equal(race.markets.length, 3);assert.equal(race.categories.length, 2);
});

const markets = [{ store: 'MM SCS Nordring', results: [] }, { store: 'MM Wien 10 Columbus', results: [] }, { store: 'MM Wien 22 Donauzentrum', results: [] }, { store: 'MM Wien 22 Stadlau', results: [] }, { store: 'MM St. Pölten', results: [] }];
test('a SEC market finds exactly its race row, including technical suffixes, and never a neighbour', () => {
  assert.equal(raceMarketFor('MM SCS Nordring_090', markets).store, 'MM SCS Nordring');
  assert.equal(raceMarketFor('MM Wien 10 Columbus_01', markets).store, 'MM Wien 10 Columbus');
  assert.equal(raceMarketFor('Media Markt St. Pölten', markets).store, 'MM St. Pölten');
  assert.equal(raceMarketFor('MM Wien 22 Donauzentrum', markets).store, 'MM Wien 22 Donauzentrum');
  assert.equal(raceMarketFor('e4you Klagenfurt', markets), null);
  assert.equal(raceMarketFor('MM Wien 21 Floridsdorf', markets), null);
});

test('Lighthouse SECs receive HE and IM races; DA and ST never do', () => {
  assert.deepEqual(raceDepartmentsFor('LH'), ['HE', 'IM']);
  assert.deepEqual(raceDepartmentsFor('DA'), []);assert.deepEqual(raceDepartmentsFor('ST'), []);
});

const stored = (patch = {}) => ({ id: 'r1', department_id: 'HE', name: 'Demo Race', race_key: 'demo race', starts_on: '2026-12-01', ends_on: '2026-12-31', data_from: '2026-12-01', as_of: '2026-12-07', source_updated_at: null, progress: '0.23', categories: [{ key: 'tv', label: 'TV', unit: 'Stk.', weight: 1 }], markets: [{ store: 'MM SCS Nordring', index: 1, results: [{ key: 'tv', target: 10, sellout: 1, actual: 1, achievement: .1 }], overall: .1, cutoff: .1 }, { store: 'MM Wels', index: 2, results: [{ key: 'tv', target: 5, sellout: 5, actual: 5, achievement: 1 }], overall: 1, cutoff: 1 }], status: 'published', published_at: '2026-12-08T10:00:00Z', ...patch });

test('the newest stand per race wins; hidden, finished and future stands are not shown', () => {
  const newer = stored({ id: 'r2', as_of: '2026-12-14', published_at: '2026-12-15T09:00:00Z' });
  assert.deepEqual(currentRaces([stored(), newer], '2026-12-16').map(r => r.id), ['r2']);
  assert.deepEqual(currentRaces([stored(), newer], '2026-12-10').map(r => r.id), ['r1']);
  assert.deepEqual(currentRaces([stored({ status: 'hidden' }), newer], '2026-12-10').map(r => r.id), []);
  assert.deepEqual(currentRaces([stored(), { ...newer, status: 'hidden' }], '2026-12-16').map(r => r.id), []);
  assert.deepEqual(currentRaces([stored()], '2027-01-14').map(r => r.id), ['r1']);
  assert.deepEqual(currentRaces([stored()], '2027-01-15').map(r => r.id), []);
  assert.deepEqual(currentRaces([stored()], '2026-11-30').map(r => r.id), []);
});

test('a SEC receives only the row of the own market, never other stores', () => {
  const own = ownSalesRaces([stored()], { department_id: 'HE', market: 'MM SCS Nordring_141' }, '2026-12-10');
  assert.equal(own.length, 1);assert.equal(own[0].market.store, 'MM SCS Nordring');
  assert.equal(own[0].progress, .23);
  assert.doesNotMatch(JSON.stringify(own), /MM Wels/);
  assert.deepEqual(ownSalesRaces([stored()], { department_id: 'IM', market: 'MM SCS Nordring' }, '2026-12-10'), []);
  assert.equal(ownSalesRaces([stored()], { department_id: 'LH', market: 'MM SCS Nordring' }, '2026-12-10').length, 1);
  assert.deepEqual(ownSalesRaces([stored()], { department_id: 'HE', market: 'MM Linz Passage' }, '2026-12-10'), []);
});

test('coverage lists SEC markets of the race division without a race row', () => {
  const race = readSalesRace([raceSheet()], 'HE.xlsx').race;
  const coverage = raceCoverage(race, [{ department_id: 'HE', market: 'MM Musterstadt Nord' }, { department_id: 'HE', market: 'MM Musterstadt Nord_01' }, { department_id: 'HE', market: 'MM Fehlt' }, { department_id: 'IM', market: 'MM Probedorf' }, { department_id: 'LH', market: 'MM Probedorf' }]);
  assert.deepEqual(coverage, { matched: 2, matchedStores: ['MM Musterstadt Nord', 'MM Probedorf'], unmatched: ['MM Fehlt'] });
});

// Optional check against the original Samsung files: set SALES_RACE_SAMPLES to a folder with them.
test('original HE and IM sales race files parse without issues', async t => {
  const folder = process.env.SALES_RACE_SAMPLES;
  if (!folder) { t.skip('Original Samsung files are not part of the repository.'); return; }
  const files = (await readdir(folder)).filter(f => /Sales Race.*\.xlsx$/i.test(f));
  assert.ok(files.length >= 2);
  for (const file of files) {
    const parsed = readSalesRace(readWorkbook(await readFile(folder + '/' + file), file), file);
    assert.deepEqual(parsed.issues, []);
    const race = parsed.race;
    assert.ok(race.markets.length > 40);
    assert.ok(Math.abs(race.categories.reduce((sum, c) => sum + c.weight, 0) - 1) < 1e-9);
    for (const market of race.markets) {
      // Overall equals the weighted category achievements, as in the Samsung formula.
      const weighted = race.categories.reduce((sum, c, i) => sum + c.weight * (market.results[i].achievement ?? 0), 0);
      assert.ok(Math.abs(weighted - market.overall) < 1e-9, market.store);
      assert.equal(market.cutoff, Math.min(1, market.overall));
    }
  }
});
