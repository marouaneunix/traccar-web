import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateWallet, classifyRecord, aggregateActivity } from './dashboardUtils.js';

const record = (id, value, classification, extra = {}) => ({
  id,
  amount: { value, currencyCode: 'MAD' },
  recordDate: '2026-10-10T12:00:00Z',
  recordState: 'cleared',
  recordType: value > 0 ? 'income' : 'expense',
  labels: classification ? [{ name: classification }] : [],
  ...extra,
});

test('a non-working day cancels expected earnings without inflating costs', () => {
  const result = aggregateWallet([
    record('expected', 440, 'Expected earnings'),
    record('lost', -440, 'Lost earnings'),
    record('repair', -50, 'Operating cost'),
  ]);
  assert.equal(result.expectedIncome, 440);
  assert.equal(result.lostEarnings, 440);
  assert.equal(result.earned, 0);
  assert.equal(result.operatingCost, 50);
  assert.equal(result.result, -50);
  assert.equal(result.recordedNet, -50);
  assert.equal(result.complete, true);
});

test('already received driver payments are not reduced a second time', () => {
  const result = aggregateWallet([
    record('received', 4000, 'Received income'),
    record('lost', -440, 'Lost earnings'),
  ]);
  assert.equal(result.earned, 4000);
  assert.equal(result.unmatchedLoss, 440);
  assert.equal(result.complete, false);
});

const on = (day) => ({ recordDate: `2026-10-${day}T12:00:00Z` });

test('lost earnings on another day still reduce expected earnings in the period', () => {
  const result = aggregateWallet([
    record('expected', 440, 'Expected earnings'),
    record('lost', -440, 'Lost earnings', on('09')),
  ]);
  assert.equal(result.earned, 0);
  assert.equal(result.lostEarnings, 440);
  assert.equal(result.unmatchedLoss, 0);
  assert.equal(result.complete, true);
});

test('a period payout is reduced by shortfalls recorded on other days', () => {
  const result = aggregateWallet([
    record('payout', 4400, 'Expected earnings', on('10')),
    record('sunday', -440, 'Lost earnings', on('04')),
    record('sick', -440, 'Lost earnings', on('07')),
    record('repair', -100, 'Operating cost', on('06')),
  ]);
  assert.equal(result.expectedIncome, 4400);
  assert.equal(result.lostEarnings, 880);
  assert.equal(result.lostEarningsRecorded, 880);
  assert.equal(result.earned, 3520);
  assert.equal(result.result, 3420);
  assert.equal(result.complete, true);
  const payoutDay = result.days.find((day) => day.date === '2026-10-10');
  assert.equal(payoutDay.earned, 3520);
  assert.equal(payoutDay.appliedLoss, 880);
  const lossDay = result.days.find((day) => day.date === '2026-10-04');
  assert.equal(lossDay.earned, 0);
  assert.equal(lossDay.lostEarnings, 440);
});

test('the lost earnings card only counts what was actually subtracted', () => {
  const result = aggregateWallet([
    record('expected', 300, 'Expected earnings', on('10')),
    record('lost', -440, 'Lost earnings', on('12')),
  ]);
  assert.equal(result.earned, 0);
  assert.equal(result.lostEarnings, 300);
  assert.equal(result.lostEarningsRecorded, 440);
  assert.equal(result.unmatchedLoss, 140);
  assert.equal(result.expectedIncome - result.lostEarnings, result.earned);
  assert.equal(result.complete, false);
});

test('each loss uses the closest expected earnings, so daily bars stay sensible', () => {
  const result = aggregateWallet([
    record('first', 4400, 'Expected earnings', on('10')),
    record('second', 4400, 'Expected earnings', on('20')),
    record('lost', -440, 'Lost earnings', on('18')),
    record('tie', -100, 'Lost earnings', on('15')),
  ]);
  assert.equal(result.earned, 8260);
  const byDate = Object.fromEntries(result.days.map((day) => [day.date, day]));
  assert.equal(byDate['2026-10-20'].earned, 3960);
  assert.equal(byDate['2026-10-10'].earned, 4300);
  assert.equal(
    result.days.reduce((sum, day) => sum + day.earned, 0),
    result.earned,
  );
  assert.ok(result.days.every((day) => day.earned >= 0));
});

test('a loss larger than the closest expected earnings spills to the next closest', () => {
  const result = aggregateWallet([
    record('near', 200, 'Expected earnings', on('11')),
    record('far', 1000, 'Expected earnings', on('01')),
    record('lost', -500, 'Lost earnings', on('12')),
  ]);
  const byDate = Object.fromEntries(result.days.map((day) => [day.date, day]));
  assert.equal(byDate['2026-10-11'].earned, 0);
  assert.equal(byDate['2026-10-01'].earned, 700);
  assert.equal(result.earned, 700);
  assert.equal(result.unmatchedLoss, 0);
});

test('unknown costs, foreign currency, uncleared records, and transfers cannot silently become costs', () => {
  const result = aggregateWallet([
    record('unknown', -2135),
    record('foreign', -50, 'Operating cost', { amount: { value: -50, currencyCode: 'EUR' } }),
    record('pending', -50, 'Operating cost', { recordState: 'pending' }),
    record('transfer', -100, 'Operating cost', { transfer: { id: 'other' } }),
  ]);
  assert.equal(result.operatingCost, 0);
  assert.equal(result.recordedNet, -2135);
  assert.equal(result.unclassifiedCount, 1);
  assert.equal(result.excludedCount, 2);
  assert.equal(result.complete, false);
});

test('per-record overrides resolve old records; ambiguous rules remain unclassified', () => {
  const item = record('old', -50, null, { note: 'Ma khdemch' });
  assert.equal(classifyRecord(item), 'unclassified');
  assert.equal(classifyRecord(item, { overrides: { old: 'operatingCost' } }), 'operatingCost');
  assert.equal(
    classifyRecord(record('ambiguous', -50, 'Cost'), {
      rules: { operatingCost: 'Cost', lostEarnings: 'Cost' },
    }),
    'unclassified',
  );
});

test('advances and household withdrawals affect recorded movement separately from operations', () => {
  const result = aggregateWallet([
    record('income', 440, 'Received income'),
    record('advance', -200, 'Advance'),
    record('home', -100, 'Household'),
    record('adjust', 20, 'Adjustment'),
  ]);
  assert.equal(result.earned, 440);
  assert.equal(result.result, 440);
  assert.equal(result.recordedNet, 160);
  assert.equal(result.advance, 200);
  assert.equal(result.household, 100);
  assert.equal(result.adjustment, 20);
});

test('duplicate records are counted once and decimal amounts are summed in minor units', () => {
  const item = record('one', 0.1, 'Received income');
  const result = aggregateWallet([item, item, record('two', 0.2, 'Received income')]);
  assert.equal(result.earned, 0.3);
  assert.equal(result.transactions.length, 2);
});

test('vehicle activity uses trip duration, not engine hours, for driving time', () => {
  const result = aggregateActivity(
    [
      { startTime: '2026-10-10T12:00:00Z', distance: 100000 },
      { startTime: '2026-10-09T12:00:00Z', distance: 0 },
    ],
    [{ duration: 7200000 }],
  );
  assert.equal(result.distance, 100000);
  assert.equal(result.drivingHours, 2);
  assert.equal(result.activeDays, 1);
});

test('daily summaries and live reports add up without counting a day twice', () => {
  const result = aggregateActivity(
    [{ startTime: '2026-12-26T12:00:00Z', distance: 50000 }],
    [{ duration: 1800000 }, { duration: 1800000 }],
    [
      { summaryDay: '2026-06-01', distance: 300000, drivingTime: 18000000, tripCount: 12 },
      { summaryDay: '2026-06-02', distance: 0, drivingTime: 0, tripCount: 0 },
    ],
  );
  assert.equal(result.distance, 350000);
  assert.equal(result.drivingHours, 6);
  assert.equal(result.activeDays, 2);
  assert.equal(result.tripCount, 14);
  assert.deepEqual(
    result.days.map((day) => day.date),
    ['2026-06-01', '2026-06-02', '2026-12-26'],
  );
  assert.equal(result.days[0].distance, 300);
});

test('activity works with daily summaries only', () => {
  const result = aggregateActivity(
    [],
    [],
    [{ summaryDay: '2026-05-01', distance: 120000, drivingTime: 7200000, tripCount: 3 }],
  );
  assert.equal(result.distance, 120000);
  assert.equal(result.drivingHours, 2);
  assert.equal(result.activeDays, 1);
  assert.equal(result.tripCount, 3);
});
