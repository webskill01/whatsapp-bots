import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemberHandlers } from '../core/handlers/memberHandlers.js';
import { clampedBillingDate, daysFromToday, formatDate, parseDate } from '../core/globalConfig.js';
import { removalDue } from '../core/appFlow.js';

const log = { info() {}, warn() {}, error() {} };
const cfg = { overdue: { consolidatedListDays: 7 } };
const ago = (n) => formatDate(new Date(Date.now() - n * 864e5));
const setup = (row) => {
  let m = { name: 'Ravi', phone: '9000000001', status: 'ACTIVE', delayUntil: '', skipReason: '', ...row };
  const store = { getAll: () => [m], findByPhone: (p) => (p === m.phone ? { ...m } : null), async update(_p, u) { m = { ...m, ...u }; } };
  return { h: createMemberHandlers(store, {}, cfg, log), row: () => m };
};
const nextMonth = (s, n = 1) => { const d = parseDate(s); return formatDate(clampedBillingDate(d.getFullYear(), d.getMonth() + n, d.getDate())); };

test('skip: one month later, still ACTIVE, so they come up for removal again after it', async () => {
  const { h, row } = setup({ billingDate: ago(8) });
  assert.ok(removalDue(row(), cfg));
  assert.match(await h.handleSkip(['9000000001', 'accident']), /skipped for this month/);
  assert.equal(row().status, 'ACTIVE');
  assert.equal(row().billingDate, nextMonth(ago(8)));
  assert.equal(removalDue(row(), cfg), false);
  assert.ok(removalDue({ ...row(), billingDate: ago(8) }, cfg), 'once the new date is a week past');
});

test('skip: works with no reason; months overdue lands on their next date ahead, within a month', async () => {
  const { h, row } = setup({ billingDate: ago(160), status: 'SKIPPED' });
  await h.handleSkip(['9000000001']);
  assert.equal(row().status, 'ACTIVE');
  const d = daysFromToday(row().billingDate);
  assert.ok(d > 0 && d <= 31, `${d} days ahead`);
});

test('skip: refuses REMOVED people and unreadable dates, writes nothing', async () => {
  for (const r of [{ status: 'REMOVED', billingDate: ago(8) }, { billingDate: '' }]) {
    const { h, row } = setup(r); const before = { ...row() };
    assert.match(await h.handleSkip(['9000000001', 'x']), /^(⚠️|❌)/);
    assert.deepEqual(row(), before);
  }
});

test('skipalways: never due, date untouched; unskip says how overdue they are', async () => {
  const { h, row } = setup({ billingDate: ago(90) });
  assert.match(await h.handleSkipAlways(['9000000001']), /Missing/);
  await h.handleSkipAlways(['9000000001', 'group', 'admin']);
  assert.deepEqual([row().status, row().skipReason, row().billingDate], ['SKIPPED', 'group admin', ago(90)]);
  assert.equal(removalDue(row(), cfg), false);
  assert.match(await h.handleUnskip(['9000000001']), /90 days overdue/);
  assert.equal(row().status, 'ACTIVE');
});
