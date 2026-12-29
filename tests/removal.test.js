import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRemovalEngine, removalWaitMs } from '../core/removalEngine.js';
import { loadConfig } from '../core/globalConfig.js';

const log = { info() {}, warn() {}, error() {} };

function makeConfig(botDir) {
  return {
    botDir,
    paidGroups: ['g1@g.us', 'g2@g.us'],
    overdue: { consolidatedListDays: 7 },
    rateLimits: { groupOpGapMinMs: 1, groupOpGapMaxMs: 1 },
  };
}

// An overdue (8 days) ACTIVE member so getRemovalList() picks them up.
function makeMember(phone) {
  const d = new Date();
  d.setDate(d.getDate() - 8);
  const billingDate = `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()}`;
  return { name: `M${phone}`, phone, status: 'ACTIVE', billingDate, delayUntil: '' };
}

function makeStore(members) {
  return {
    async refresh() {},
    getAll() { return members.map(m => ({ ...m })); },
    getActive() { return members.filter(m => m.status === 'ACTIVE').map(m => ({ ...m })); },
    findByPhone(p) { const m = members.find(x => x.phone === p); return m ? { ...m } : null; },
    async update(p, u) { const i = members.findIndex(x => x.phone === p); if (i >= 0) members[i] = { ...members[i], ...u }; },
  };
}

test('a member is NOT marked REMOVED when the socket drops mid-removal', async () => {
  const botDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-'));
  const config = makeConfig(botDir);
  const members = [makeMember('9000000001')];
  const store = makeStore(members);

  // Socket is alive through the initial guard and the first group removal, then drops — so the
  // group loop is interrupted before finishing all groups (interrupted=true, partial removal).
  let removedOne = false;
  const sock = {
    get user() { return removedOne ? null : { id: 'me' }; },
    async groupParticipantsUpdate() { removedOne = true; },
  };
  const engine = createRemovalEngine(config, log, () => sock, store, () => []);

  engine.kickall();
  await new Promise(r => setTimeout(r, 200));

  // Interrupted mid-removal → must stay ACTIVE (resume retries later), never flipped to REMOVED
  // while still physically in some groups.
  assert.equal(store.findByPhone('9000000001').status, 'ACTIVE');

  engine.stopKickall();
  fs.rmSync(botDir, { recursive: true, force: true });
});

// One buzz per person, and it says what happened. The "next removal in ~22 min" line that used
// to follow every one of them doubled the notification count to deliver a guess.
test('a removal is announced once, with no ETA for the next one', async () => {
  const botDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-'));
  const store = makeStore([makeMember('9000000001'), makeMember('9000000002')]);
  const sock = { user: { id: 'me' }, async groupParticipantsUpdate() {} };
  const notices = [];
  const engine = createRemovalEngine(makeConfig(botDir), log, () => sock, store, () => [],
    async (t) => { notices.push(t); });

  engine.kickall();
  await new Promise(r => setTimeout(r, 200));

  assert.equal(notices.filter(n => n.includes('removed from')).length, 1);
  assert.deepEqual(notices.filter(n => n.includes('Next removal')), [],
    'the ETA ping is still being sent');

  engine.stopKickall();
  fs.rmSync(botDir, { recursive: true, force: true });
});

test('resume() is safe to call repeatedly and processes at most one member per grace window', async () => {
  const botDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-'));
  const config = makeConfig(botDir);
  const members = [makeMember('9000000001'), makeMember('9000000002'), makeMember('9000000003')];
  const store = makeStore(members);

  const removed = [];
  const sock = {
    user: { id: 'me' },
    async groupParticipantsUpdate(_group, jids) { removed.push(jids[0]); },
  };
  const engine = createRemovalEngine(config, log, () => sock, store, () => []);

  engine.kickall();
  // Repeated reconnects: each resume() must cancel the pending chain rather than stack a new one.
  for (let i = 0; i < 5; i++) engine.resume();
  await new Promise(r => setTimeout(r, 200));

  // No member should be removed twice (no duplicate group ops for the same member from stacked
  // chains), and the run must not have stampeded through multiple members at once.
  const distinct = new Set(removed);
  assert.equal(removed.length, distinct.size, 'no member removed twice by stacked chains');
  assert.ok(distinct.size <= 1, `at most one member processed per window, got ${distinct.size}`);

  engine.stopKickall();
  fs.rmSync(botDir, { recursive: true, force: true });
});

// App flow: removed two days after the app plan ends; the 9 AM run touches nobody else.
test('kickall({ appOnly }) removes expired app plans only, and skips anyone who paid since', async () => {
  const botDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-'));
  const config = makeConfig(botDir);
  const ago = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()}`; };
  const members = [
    { name: 'App1', phone: '9000000001', status: 'ACTIVE', billingDate: ago(2), appPaidUntil: ago(2), delayUntil: '' },
    { name: 'Old8', phone: '9000000002', status: 'ACTIVE', billingDate: ago(8), appPaidUntil: '', delayUntil: '' },
    { name: 'AppToday', phone: '9000000003', status: 'ACTIVE', billingDate: ago(1), appPaidUntil: ago(1), delayUntil: '' },
  ];
  const store = makeStore(members);
  const removed = [];
  const sock = { user: { id: 'me' }, async groupParticipantsUpdate(_g, [jid]) { removed.push(jid); } };
  const engine = createRemovalEngine(config, log, () => sock, store, () => []);

  const reply = engine.kickall({ appOnly: true });
  assert.match(reply, /Kickall started — 1 members/);
  assert.match(reply, /App1/);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(store.findByPhone('9000000001').status, 'REMOVED');
  assert.equal(store.findByPhone('9000000002').status, 'ACTIVE', 'old flow is not auto-removed');
  assert.equal(store.findByPhone('9000000003').status, 'ACTIVE', 'not the day after expiry');
  assert.ok(removed.every(j => j.startsWith('919000000001')));

  assert.match(engine.kickall({ appOnly: true }), /No expired app plans/);
  engine.stopKickall();
  fs.rmSync(botDir, { recursive: true, force: true });
});

// kick-queue.json: a one-off list the operator approved, run with the next 9 AM removal.
test('kickall({ appOnly }) also runs the kick queue once, skipping anyone now paying', async () => {
  const botDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-'));
  const config = makeConfig(botDir);
  fs.writeFileSync(path.join(botDir, 'kick-queue.json'), JSON.stringify([
    { phone: '9000000002', name: 'PaidSince', groups: ['g1@g.us'] },
    { phone: '9000000004', name: 'Renewed', groups: ['g2@g.us'] },
    { phone: '9000000001', name: 'Pending', groups: ['g1@g.us'] },
    { phone: '9000000003', name: 'NoRow', groups: ['app@g.us'] },   // next, 15+ min later
  ]));
  const members = [
    { name: 'Pending', phone: '9000000001', status: 'PENDING_APP', billingDate: '01-01-2026', delayUntil: '' },
    { name: 'PaidSince', phone: '9000000002', status: 'ACTIVE', billingDate: '01-01-2099', delayUntil: '' },
  ];
  const app = new Map([['9000000004', { status: 'active', expiresAt: new Date(Date.now() + 864e6).toISOString() }]]);
  const store = makeStore(members);
  const removed = [];
  const sock = { user: { id: 'me' }, async groupParticipantsUpdate(g, [jid]) { removed.push(`${g} ${jid}`); } };
  const engine = createRemovalEngine(config, log, () => sock, store, () => [], null,
    { appRowOf: (p) => app.get(p), groupsOf: () => [] });

  assert.match(engine.kickall({ appOnly: true }), /Kickall started — 4 members/);
  assert.ok(!fs.existsSync(path.join(botDir, 'kick-queue.json')), 'queue is used once');
  await new Promise(r => setTimeout(r, 150));
  assert.deepStrictEqual(removed, ['g1@g.us 919000000001@s.whatsapp.net'], 'only the listed group; payers skipped');
  assert.equal(store.findByPhone('9000000001').status, 'REMOVED');
  assert.equal(store.findByPhone('9000000002').status, 'ACTIVE');
  engine.stopKickall();
  fs.rmSync(botDir, { recursive: true, force: true });
});

// Strays: a lapsed app plan (2+ days) with no ACTIVE row here — MOVED, REMOVED, no row, a
// SKIPPED row whose skip ended before the plan — leaves the paid and free groups it is in.
// Rows stay as they are. Live (also via a linked app number), recent, skipped-ahead, app-group
// members (appGate's) and admins stay.
test('kickall({ appOnly }) removes lapsed app plans with no ACTIVE row from paid and free groups', async () => {
  const botDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-'));
  const config = { ...makeConfig(botDir), appGroupId: 'app@g.us', trial: { groupId: 'free@g.us' } };
  const iso = (n) => new Date(Date.now() - n * 864e5).toISOString();
  const row = (phone, status, billingDate = '01-01-2026') => ({ name: `N${phone.slice(-2)}`, phone, status, billingDate, delayUntil: '' });
  const members = [
    row('9000000001', 'MOVED'), row('9000000002', 'MOVED'), row('9000000003', 'MOVED'), row('9000000005', 'MOVED'),
    row('9000000006', 'SKIPPED', '01-01-2026'),   // skip ended long before the plan → stray
    row('9000000007', 'SKIPPED', '01-01-2099'),   // skipped past the plan → kept
    row('9000000008', 'REMOVED'),
    row('9000000011', 'PENDING_APP'),
  ];
  const app = new Map([
    ['9000000001', { status: 'expired', expiresAt: iso(3) }],
    ['9000000002', { status: 'active', expiresAt: iso(-10) }],
    ['9000000003', { status: 'expired', expiresAt: iso(0.5) }],
    ['9000000006', { status: 'expired', expiresAt: iso(4) }],
    ['9000000007', { status: 'expired', expiresAt: iso(4) }],
    ['9000000008', { status: 'expired', expiresAt: iso(4) }],
    ['9000000009', { status: 'expired', expiresAt: iso(4) }],   // no row, free group only
    ['9000000010', { status: 'expired', expiresAt: iso(4) }],   // in the app group → appGate's
    ['9000000011', { status: 'expired', expiresAt: iso(4) }],   // linked to a live app number
    ['8000000011', { status: 'active', expiresAt: iso(-20) }],
    ['9000000012', { status: 'expired', expiresAt: iso(4) }],   // admin
  ]);
  const paid = { '9000000001': ['g2@g.us'], '9000000002': ['g1@g.us'], '9000000003': ['g1@g.us'], '9000000005': ['g1@g.us'],
    '9000000006': ['g1@g.us'], '9000000007': ['g1@g.us'], '9000000010': ['g1@g.us'], '9000000011': ['g1@g.us'], '9000000012': ['g1@g.us'] };
  const scan = {
    phones: () => new Map(Object.keys(paid).map(p => [p, 1])), groupsOf: (p) => paid[p] || [],
    free: () => new Set(['9000000001', '9000000009']), admins: () => new Set(['9000000012']), appGroup: () => new Set(['9000000010']),
  };
  const store = makeStore(members);
  const removed = [];
  const sock = { user: { id: 'me' }, async groupParticipantsUpdate(g, [jid]) { removed.push(`${g} ${jid}`); } };
  const engine = createRemovalEngine(config, log, () => sock, store, () => [], null,
    { appRowOf: (p) => app.get(p), getScan: () => scan, appPhoneOf: (p) => (p === '9000000011' ? '8000000011' : p) });

  const reply = engine.kickall({ appOnly: true });
  assert.match(reply, /Kickall started — 3 members/);
  for (const p of ['9000000001', '9000000006', '9000000009']) assert.match(reply, new RegExp(p));
  assert.match(reply, /9000000009\) — 4d overdue \(no row, app lapsed\)/);
  await new Promise(r => setTimeout(r, 100));
  const first = removed[0].split(' ')[1];
  const want = { '919000000001@s.whatsapp.net': ['g2@g.us', 'free@g.us'], '919000000006@s.whatsapp.net': ['g1@g.us'], '919000000009@s.whatsapp.net': ['free@g.us'] }[first];
  assert.deepEqual(removed.map(r => r.split(' ')[0]), want, 'only the groups they are in, free group included');
  assert.equal(store.findByPhone('9000000001').status, 'MOVED', 'row stays as it is');
  assert.equal(store.findByPhone('9000000006').status, 'SKIPPED');
  engine.stopKickall();
  // Without the app/scan hooks (app sync off) no stray is touched.
  const bare = createRemovalEngine(makeConfig(botDir), log, () => sock, store, () => []);
  assert.match(bare.kickall({ appOnly: true }), /No expired app plans/);
  fs.rmSync(botDir, { recursive: true, force: true });
});

test('removal list leaves out members a fresh scan finds in no group, and names them apart', () => {
  const botDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-'));
  const store = makeStore([makeMember('9000000001'), makeMember('9000000002')]);
  const scan = { atMs: () => Date.now(), hidden: () => 0, phones: () => new Map([['9000000001', 1]]), free: () => new Set() };
  const engine = createRemovalEngine(makeConfig(botDir), log, () => null, store, () => [], null, { getScan: () => scan });
  const reply = engine.handleRemoval();
  assert.match(reply, /\(1 members\)/);
  assert.match(reply, /Already out of the groups[^]*9000000002/);
  // A scan with hidden numbers can't prove anyone left: both stay listed.
  const partial = createRemovalEngine(makeConfig(botDir), log, () => null, store, () => [], null, { getScan: () => ({ ...scan, hidden: () => 3 }) });
  assert.match(partial.handleRemoval(), /\(2 members\)/);
  fs.rmSync(botDir, { recursive: true, force: true });
});

test('a lapsed app member still in the app group is on the list and leaves that group too', async (t) => {
  const botDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-'));
  const app = (phone) => { const m = makeMember(phone); return { ...m, appPaidUntil: m.billingDate }; };
  const store = makeStore([app('9000000001'), app('9000000002')]);
  const scan = { atMs: () => Date.now(), hidden: () => 0, phones: () => new Map(), free: () => new Set(),
    appGroup: () => new Set(['9000000001']), admins: () => new Set(), groupsOf: () => [] };
  const left = [];
  const sock = { user: { id: 'me' }, async groupParticipantsUpdate(g, [j]) { left.push([g, j.slice(2, 12)]); } };
  const engine = createRemovalEngine({ ...makeConfig(botDir), appGroupId: 'app@g.us' }, log, () => sock, store, () => [], null, { getScan: () => scan });
  t.after(() => engine.stopKickall());
  assert.match(engine.handleRemoval(), /\(1 members\)[^]*9000000001[^]*Already out of the groups[^]*9000000002/);
  engine.kickall({ appOnly: true });
  await until(() => store.findByPhone('9000000001').status === 'REMOVED');
  assert.ok(left.some(([g, p]) => g === 'app@g.us' && p === '9000000001'));
  assert.equal(store.findByPhone('9000000002').status, 'ACTIVE');
});

// Wait for a condition, not a fixed time: a busy machine is slower than any guess.
async function until(ok) {
  for (let i = 0; i < 500 && !ok(); i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(ok(), 'timed out');
}
const stateOf = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'removal-state.json'), 'utf8')); } catch { return null; } };

test('removalWaitMs: daytime only, stops at the daily cap, next start is the morning', () => {
  const lim = { dailyCap: 30, startHour: 9, endHour: 21 };
  const at = (h, m = 0) => new Date(2026, 11, 25, h, m);
  const H = 3600e3;
  assert.equal(removalWaitMs(undefined, 99, at(3)), 0, 'no config → no limit');
  assert.equal(removalWaitMs(lim, 29, at(9)), 0);
  assert.equal(removalWaitMs(lim, 29, at(20, 59)), 0);
  assert.equal(removalWaitMs(lim, 0, at(21)), 12 * H);
  assert.equal(removalWaitMs(lim, 30, at(15)), 18 * H, 'cap reached → tomorrow 9:00');
  assert.equal(removalWaitMs(lim, 0, at(3)), 6 * H, 'before dawn → today 9:00');
});

test('kickall stops at the daily cap, says so once, and keeps the rest for the next day', async (t) => {
  const botDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-'));
  const store = makeStore([makeMember('9000000001'), makeMember('9000000002')]);
  const removed = new Set(), notices = [];
  const sock = { user: { id: 'me' }, async groupParticipantsUpdate(_g, [j]) { removed.add(j); } };
  // One already removed today by an earlier run (kicked.json) → cap 1 is used up.
  fs.writeFileSync(path.join(botDir, 'kicked.json'), JSON.stringify({ 9000000009: new Date().toISOString() }));
  const config = { ...makeConfig(botDir), removal: { dailyCap: 1 } };
  const engine = createRemovalEngine(config, log, () => sock, store, () => [], async m => { notices.push(m); });
  t.after(() => engine.stopKickall());   // a failed assert must not leave a timer running
  engine.kickall();
  await until(() => notices.length);
  assert.equal(removed.size, 0);
  assert.equal(engine.kickallActive(), true, 'still running, waiting for the morning');
  assert.equal(notices.filter(n => n.includes('paused')).length, 1);
  engine.stopKickall();

  // Yesterday's removals do not count: the next one goes ahead.
  fs.writeFileSync(path.join(botDir, 'kicked.json'), JSON.stringify({ 9000000009: new Date(Date.now() - 864e5).toISOString() }));
  engine.kickall();
  await until(() => stateOf(botDir)?.currentIndex === 1);
  assert.equal(removed.size, 1);
  engine.stopKickall();
  fs.rmSync(botDir, { recursive: true, force: true });
});

test('the 9 AM app run joins a kickall already going, next in line, even mid-removal', async (t) => {
  const botDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-'));
  const app = { ...makeMember('9000000003') };
  app.appPaidUntil = app.billingDate;
  const members = [makeMember('9000000001'), makeMember('9000000002')];
  const store = makeStore(members);
  let release, started = false;
  const gate = new Promise(r => { release = r; });
  const sock = { user: { id: 'me' }, async groupParticipantsUpdate() { started = true; await gate; } };
  const engine = createRemovalEngine(makeConfig(botDir), log, () => sock, store, () => []);
  t.after(() => engine.stopKickall());   // a failed assert must not leave a timer running
  engine.kickall();
  await until(() => started);   // 1st person is being removed right now
  members.push(app);
  assert.match(engine.kickall({ appOnly: true }), /Added to the running kickall/);
  assert.match(engine.kickall({ appOnly: true }), /^✅/, 'not added twice');
  release();
  await until(() => stateOf(botDir)?.currentIndex === 1);
  const st = stateOf(botDir);
  assert.deepEqual(st.members.map(m => [m.phone, m.done]), [['9000000001', true], ['9000000003', false], ['9000000002', false]]);
  assert.equal(st.currentIndex, 1);
  engine.stopKickall();
  fs.rmSync(botDir, { recursive: true, force: true });
});

test('stop kickall during a removal really stops it', async (t) => {
  const botDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-'));
  const store = makeStore([makeMember('9000000001'), makeMember('9000000002')]);
  const notices = [];
  let release, started = false;
  const gate = new Promise(r => { release = r; });
  const sock = { user: { id: 'me' }, async groupParticipantsUpdate() { started = true; await gate; } };
  const engine = createRemovalEngine(makeConfig(botDir), log, () => sock, store, () => [], async m => { notices.push(m); });
  t.after(() => engine.stopKickall());   // a failed assert must not leave a timer running
  engine.kickall();
  await until(() => started);
  engine.stopKickall();
  assert.match(engine.kickall(), /still finishing/);
  release();
  await until(() => notices.some(n => n.includes('kickall stopped')));
  assert.equal(engine.kickallActive(), false);
  fs.rmSync(botDir, { recursive: true, force: true });
});

test('every bot gets the removal limits, and config.json can override one of them', () => {
  const botDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-'));
  fs.writeFileSync(path.join(botDir, '.env'), 'OWNER_NUMBER=919000000000\nSHEET_ID=x\n');
  fs.writeFileSync(path.join(botDir, 'service-account.json'), '{}');
  const load = (c) => { fs.writeFileSync(path.join(botDir, 'config.json'), JSON.stringify(c)); return loadConfig(botDir).removal; };
  const base = JSON.parse(fs.readFileSync(new URL('../bots/bot-abhi/config.json', import.meta.url), 'utf8'));
  assert.deepEqual(load(base), { dailyCap: 30, startHour: 9, endHour: 21 });
  assert.deepEqual(load({ ...base, removal: { dailyCap: 10 } }), { dailyCap: 10, startHour: 9, endHour: 21 });
  fs.rmSync(botDir, { recursive: true, force: true });
});

test('a refused removal is retried once for just those groups, and never marked REMOVED while still in one', async (t) => {
  for (const [name, refuse, want] of [['clears on retry', 1, 'REMOVED'], ['keeps refusing', 9, 'ACTIVE']]) {
    const botDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-refused-'));
    const store = makeStore([makeMember('9000000001')]);
    const calls = []; const notes = [];
    const sock = { user: { id: 'me' }, async groupParticipantsUpdate(g) {
      calls.push(g);
      const n = calls.filter(x => x === g).length;
      return [{ status: g === 'g2@g.us' && n <= refuse ? '403' : g === 'g1@g.us' ? '404' : '200' }];
    } };
    const real = globalThis.setTimeout;   // the 15–30 min gap before the retry, skipped
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...a) => real(fn, ms > 60000 ? 0 : ms, ...a));
    const engine = createRemovalEngine(makeConfig(botDir), log, () => sock, store, () => [], async (x) => { notes.push(x); });
    engine.kickall();
    for (let i = 0; i < 200 && !notes.some(n => /complete/.test(n)); i++) await new Promise(r => real(r, 25));
    t.mock.restoreAll();
    fs.rmSync(botDir, { recursive: true, force: true });
    assert.deepEqual(calls, ['g1@g.us', 'g2@g.us', 'g2@g.us'], name);
    assert.equal(store.findByPhone('9000000001').status, want, name);
    assert.match(notes[0], /Will try again/);
    assert.equal(notes.some(n => /Not marked REMOVED/.test(n)), want === 'ACTIVE', name);
  }
});

test('kickall takes an overdue group member out of the free group too, only if they are in it', async (t) => {
  for (const [phone, want] of [['9000000001', ['g1@g.us', 'g2@g.us', 'free@g.us']], ['9000000002', ['g1@g.us', 'g2@g.us']]]) {
    const botDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-free-'));
    const config = { ...makeConfig(botDir), trial: { groupId: 'free@g.us' } };
    const store = makeStore([makeMember(phone)]);
    const removed = [];
    const sock = { user: { id: 'me' }, async groupParticipantsUpdate(g) { removed.push(g); } };
    const scan = { atMs: () => Date.now(), hidden: () => 0, phones: () => new Map([[phone, 2]]), groupsOf: () => [],
      free: () => new Set(['9000000001']), admins: () => new Set(), appGroup: () => new Set() };
    const engine = createRemovalEngine(config, log, () => sock, store, () => [], async () => {}, { getScan: () => scan });
    t.after(() => { engine.stopKickall(); fs.rmSync(botDir, { recursive: true, force: true }); });
    engine.kickall();
    for (let i = 0; i < 200 && store.findByPhone(phone).status !== 'REMOVED'; i++) await new Promise(r => setTimeout(r, 25));
    assert.deepEqual(removed, want);
    assert.equal(store.findByPhone(phone).status, 'REMOVED');
  }
});
