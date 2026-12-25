import fs from 'node:fs';
import path from 'node:path';

// Links handed to someone → their join requests are approved as they come in, for WATCH_MS.
// Only the numbers being watched: every other request stays for the operator.
// Kept in join-watch.json so a restart or reconnect does not forget anyone.
//
// Polled: the 'group.join-request' event never fires in practice (see appGate). One scan reads
// every paid group, so: 2 min after the links, every 5 min for the first hour, then every 15.
const MIN = 60e3;
export const WATCH_MS = 3 * 864e5;

export function createJoinWatch({ config, log, store, getGroups }) {
  const file = path.join(config.botDir, 'join-watch.json');
  // phone → { at, removed: was REMOVED when the links went out, groups: [approved so far] }
  let watching = {};
  try { watching = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* none yet */ }
  const save = () => {
    try { fs.writeFileSync(file, JSON.stringify(watching)); }
    catch (err) { log.warn(`⚠️  join-watch.json not saved: ${err.message}`); }
  };
  const isRemoved = (phone) => store.findByPhone(phone)?.status === 'REMOVED';
  let busy = false, lastScan = 0;

  // Drop the finished ones: 3 days over, or removed since the links went out.
  function prune(now) {
    let changed = false;
    for (const [phone, w] of Object.entries(watching)) {
      if (now - w.at < WATCH_MS && (w.removed || !isRemoved(phone))) continue;
      delete watching[phone]; changed = true;
    }
    if (changed) save();
  }

  async function check(now = Date.now()) {
    const groups = getGroups();
    if (busy || !groups) return;
    prune(now);
    if (!Object.keys(watching).length) return;
    busy = true; lastScan = now;
    try {
      // Asked again per request: a scan takes a while, and a kick or reject can land meanwhile.
      const wanted = (phone) => !!watching[phone] && (watching[phone].removed || !isRemoved(phone));
      const approved = await groups.approveWanted(wanted);
      for (const [phone, ids] of approved) {
        log.info(`🤖 Auto-approved ${phone} (${ids.length} group(s))`);
        const w = watching[phone];
        if (!w) continue;
        w.groups = [...new Set([...w.groups, ...ids])];
        if (w.groups.length >= config.paidGroups.length) delete watching[phone];
      }
      if (approved.size) save();
    } catch (err) { log.warn(`⚠️  Auto-approve check failed: ${err.message}`); }
    finally { busy = false; }
  }

  function tick(now = Date.now()) {
    const fresh = Object.values(watching).some(w => now - w.at < 60 * MIN);
    return fresh || now - lastScan >= 14 * MIN ? check(now) : undefined;
  }

  function watch(phone) {
    if (phone?.length !== 10) return;
    watching[phone] = { at: Date.now(), removed: isRemoved(phone), groups: [] };
    save();
    setTimeout(() => check(), 2 * MIN).unref?.();
  }
  function unwatch(phone) { if (watching[phone]) { delete watching[phone]; save(); } }
  function start() { setInterval(() => tick(), 5 * MIN).unref?.(); }

  return { watch, unwatch, check, tick, start, list: () => Object.keys(watching) };
}
