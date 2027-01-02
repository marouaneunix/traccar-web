import dayjs from 'dayjs';

export const classificationKeys = {
  receivedIncome: 'dashboardReceivedIncome',
  expectedIncome: 'dashboardExpectedIncome',
  lostEarnings: 'dashboardLostEarnings',
  operatingCost: 'dashboardOperatingCosts',
  advance: 'dashboardAdvances',
  household: 'dashboardHousehold',
  adjustment: 'dashboardAdjustments',
  ignore: 'dashboardExcluded',
  unclassified: 'dashboardUnclassified',
};

export const defaultRules = {
  expectedIncome: 'Expected earnings',
  receivedIncome: 'Received income',
  lostEarnings: 'Lost earnings',
  operatingCost: 'Operating cost',
  advance: 'Advance',
  household: 'Household',
  adjustment: 'Adjustment',
};

const normalize = (value) =>
  String(value || '')
    .normalize('NFKC')
    .trim()
    .toLowerCase();

export const classifyRecord = (record, settings = {}) => {
  if (record.transfer || record.recordType === 'transfer') {
    return 'ignore';
  }
  const override = settings.overrides?.[record.id];
  if (override && Object.hasOwn(classificationKeys, override)) {
    return override;
  }
  const names = new Set([
    normalize(record.category?.name),
    ...(record.labels || []).map((label) => normalize(label.name)),
  ]);
  const rules = Object.fromEntries(
    Object.keys(defaultRules).map((key) => [key, settings.rules?.[key] ?? defaultRules[key]]),
  );
  const matches = Object.entries(rules).filter(([, labels]) =>
    String(labels || '')
      .split(',')
      .some((label) => label.trim() && names.has(normalize(label))),
  );
  if (matches.length === 1) {
    return matches[0][0];
  }
  if (matches.length > 1) {
    return 'unclassified';
  }
  return record.recordType === 'income' && record.category?.group?.id === 'income'
    ? 'receivedIncome'
    : 'unclassified';
};

const emptyDay = (date) => ({
  date,
  receivedIncome: 0,
  expectedIncome: 0,
  lostEarnings: 0,
  appliedLoss: 0,
  operatingCost: 0,
  earned: 0,
  result: 0,
});

const dayNumber = (key) => Date.parse(`${key}T00:00:00Z`) / 86400000;

// Lost earnings reduce expected earnings anywhere in the selected period, not only on the
// same recorded day: payouts are often recorded once per period and shortfalls on other days.
// Each loss, oldest first, uses the expected earnings closest in date (same day first, then
// the nearest day, earlier day on a tie). The deduction is shown on the day the expected
// earnings were recorded, so daily bars never go below zero and add up to the period total.
// Received income is already net of shortfalls, so losses never reduce it.
const applyLosses = (days) => {
  const sorted = [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
  const remaining = new Map(sorted.map((daily) => [daily.date, daily.expectedIncome]));
  let unmatched = 0;
  sorted
    .filter((daily) => daily.lostEarnings > 0)
    .forEach((lossDay) => {
      let loss = lossDay.lostEarnings;
      const target = dayNumber(lossDay.date);
      const candidates = sorted
        .filter((daily) => remaining.get(daily.date) > 0)
        .map((daily) => ({ daily, distance: Math.abs(dayNumber(daily.date) - target) }))
        .sort((a, b) => a.distance - b.distance || a.daily.date.localeCompare(b.daily.date));
      candidates.forEach(({ daily }) => {
        if (loss <= 0) {
          return;
        }
        const applied = Math.min(loss, remaining.get(daily.date));
        remaining.set(daily.date, remaining.get(daily.date) - applied);
        daily.appliedLoss += applied;
        loss -= applied;
      });
      unmatched += loss;
    });
  return unmatched;
};

export const aggregateWallet = (records, settings = {}, currency = 'MAD') => {
  const totals = {
    receivedIncome: 0,
    expectedIncome: 0,
    lostEarnings: 0,
    lostEarningsRecorded: 0,
    operatingCost: 0,
    advance: 0,
    household: 0,
    adjustment: 0,
    recordedNet: 0,
    earned: 0,
    result: 0,
    unmatchedLoss: 0,
    unclassifiedCount: 0,
    excludedCount: 0,
  };
  const days = new Map();
  const seen = new Set();
  const transactions = [];
  records.forEach((record) => {
    if (seen.has(record.id)) {
      return;
    }
    seen.add(record.id);
    const value = record.amount?.value;
    const date = dayjs(record.recordDate);
    const excluded =
      record.recordState !== 'cleared' ||
      record.amount?.currencyCode !== currency ||
      !Number.isFinite(value) ||
      !date.isValid();
    let classification = excluded ? 'ignore' : classifyRecord(record, settings);
    const income = ['receivedIncome', 'expectedIncome'].includes(classification);
    const outflow = ['lostEarnings', 'operatingCost', 'advance', 'household'].includes(
      classification,
    );
    if (!excluded && ((income && value < 0) || (outflow && value > 0))) {
      classification = 'unclassified';
    }
    transactions.push({ ...record, classification, excluded });
    if (excluded || classification === 'ignore') {
      if (excluded) {
        totals.excludedCount += 1;
      }
      return;
    }
    // Sum integer minor units, then convert once for display.
    const amount = Math.round(value * 100);
    totals.recordedNet += amount;
    const key = date.locale('en').format('YYYY-MM-DD');
    if (!days.has(key)) {
      days.set(key, emptyDay(key));
    }
    const daily = days.get(key);
    if (classification === 'unclassified') {
      totals.unclassifiedCount += 1;
    } else if (classification === 'adjustment') {
      totals.adjustment += amount;
    } else {
      totals[classification] += Math.abs(amount);
      if (classification in daily) {
        daily[classification] += Math.abs(amount);
      }
    }
  });
  totals.lostEarningsRecorded = totals.lostEarnings;
  totals.unmatchedLoss = applyLosses(days);
  // Only the part of lost earnings that reduced expected earnings is reported as lost.
  totals.lostEarnings = totals.lostEarningsRecorded - totals.unmatchedLoss;
  days.forEach((daily) => {
    daily.earned = daily.receivedIncome + daily.expectedIncome - daily.appliedLoss;
    daily.result = daily.earned - daily.operatingCost;
    totals.earned += daily.earned;
    totals.result += daily.result;
    Object.keys(daily)
      .filter((key) => key !== 'date')
      .forEach((key) => {
        daily[key] /= 100;
      });
  });
  Object.keys(totals)
    .filter((key) => !key.endsWith('Count'))
    .forEach((key) => {
      totals[key] /= 100;
    });
  return {
    ...totals,
    complete: !totals.unclassifiedCount && !totals.excludedCount && !totals.unmatchedLoss,
    days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
    transactions: transactions.sort(
      (a, b) => dayjs(b.recordDate).valueOf() - dayjs(a.recordDate).valueOf(),
    ),
  };
};

// Days that already have a server-side daily summary come from `daily` (kept after the detailed
// positions are deleted); the rest of the period comes from the live summary and trips reports.
export const aggregateActivity = (summaries, trips, daily = []) => {
  const days = [
    ...daily.map((item) => ({ date: item.summaryDay, distance: item.distance || 0 })),
    ...summaries.map((item) => ({
      date: dayjs(item.startTime).locale('en').format('YYYY-MM-DD'),
      distance: item.distance || 0,
    })),
  ].sort((a, b) => a.date.localeCompare(b.date));
  const drivingTime =
    daily.reduce((sum, item) => sum + (item.drivingTime || 0), 0) +
    trips.reduce((sum, item) => sum + (item.duration || 0), 0);
  return {
    distance: days.reduce((sum, item) => sum + item.distance, 0),
    drivingHours: drivingTime / 3600000,
    activeDays: new Set(days.filter((item) => item.distance > 0).map((item) => item.date)).size,
    tripCount: daily.reduce((sum, item) => sum + (item.tripCount || 0), 0) + trips.length,
    days: days.map((item) => ({ date: item.date, distance: item.distance / 1000 })),
  };
};
