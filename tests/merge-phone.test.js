import test from 'node:test';
import assert from 'node:assert/strict';
import { mergePhoneFromStart } from '../core/commandParser.js';

test('split phone: stops at a whole number, keeps the amount/day after it', () => {
  assert.deepEqual(mergePhoneFromStart(['+91', '79869', '19009', '149', 'app']), ['917986919009', '149', 'app']);
  assert.deepEqual(mergePhoneFromStart(['98765', '43210', '149', 'app']), ['9876543210', '149', 'app']);
  assert.deepEqual(mergePhoneFromStart(['+91', '88470', '99374']), ['918847099374']);
  assert.deepEqual(mergePhoneFromStart(['9876543210', '15']), ['9876543210', '15']);
});

test('91 without a +: part of the number, for every command that starts with one', () => {
  assert.deepEqual(mergePhoneFromStart(['91', '99880', '09403']), ['919988009403']);
  assert.deepEqual(mergePhoneFromStart(['91', '9988009403', '29']), ['919988009403', '29']);
});
