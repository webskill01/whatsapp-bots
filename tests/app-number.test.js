import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildDmList } from '../core/dmList.js';
import { noChatRows } from '../core/dripEngine.js';
import { createAppIntake } from '../core/appIntake.js';
import { todayStr } from '../core/globalConfig.js';

const config = {
  renewal: { fullAmount: 90 }, app: { price: 149 },
  messages: { reminder: ['QR {name}'], appReminder: { due: ['APP {name}'], after: ['AF {name}'] } },
};
const row = (phone, app) => ({ name: 'N', phone, status: 'ACTIVE', billingDate: todayStr(), appPaidUntil: app ? todayStr() : '' });
const members = [row('9000000001', true), row('9000000002', true), row('9000000003', false)];
const due = (c) => buildDmList({ members, config: c, cohort: 'due' }).rows.map(r => r.phone).sort();

test('app reminders: only people we have a chat with; group members unchanged', () => {
  assert.deepEqual(due({ ...config, appRemindOk: (p) => p === '9000000001' }), ['9000000001', '9000000003']);
  assert.deepEqual(due(config), ['9000000003']);   // rule not wired → no app reminders
});

test('a template counts as a chat, for the sender and the number in it', async () => {
  const botDir = fs.mkdtempSync(path.join(os.tmpdir(), 'appnum-'));
  const intake = createAppIntake({
    config: { botDir, botName: 'bot-nitin' }, log: { warn() {}, info() {} }, getSock: () => null,
    appSync: { lookup: async () => null }, fleet: null, store: null, notify: async () => {},
  });
  await intake.handle({ key: { remoteJid: '919000000009@s.whatsapp.net' }, message: { conversation: 'Kindly approve.\nName: A\nNumber: 9000000008' } });
  assert.deepEqual(['9000000008', '9000000009', '9000000007'].map(intake.wroteApp), [true, true, false]);
  fs.rmSync(botDir, { recursive: true });
});

test('index.js: template or earlier reminder counts; NO_APP_REMINDER wins and is not reported', () => {
  const src = fs.readFileSync(new URL('../core/index.js', import.meta.url), 'utf8');
  const body = src.match(/const hasChat = [\s\S]*?config\.appNoChat = .*/)?.[0];
  const run = (env = {}) => {
    const c = { botDir: '' };
    new Function('appIntake', 'loadContactLog', 'config', 'process', body)(
      { wroteApp: (p) => p === 'T' }, () => ({ C: { cycle: '01-11-2026' } }), c, { env });
    return ['T', 'C', 'X'].map(p => [c.appRemindOk(p), c.appNoChat(p)]);
  };
  assert.deepEqual(run(), [[true, false], [true, false], [false, true]]);
  assert.deepEqual(run({ NO_APP_REMINDER: 'C, X' }), [[true, false], [false, false], [false, false]]);
});

test('day-end list: the app members held back for having no chat, never group members', () => {
  const cfg = { ...config, appNoChat: (p) => p !== '9000000001' };
  assert.deepEqual(noChatRows({ members, config: cfg }).map(r => r.phone), ['9000000002']);
  assert.deepEqual(noChatRows({ members, config }), []);
});
