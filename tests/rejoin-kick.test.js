import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemberHandlers } from '../core/handlers/memberHandlers.js';
import { formatDate, nextBillingForDay } from '../core/globalConfig.js';

const log = { info() {}, warn() {}, error() {} };
const cfg = { overdue: { consolidatedListDays: 7 }, joining: { fee: 90 }, paidGroups: ['g1', 'g2'], messages: {} };
const setup = (row, result) => {
  let m = row && { name: 'Ravi', phone: '9000000001', status: 'ACTIVE', billingDate: '01-01-2026', paidLast: 45, ...row };
  const store = { getAll: () => (m ? [m] : []), findByPhone: (p) => (m && p === m.phone ? { ...m } : null),
    async update(_p, u) { m = { ...m, ...u }; }, async add(x) { m = { ...x }; return m; } };
  return { h: createMemberHandlers(store, { removeFromAllGroups: async () => result }, cfg, log), row: () => m };
};
// Two days from now: "next month, that day" used to be 2 days away around a month end.
const soon = new Date(Date.now() + 2 * 864e5).getDate();

test('rejoin: no money unless "paid" is typed; the day follows the same rule as renewed', async () => {
  for (const [args, paid] of [[[], 0], [['paid'], 90], [[String(soon), 'paid'], 90], [['paid', String(soon)], 90]]) {
    const { h, row } = setup({ status: 'REMOVED' });
    const reply = await h.handleRejoin(['9000000001', ...args]);
    assert.equal(row().paidLast, paid, args.join(' '));
    assert.equal(row().status, 'ACTIVE');
    assert.match(reply, paid ? /₹90 recorded/ : /No payment recorded/);
    assert.equal(row().billingDate, formatDate(nextBillingForDay(args.includes(String(soon)) ? soon : new Date().getDate())));
  }
});

test('addsilent: a day just ahead means next month, never days away', async () => {
  const { h, row } = setup(null);
  await h.handleSilentAdd(['Ravi', '9000000001']);
  assert.equal(row().billingDate, formatDate(nextBillingForDay(new Date().getDate())));
});

test('add / addsilent: 91 without a + stays out of the name', async () => {
  for (const args of [['Simranpreet', '91', '98789', '77186'], ['Simranpreet', '+91', '98789', '77186'], ['Simranpreet', '91', '9878977186', '15']]) {
    const { h, row } = setup(null);
    await h.handleSilentAdd(args);
    assert.deepEqual([row().name, row().phone], ['Simranpreet', '9878977186'], args.join(' '));
  }
});

test('kick: still in a group (refused or cut off) → row unchanged; out of all, or WhatsApp offline → REMOVED', async () => {
  for (const [result, want] of [
    [{ removed: ['g1'], failed: [{ groupId: 'g2', reason: 'x' }] }, 'ACTIVE'],
    [{ removed: ['g1'], failed: [] }, 'ACTIVE'],
    [{ removed: ['g1', 'g2'], failed: [] }, 'REMOVED'],
    [{ removed: [], failed: [] }, 'REMOVED'],
  ]) {
    const { h, row } = setup({}, result);
    const reply = await h.handleKick(['9000000001']);
    assert.equal(row().status, want);
    assert.match(reply, want === 'ACTIVE' ? /still in 1/ : /Removed Ravi from [02]\/2/);
  }
});
