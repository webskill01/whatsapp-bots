import fs from 'fs';
import path from 'path';
import { daysFromToday, sleep, randomBetween, normalizePhone, resolveWhatsAppJid, isDelayActive, formatDate, removeParticipant } from './globalConfig.js';
import { removalDue, isAppFlow, loadContactLog, strayRemovalDue, liveOnApp } from './appFlow.js';

// kicked.json { phone: iso } — who kickall removed, so a payment right after can send the link
// back (appIntake.onPaid). Entries older than 2 days are dropped on each write.
const kickedFile = (dir) => path.join(dir, 'kicked.json');
export function loadKicked(dir) {
  try { return JSON.parse(fs.readFileSync(kickedFile(dir), 'utf8')); } catch { return {}; }
}
export function saveKicked(dir, k) {
  const cutoff = Date.now() - 2 * 864e5;
  for (const [p, at] of Object.entries(k)) if (Date.parse(at) < cutoff) delete k[p];
  try { fs.writeFileSync(kickedFile(dir), JSON.stringify(k, null, 2)); } catch { /* best effort */ }
}
function noteKicked(dir, phone) { const k = loadKicked(dir); k[String(phone)] = new Date().toISOString(); saveKicked(dir, k); }

const MIN_GAP_MS = 15 * 60 * 1000;
const MAX_GAP_MS = 30 * 60 * 1000;

// config.removal { dailyCap, startHour, endHour }: how long until the next removal may start,
// 0 = now. Outside the hours, or at the cap, that is the next startHour. No config → no limit.
export function removalWaitMs(limits, removedToday, now = new Date()) {
  if (!limits) return 0;
  const { dailyCap = Infinity, startHour = 0, endHour = 24 } = limits;
  const h = now.getHours();
  if (h >= startHour && h < endHour && removedToday < dailyCap) return 0;
  const next = new Date(now);
  next.setHours(startHour, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next - now;
}

// appRowOf(phone) -> the app membership row; getScan() -> the group scan (phones, groupsOf, free,
// admins, appGroup); appPhoneOf(phone) -> the app number a WhatsApp number signed up with.
// Both set (app sync on) -> the 9 AM run also clears lapsed strays (strayRemovalDue).
export function createRemovalEngine(config, log, getSock, store, getBroadcastJids, notifyTelegram = null, { appRowOf = null, getScan = () => null, appPhoneOf = (p) => p } = {}) {
  const stateFile = path.join(config.botDir, 'removal-state.json');

  let _timeouts = [];
  let _running = false;

  function loadState() {
    try {
      if (fs.existsSync(stateFile)) return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch (err) { log.warn(`⚠️  Removal state read failed: ${err.message}`); }
    return null;
  }

  function saveState(state) {
    try { fs.writeFileSync(stateFile, JSON.stringify(state, null, 2)); }
    catch (err) { log.error(`❌ Removal state save failed: ${err.message}`); }
  }

  function deleteState() {
    try { if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile); }
    catch (err) { log.warn(`⚠️  Removal state delete failed: ${err.message}`); }
  }

  function clearTimeouts() {
    for (const t of _timeouts) clearTimeout(t);
    _timeouts = [];
  }

  // Who is due for removal: app-flow members the day after their app plan ended, old-flow
  // members at consolidatedListDays overdue (see appFlow.removalDue). `appOnly` is the 9 AM
  // automatic run — it removes app-flow members only, because the app already cut them off;
  // the old flow stays the operator's call through `overdue` / `kickall`.
  // Not in any group by a fresh, complete scan (no hidden numbers): they already left, so
  // nothing to remove. Was: ACTIVE rows of people long gone sat on the list with no DM ever
  // sent (sachin2 1, abhi 2 on 09-12-2026). No scan, or a stale/partial one → listed as before.
  // The app group counts for app members: appGate leaves this bot's ACTIVE rows to us, so missing
  // it here kept lapsed members in that group for good (14 of them on 25-12-2026).
  const outOfGroups = (m) => {
    const sc = getScan();
    if (!sc?.atMs?.() || sc.hidden() || Date.now() - sc.atMs() > 864e5) return false;
    const inApp = config.appGroupId && isAppFlow(m, config) && sc.appGroup().has(m.phone);
    return !sc.phones().has(m.phone) && !inFree(m.phone) && !inApp;
  };

  function getRemovalList({ appOnly = false, left = null } = {}) {
    const all = store.getAll();
    const log_ = loadContactLog(config.botDir);   // fresh-start restart days
    return all
      .filter(m => {
        // Delayed members (paid-promise snooze) stay overdue but are hidden from the removal list.
        if (!removalDue(m, config, undefined, log_) || isDelayActive(m)) return false;
        if (outOfGroups(m)) { left?.push(m); return false; }
        return !appOnly || isAppFlow(m, config);
      })
      .map(m => ({ ...m, daysOverdue: Math.abs(daysFromToday(m.billingDate)) }))
      .concat(appOnly ? strayList(all) : [], appOnly ? queuedList() : [])
      .filter((m, i, list) => list.findIndex(x => x.phone === m.phone) === i)
      .sort((a, b) => b.daysOverdue - a.daysOverdue);
  }

  // kick-queue.json [{ phone, name, groups }]: a one-off list the operator approved, run once
  // with the next 9 AM removal (the file is consumed when that run starts). Each person leaves
  // only the groups listed. Skipped at their turn if they are ACTIVE here or live on the app.
  const queueFile = path.join(config.botDir, 'kick-queue.json');
  const keep = () => new Set([...(config.allowedNumbers || []), ...(config.auditExclude || []), ...(config.trial?.whitelist || [])].map(normalizePhone));
  const queuedList = () => {
    let q = []; try { q = JSON.parse(fs.readFileSync(queueFile, 'utf8')); } catch { return []; }
    const k = keep();
    return q.filter(e => e?.phone && e.groups?.length && !k.has(normalizePhone(e.phone)))
      .map(e => ({ name: e.name || e.phone, phone: String(e.phone), groups: e.groups, queued: true, daysOverdue: 0 }));
  };
  const queuedDue = (phone, fresh) => fresh?.status !== 'ACTIVE' && !liveOnApp(appRowOf?.(phone)) && !liveOnApp(appRowOf?.(appPhoneOf(phone)));

  // Lapsed app plans still sitting in this bot's paid or free groups with no ACTIVE row here.
  // Sheet rows are left as they are. People in the app group belong to appGate's day-3 sweep.
  const freeGroup = config.trial?.groupId;
  const inFree = (phone) => !!(freeGroup && getScan()?.free?.().has(phone));
  const strayGroups = (phone) => [...(getScan()?.groupsOf(phone) || []), ...(inFree(phone) ? [freeGroup] : [])];
  const strayDue = (phone, row) => !!(appRowOf && getScan())
    && !keep().has(phone) && !getScan().admins().has(phone)
    && !(config.appGroupId && getScan().appGroup().has(phone))
    && strayGroups(phone).length > 0
    && strayRemovalDue(row, appRowOf(phone))
    && !liveOnApp(appRowOf(appPhoneOf(phone)));
  const strayList = (all) => {
    const scan = getScan();
    if (!appRowOf || !scan) return [];
    const byPhone = new Map(all.map(m => [m.phone, m]));
    const phones = new Set([...scan.phones().keys(), ...(scan.free?.() || [])]);
    return [...phones].filter(p => strayDue(p, byPhone.get(p) || null)).map(p => ({
      ...(byPhone.get(p) || { name: p, phone: p }), stray: true,
      daysOverdue: Math.abs(daysFromToday(formatDate(appRowOf(p).expiresAt))),
    }));
  };

  // People removed today, across runs: kicked.json outlives a finished or stopped kickall.
  // Strays and queued people are not in it, so those come from the run itself.
  const removedToday = (state) => {
    const today = formatDate(new Date());
    const isToday = (iso) => formatDate(new Date(iso)) === today;
    return Object.values(loadKicked(config.botDir)).filter(isToday).length
      + state.members.filter(m => (m.stray || m.queued) && m.removedGroups > 0 && isToday(m.doneAt)).length;
  };

  // Telegram first, WhatsApp only as the fallback.
  //
  // These progress notices used to go out as WhatsApp DMs to every admin JID — the exact
  // traffic pattern this project blames for the July ban, and on a bot the operator drives
  // from Telegram it is a WhatsApp send that buys nothing. A bot with no token keeps the old
  // broadcast, so nothing goes quiet on the WhatsApp-only bots.
  async function notify(text) {
    if (notifyTelegram) {
      try { await notifyTelegram(text); return; }
      catch (err) { log.warn(`⚠️  Telegram notify failed, falling back: ${err.message}`); }
    }
    const sock = getSock();
    if (!sock?.user) return;
    for (const jid of getBroadcastJids()) {
      try { await sock.sendMessage(jid, { text }); }
      catch (err) { log.warn(`⚠️  Kickall notify failed ${jid}: ${err.message}`); }
    }
  }

  // Everyone also leaves the free group (paying is what kept them in it), app-track members
  // config.appGroupId too. appMoveEngine reuses this with just the
  // groups the scan saw someone in.
  const groupsFor = (member) => [
    ...(config.appGroupId && member && isAppFlow(member, config)
      ? [...config.paidGroups, config.appGroupId] : config.paidGroups),
    ...(member && inFree(member.phone) ? [freeGroup] : []),
  ];

  async function removeMemberFromAllGroups(phone, groups = config.paidGroups) {
    const jid = `91${normalizePhone(phone)}@s.whatsapp.net`;
    let removedCount = 0;
    let interrupted = false;
    const failed = [];
    for (let i = 0; i < groups.length; i++) {
      const currentSock = getSock();
      if (!currentSock?.user) { log.warn('⚠️  Kickall: socket lost mid-removal'); interrupted = true; break; }
      try {
        await removeParticipant(currentSock, groups[i], jid);
        removedCount++;
        log.info(`🚫 Removed ${phone} from group ${i + 1}/${groups.length}`);
      } catch (err) {
        failed.push(groups[i]);
        log.warn(`⚠️  Kickall remove failed ${phone} group ${i + 1}: ${err.message}`);
      }
      if (i < groups.length - 1) {
        await sleep(randomBetween(config.rateLimits.groupOpGapMinMs, config.rateLimits.groupOpGapMaxMs));
      }
    }
    return { removedCount, interrupted, failed };
  }

  async function processOneMember(index) {
    if (_running) {
      log.warn(`⚠️  Kickall: overlapping run at index ${index} — skipping`);
      return;
    }
    _running = true;

    try {
      let state = loadState();
      if (!state?.active) return;

      if (index >= state.members.length) {
        await finishKickall(state);
        return;
      }

      if (state.members[index]?.done) {
        state.currentIndex = index + 1;
        saveState(state);
        scheduleNext(index + 1, 0);
        return;
      }

      const wait = removalWaitMs(config.removal, removedToday(state));
      if (wait > 0) {
        const at = new Date(Date.now() + wait);
        const left = state.members.filter(m => !m.done).length;
        log.info(`🌙 Kickall paused — ${removedToday(state)} removed today, ${left} left, continues ${formatDate(at)} ${at.getHours()}:00`);
        // Once per pause: every reconnect in the night comes through here again.
        if (state.pausedUntil !== formatDate(at)) {
          state.pausedUntil = formatDate(at);
          saveState(state);
          await notify(`🌙 Kickall paused for today — ${removedToday(state)} removed today, ${left} left.\nContinues by itself ${formatDate(at)} from ${at.getHours()}:00. "stop kickall" cancels.`);
        }
        scheduleNext(index, wait + randomBetween(0, 10 * 60 * 1000));
        return;
      }

      const sock = getSock();
      if (!sock?.user) {
        log.warn('⚠️  Kickall: socket not ready — will resume on reconnect');
        return;
      }

      const member = state.members[index];

      // Re-validate against the LIVE sheet before removing — between locking the list
      // and reaching this person they may have renewed (billing pushed to future) or had
      // their status changed. Refresh the cache and skip anyone no longer overdue.
      await store.refresh();
      state = loadState();   // the 9 AM run may have added people, or it was stopped
      if (!state?.active) return;
      const fresh = store.findByPhone(member.phone);
      const isStillOverdue = (() => {
        if (member.queued) return queuedDue(member.phone, fresh);
        if (member.stray) return strayDue(member.phone, fresh);
        if (!fresh || fresh.status !== 'ACTIVE') return false;
        if (isDelayActive(fresh)) return false; // delayed mid-run — skip until the delay expires
        // Same rule that put them on the list: an app payment since then moved their billing
        // date forward, so they drop out here without anything else to check.
        return removalDue(fresh, config, undefined, loadContactLog(config.botDir));
      })();

      if (!isStillOverdue) {
        const reason = member.queued ? (fresh?.status === 'ACTIVE' ? 'ACTIVE on the sheet now' : 'paying on the app now')
          : member.stray ? (fresh?.status === 'ACTIVE' ? 'ACTIVE on the sheet now' : 'app renewed / left the groups')
          : !fresh ? 'no longer in sheet'
          : fresh.status !== 'ACTIVE' ? `now ${fresh.status}`
          : isDelayActive(fresh) ? `delayed until ${fresh.delayUntil}`
          : 'renewed / no longer overdue';
        log.info(`⏭️  Kickall [${index + 1}/${state.members.length}]: ${member.name} skipped — ${reason}`);
        state.members[index].done = true;
        state.members[index].skipped = true;
        state.currentIndex = index + 1;
        saveState(state);
        await notify(`⏭️ Kickall [${index + 1}/${state.members.length}]: ${member.name} (${member.phone}) skipped — ${reason}`);
        // No WhatsApp op was performed, so proceed to the next person immediately.
        if (index + 1 < state.members.length) scheduleNext(index + 1, 0);
        else await finishKickall(state);
        return;
      }

      log.info(`🚫 Kickall [${index + 1}/${state.members.length}]: ${member.name} (${member.phone})`);

      const groups = member.retry || member.queued ? member.groups : member.stray ? strayGroups(member.phone) : groupsFor(fresh);
      const { removedCount, interrupted, failed } = await removeMemberFromAllGroups(member.phone, groups);

      // Socket dropped partway through this member's group loop — they were only partially
      // processed. Do NOT mark them done/REMOVED: leave index where it is so resume() retries the
      // full removal on reconnect (re-removing an already-removed group just no-ops). Marking
      // REMOVED here would flag someone still physically in the groups as gone from billing.
      if (interrupted) {
        log.warn(`⚠️  Kickall [${index + 1}/${state.members.length}]: ${member.name} interrupted by socket loss — will retry on reconnect`);
        return;
      }

      // A stray's row stays as it is (a MOVED row turned REMOVED would make app sync re-activate
      // it here on renewal). A queued person with no row, or already REMOVED, has nothing to write.
      // Still in a group → the row stays as it is, so the next kickall lists them again.
      if (failed.length) {
        if (removedCount > 0) noteKicked(config.botDir, member.phone);
      } else if (member.queued) {
        if (fresh && fresh.status !== 'REMOVED' && fresh.status !== 'MOVED') {
          try { await store.update(member.phone, { status: 'REMOVED' }); }
          catch (err) { log.warn(`⚠️  Kickall store update failed [${member.name}]: ${err.message}`); }
        }
      } else if (!member.stray) {
        try {
          await store.update(member.phone, { status: 'REMOVED' });
        } catch (err) {
          log.warn(`⚠️  Kickall store update failed [${member.name}]: ${err.message}`);
        }
        if (removedCount > 0) noteKicked(config.botDir, member.phone);
      }

      // Re-read: the removal took minutes. Stopped meanwhile → report this one, start nobody else.
      state = loadState();
      if (!state?.active) {
        await notify(`🚫 ${member.name} (${member.phone}) — removed from ${removedCount}/${groups.length} groups (kickall stopped)`);
        return;
      }
      state.members[index].done = true;
      state.members[index].doneAt = new Date().toISOString();
      state.members[index].removedGroups = removedCount;
      // WhatsApp refused some groups: one more try for just those, at the end of this run.
      if (failed.length && !member.retry) state.members.push({ ...member, done: false, retry: true, groups: failed });
      state.currentIndex = index + 1;
      if (!failed.length) state.totalRemoved = (state.totalRemoved || 0) + 1;
      saveState(state);

      await notify(
        `🚫 Kickall [${index + 1}/${state.members.length}]: ${member.name} (${member.phone}) — removed from ${removedCount}/${groups.length} groups${member.stray ? ` (${fresh?.status || 'no row'}, app lapsed)` : ''}`
        + (!failed.length ? '' : `\n⚠️ Still in ${failed.length} group(s), WhatsApp refused. ${member.retry ? `Not marked REMOVED. Check the bot is admin there, then: kick ${member.phone}` : 'Will try again at the end of this run.'}`)
      );

      if (index + 1 < state.members.length) {
        const gapMs = randomBetween(MIN_GAP_MS, MAX_GAP_MS);
        const gapMin = Math.round(gapMs / 60000);
        // Logged, not sent. The ETA is a guess the operator has no use for, and a second
        // Telegram buzz per person turns a 20-person kickall into 40 notifications.
        log.info(`⏰ Kickall: next removal in ~${gapMin}min`);
        scheduleNext(index + 1, gapMs);
      } else {
        await finishKickall(state);
      }
    } finally {
      _running = false;
    }
  }

  function scheduleNext(index, delayMs) {
    if (!loadState()?.active) return;
    const t = setTimeout(() => processOneMember(index), delayMs);
    _timeouts.push(t);
  }

  async function finishKickall(state) {
    clearTimeouts();
    deleteState();
    log.info(`✅ Kickall complete — ${state.totalRemoved}/${state.members.filter(m => !m.retry).length} removed`);
    await notify(`✅ Kickall complete!\nRemoved: ${state.totalRemoved}/${state.members.filter(m => !m.retry).length} members.`);
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  function handleRemoval() {
    const left = [];
    const list = getRemovalList({ left });
    const leftNote = left.length === 0 ? ''
      : `\n\n👋 Already out of the groups, still ACTIVE on the sheet (${left.length}) — not listed above:\n`
        + left.map(m => `   • ${m.name} • ${m.phone}`).join('\n');
    if (list.length === 0) return `✅ No members overdue by ${config.overdue.consolidatedListDays}+ days.${leftNote}`;

    const activeState = loadState();
    const lines = list.map((m, i) =>
      `[${i + 1}] ${m.name} • ${m.phone} • ${m.daysOverdue}d overdue`
    ).join('\n');

    let msg = `🚫 REMOVAL LIST — ${config.overdue.consolidatedListDays}+ days overdue (${list.length} members):\n\n${lines}\n\n`;
    msg += `Actions:\n• warnall — send final warning to all\n• kickall — bulk removal (15–30 min/person)\n• skip [phone] [reason] — free for one month\n• skipalways [phone] [reason] — never remove (admins)\n• renewed [phone] — mark as paid`;

    if (activeState?.active) {
      const done = activeState.members.filter(m => m.done).length;
      msg += `\n\n⚡ Kickall in progress: ${done}/${activeState.members.length} done`;
    }
    return msg + leftNote;
  }

  let _warnRunning = false;

  // Runs in the background with the same multi-minute spacing as reminder DMs
  // (dmReminderGap*, fallback memberToMemberGap*) — the command replies instantly and
  // the admins get a completion summary when the batch finishes.
  async function runWarnBatch(list) {
    let sent = 0, failed = 0;
    const unreachable = [];   // no WhatsApp account on the number
    const failures = [];      // the send threw
    try {
      for (let i = 0; i < list.length; i++) {
        const m = list[i];
        const sock = getSock();   // re-fetch each member — the batch can span an hour+
        if (!sock?.user) {
          failed++;
          log.warn(`⚠️  Socket not ready — final warning skipped for ${m.name}`);
        } else {
          // Resolved, not assembled — a phone JID we built ourselves is a guess, and a
          // LID-primary account swallows it without error. See resolveWhatsAppJid.
          let jid = `91${normalizePhone(m.phone)}@s.whatsapp.net`;
          let dead = false;
          try {
            const found = await resolveWhatsAppJid(sock, m.phone);
            if (found.exists) jid = found.jid;
            else dead = true;
          } catch (err) {
            log.warn(`⚠️  JID lookup failed for ${m.phone} — using the phone JID: ${err.message}`);
          }

          if (dead) {
            failed++;
            unreachable.push(`${m.name} ${m.phone}`);
            log.warn(`📵 ${m.name} (${m.phone}) is not on WhatsApp — final warning not sent`);
          } else {
            const text = config.messages.overdue
              .replace('{name}', m.name)
              .replace('{days}', String(m.daysOverdue));
            try {
              await sock.sendMessage(jid, { text });
              sent++;
              log.info(`📨 Final warning → ${m.name} (${m.phone})`);
            } catch (err) {
              failed++;
              failures.push(`${m.name} ${m.phone} — ${err.message}`);
              log.warn(`❌ Final warning failed [${m.name}]: ${err.message}`);
            }
          }
        }
        if (i < list.length - 1) {
          const gap = randomBetween(
            config.rateLimits.dmReminderGapMinMs ?? config.rateLimits.memberToMemberGapMinMs,
            config.rateLimits.dmReminderGapMaxMs ?? config.rateLimits.memberToMemberGapMaxMs
          );
          log.info(`⏳ Next warning in ${(gap / 1000).toFixed(0)}s`);
          await sleep(gap);
        }
      }
      // Named, not just counted. "3 failed" tells the operator something is wrong and
      // nothing about what to do; the names are what they act on.
      await notify(
        `✅ warnall done: ${sent}/${list.length} warned${failed > 0 ? ` (${failed} failed)` : ''}` +
        (unreachable.length > 0
          ? `\n\n📵 *Not on WhatsApp* (${unreachable.length}):\n${unreachable.join('\n')}`
          : '') +
        (failures.length > 0
          ? `\n\n⚠️ *Send failed* (${failures.length}):\n${failures.join('\n')}`
          : ''));
    } finally {
      _warnRunning = false;
    }
  }

  function warnall() {
    const list = getRemovalList();
    if (list.length === 0) return `✅ No members overdue by ${config.overdue.consolidatedListDays}+ days.`;
    if (!getSock()?.user) return '❌ Bot not connected.';
    if (_warnRunning) return '⚠️ warnall already running — wait for the completion summary.';

    _warnRunning = true;
    runWarnBatch(list).catch(err => { log.error(`❌ warnall batch failed: ${err.message}`); _warnRunning = false; });

    const gapMaxMin = (config.rateLimits.dmReminderGapMaxMs ?? config.rateLimits.memberToMemberGapMaxMs) / 60000;
    const etaMin = Math.ceil((list.length - 1) * gapMaxMin);
    return `📨 Sending final warnings to ${list.length} members with spaced gaps — done within ~${Math.max(etaMin, 1)} min. Summary will follow.`;
  }

  function kickall({ appOnly = false } = {}) {
    const existing = loadState();
    if (existing?.active && !appOnly) return '⚠️ Kickall already running. Send "stop kickall" to cancel.';
    // Just stopped, last person still being removed: a new list now would get that result.
    if (_running && !existing?.active) return '⚠️ The last removal is still finishing — send it again in 3 minutes.';

    const list = getRemovalList({ appOnly });
    if (list.length === 0) {
      return appOnly ? '✅ No expired app plans — nothing to remove.'
        : `✅ No members overdue by ${config.overdue.consolidatedListDays}+ days — nothing to kick.`;
    }

    const entry = (m) => ({ name: m.name, phone: m.phone, daysOverdue: m.daysOverdue, done: false,
      ...(m.stray ? { stray: true } : {}), ...(m.queued ? { queued: true, groups: m.groups } : {}) });
    const clearQueue = () => { if (list.some(m => m.queued)) { try { fs.unlinkSync(queueFile); } catch { /* already gone */ } } };

    // A capped kickall runs for days: the 9 AM app run joins it, next in line, instead of
    // being refused until it ends.
    if (existing?.active) {
      const waiting = new Set(existing.members.filter(m => !m.done).map(m => m.phone));
      const add = list.filter(m => !waiting.has(m.phone));
      if (!add.length) return '✅ No expired app plans — nothing to remove.';
      existing.members.splice(existing.currentIndex + (_running ? 1 : 0), 0, ...add.map(entry));
      saveState(existing);
      clearQueue();
      return `🚫 Added to the running kickall, next in line — ${add.length} expired app plan(s):\n${add.map(m => `  • ${m.name} (${m.phone})`).join('\n')}`;
    }

    const state = {
      active: true,
      startedAt: new Date().toISOString(),
      members: list.map(entry),
      currentIndex: 0,
      totalRemoved: 0,
    };
    saveState(state);
    clearQueue();
    scheduleNext(0, 0);

    const avgGapMin = Math.round((MIN_GAP_MS + MAX_GAP_MS) / 2 / 60000);
    const estHours = ((list.length - 1) * avgGapMin / 60).toFixed(1);
    const lim = config.removal;
    const limitNote = lim ? `Only ${lim.startHour ?? 0}:00–${lim.endHour ?? 24}:00, up to ${lim.dailyCap ?? '∞'} a day — carries on each morning until the list is clear` : '';
    const memberList = list.map((m, i) => `  ${i + 1}. ${m.name} (${m.phone}) — ${m.queued ? 'queued by you' : `${m.daysOverdue}d overdue`}${m.stray ? ` (${m.status || 'no row'}, app lapsed)` : ''}`).join('\n');

    return `🚫 Kickall started — ${list.length} members:\n${memberList}\n\nGap: 15–30 min per person\n${limitNote || `Est. time: ~${estHours} hrs`}\nSend "stop kickall" to cancel.`;
  }

  function stopKickall() {
    const state = loadState();
    if (!state?.active) return '❌ No kickall running.';
    clearTimeouts();
    deleteState();
    log.info('🛑 Kickall stopped');
    return '🛑 Kickall stopped. State cleared.';
  }

  function resume() {
    const state = loadState();
    if (!state?.active) return;
    const remaining = state.members.filter(m => !m.done).length;
    if (remaining === 0) { deleteState(); return; }
    // resume() fires on EVERY reconnect (connection.open). A removal mid-flight will schedule the
    // next member itself when it finishes, so do nothing here — stacking another chain would run
    // two removals in parallel and collapse the 15–30 min anti-ban gap (ban risk).
    if (_running) {
      log.info('🔄 Kickall resume skipped — a removal is already in progress');
      return;
    }
    // Not running → we may be sitting in a gap timer. Cancel any pending chain before re-arming so
    // repeated reconnects can never leave two parallel chains advancing through the list.
    clearTimeouts();
    // Use a 2-min reconnect grace period instead of 0 to avoid firing immediately
    const delayMs = 2 * 60 * 1000;
    log.info(`🔄 Resuming kickall — ${remaining} pending from index ${state.currentIndex} (starts in 2 min)`);
    scheduleNext(state.currentIndex, delayMs);
  }

  const kickallActive = () => !!loadState()?.active;
  return { handleRemoval, warnall, kickall, stopKickall, resume, kickallActive, removeFromGroups: removeMemberFromAllGroups };
}
