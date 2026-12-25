import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { createJoinWatch, WATCH_MS } from '../core/joinWatch.js';
import { createGroupManager } from '../core/groupManager.js';

const log = { info() {}, warn() {} };
const A = '9000000001', B = '9000000002';
const req = (p) => ({ jid: `${p}5@lid`, phone_number: `91${p}@s.whatsapp.net` });

function setup(status = {}) {
  const config = { botDir: fs.mkdtempSync(path.join(os.tmpdir(), 'jw-')), paidGroups: ['g1', 'g2'], rateLimits: { groupOpGapMinMs: 0, groupOpGapMaxMs: 0 } };
  const pending = { g1: [], g2: [] }, acted = [];
  let scans = 0;
  const sock = {
    groupMetadata: async (g) => ({ subject: g }),
    groupRequestParticipantsList: async (g) => { if (g === 'g1') scans++; return [...pending[g]]; },
    groupRequestParticipantsUpdate: async (g, [jid], a) => { acted.push(`${a} ${g} ${jid.slice(0, 10)}`); pending[g] = pending[g].filter(p => p.jid !== jid); },
  };
  const groups = createGroupManager(sock, config, log);
  const store = { findByPhone: (p) => (status[p] ? { status: status[p] } : null) };
  const make = () => createJoinWatch({ config, log, store, getGroups: () => groups });
  return { make, pending, acted, status, groups, scans: () => scans };
}

// Side by side: each scan really waits 1–1.5 s between groups.
describe('join watch', { concurrency: true }, () => {
test('approves only the watched number, late requests and restarts included, then stops', async () => {
  const t = setup({ [A]: 'ACTIVE' });
  t.make().watch(A);
  const w = t.make();                       // restarted
  t.pending.g1 = [req(A), req(B)];
  await w.check(Date.now() + 5 * 3600e3);   // five hours later
  assert.deepEqual(t.acted, [`approve g1 ${A}`]);
  assert.deepEqual(w.list(), [A]);          // g2 still to come
  t.pending.g2 = [req(A)];
  await w.check();
  assert.deepEqual(t.acted, [`approve g1 ${A}`, `approve g2 ${A}`]);
  assert.deepEqual(w.list(), []);
  assert.equal(t.pending.g1.length, 1);     // the stranger still waits for the operator
});

test('not approved: 3 days over, removed after the links, or rejected', async () => {
  const t = setup({ [A]: 'ACTIVE', [B]: 'REMOVED' });
  const w = t.make();
  t.pending.g1 = [req(A), req(B)];
  w.watch(A); await w.check(Date.now() + WATCH_MS + 1);
  w.watch(A); t.status[A] = 'REMOVED'; await w.check();
  w.watch(B); w.unwatch(B); await w.check();
  assert.deepEqual(t.acted, []);
  w.watch(B); await w.check();              // links sent to an already-removed person → approved
  assert.deepEqual(t.acted, [`approve g1 ${B}`]);
});

test('scan pace: every tick in the first hour, then every 15 min; no scan with nobody watched', async () => {
  const t = setup(), w = t.make(), now = Date.now(), min = 60e3;
  await w.tick(now); assert.equal(t.scans(), 0);
  w.watch(A);
  await w.tick(now + 5 * min); await w.tick(now + 10 * min); assert.equal(t.scans(), 2);
  await w.tick(now + 120 * min); await w.tick(now + 125 * min); await w.tick(now + 130 * min); assert.equal(t.scans(), 3);
  await w.tick(now + 135 * min); assert.equal(t.scans(), 4);
});

test('approve [phone] still counts groups', async () => {
  const t = setup();
  t.pending.g1 = [req(A)]; t.pending.g2 = [req(A), req(B)];
  assert.deepEqual(await t.groups.approveByPhone(A), { found: 2, approved: 2, failed: 0 });
});
});
