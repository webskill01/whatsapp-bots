import test from 'node:test';
import assert from 'node:assert/strict';
import { contactLabel, renewedSince } from '../core/contacts.js';

test('contact names: group "Name - DD", app payers "Name - DD EC"', () => {
  assert.equal(contactLabel('Ravi Kumar', '05-01-2027'), 'Ravi Kumar - 05');
  assert.equal(contactLabel('Ravi', '05-01-2027', true), 'Ravi - 05 EC');
  assert.equal(contactLabel('Ravi', '05-01-2027', true, 'MT'), 'Ravi - 05 EC MT');
  assert.equal(contactLabel('Sonu', '02-01-2027', false, '', 'D'), 'Sonu - 2 D');
  assert.equal(contactLabel('Sonu', '02-01-2027', true, '', 'D'), 'Sonu - 02 EC');
});

test('savecontacts: real renewals since the date only', () => {
  const row = { name: 'A', billingDate: '10-01-2027', paidLast: 100 };
  const rows = [
    { ...row, phone: '1', lastRenewed: '05-12-2026 20:19' },
    { ...row, phone: '2', lastRenewed: '04-12-2026 23:59' },
    { ...row, phone: '3', lastRenewed: '05-12-2026 20:19', paidLast: 0 },   // re-queued, never paid
    { ...row, phone: '4', lastRenewed: '15-12-2026 13:14', name: ' ' },
    { ...row, phone: '5', lastRenewed: '' },
    { ...row, phone: '6', lastRenewed: '02-01-2027 09:00' },
  ];
  assert.deepEqual(renewedSince(rows, '05-12-2026').map(m => m.phone), ['1', '6']);
});
