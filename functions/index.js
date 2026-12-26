// THE SYSTEM reminders. One HTTP endpoint, called every 5 minutes by Cloud Scheduler
// (America/Los_Angeles). It sends:
//   - urgent quests: a random time from 9 AM to 8 PM, with a 20-minute window
//   - an 11 PM heads-up when daily quests are still open
//   - a penalty notice just after midnight for a missed day
// Each message is sent once (markers in users/{uid}/push_log).
const { onRequest } = require('firebase-functions/v2/https');
const admin = require('firebase-admin');

admin.initializeApp();
const db = admin.firestore();
const messaging = admin.messaging();

const APP_URL = 'https://aheisig2006-art.github.io/System-Training-Apps/';
const TZ = 'America/Los_Angeles';
const WINDOW_MS = 20 * 60 * 1000;
// Keep in step with js/engine.js (URGENT_POOL).
const URGENT_POOL = [
  { id: 'u-burpees', name: '20 burpees', xp: 50 },
  { id: 'u-pushups', name: '20 push-ups', xp: 30 },
  { id: 'u-squats', name: '30 air squats', xp: 30 },
  { id: 'u-plank', name: '3 minutes of plank', xp: 30 },
  { id: 'u-situps', name: '50 sit-ups', xp: 30 },
  { id: 'u-crunches', name: '50 crunches', xp: 30 },
  { id: 'u-climbers', name: '40 mountain climbers', xp: 30 },
  { id: 'u-jacks', name: '100 jumping jacks', xp: 25 }
];
// Daily quests checked for the reminders (workout is left out: the server does not know training days).
const DAILY_CHECKS = ['read', 'pushups', 'steps', 'protein', 'creatine', 'water'];

// ---- Pacific time helpers ----
function laParts(ms) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { date: p.year + '-' + p.month + '-' + p.day, hour: +p.hour, minute: +p.minute, weekday: p.weekday,
    wallMs: Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) };
}
// Epoch ms for a Pacific wall-clock time on a given date.
function wallToMs(key, h, mi) {
  const [y, m, d] = key.split('-').map(Number);
  let guess = Date.UTC(y, m - 1, d, h, mi);
  for (let i = 0; i < 2; i++) guess -= laParts(guess).wallMs - guess;
  return guess;
}
function addDay(key, n) {
  const [y, m, d] = key.split('-').map(Number);
  const x = new Date(Date.UTC(y, m - 1, d + n));
  return x.getUTCFullYear() + '-' + String(x.getUTCMonth() + 1).padStart(2, '0') + '-' + String(x.getUTCDate()).padStart(2, '0');
}
const isWeekend = wd => wd === 'Sat' || wd === 'Sun';
const isWeekendKey = key => { const [y, m, d] = key.split('-').map(Number); const w = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); return w === 0 || w === 6; };

// ---- sending ----
async function sendTo(uid, tokenDocs, title, body, tag) {
  if (!tokenDocs.length) return;
  const tokens = tokenDocs.map(d => d.id);
  const res = await messaging.sendEachForMulticast({
    tokens,
    notification: { title, body },
    data: { tag, url: APP_URL },
    webpush: { fcmOptions: { link: APP_URL }, notification: { tag, icon: APP_URL + 'icons/icon-192.png' } }
  });
  // Forget tokens the browser no longer accepts (app removed, permission revoked).
  await Promise.all(res.responses.map((r, i) => {
    if (r.success) return null;
    const code = r.error && r.error.code;
    if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token') {
      return tokenDocs[i].ref.delete();
    }
    return null;
  }));
}
// Send once per marker. Returns false if it was already sent.
async function sendOnce(uid, marker) {
  const ref = db.doc('users/' + uid + '/push_log/' + marker);
  return db.runTransaction(async t => {
    const snap = await t.get(ref);
    if (snap.exists) return false;
    t.set(ref, { at: Date.now() });
    return true;
  });
}

// ---- per user ----
async function processUser(uid, tokenDocs, now, L) {
  const key = L.date;
  const dayRef = db.doc('users/' + uid + '/days/' + key);
  const yesterday = addDay(key, -1);
  const yRef = db.doc('users/' + uid + '/days/' + yesterday);

  // 1) Urgent quest: create today's once, then send at its scheduled time.
  {
    await db.runTransaction(async t => {
      const snap = await t.get(dayRef);
      const data = snap.exists ? snap.data() : {};
      let u = data.urgent;
      if (!u && L.hour >= 9 && L.hour < 20) {
        // Random time from now (or 9 AM) until 8 PM, so a late first look still gets a fair window.
        const start = Math.max(wallToMs(key, 9, 0), now + 60 * 1000);
        const end = wallToMs(key, 20, 0);
        if (start < end) {
          const pick = URGENT_POOL[Math.floor(Math.random() * URGENT_POOL.length)];
          u = { id: pick.id, name: pick.name, xp: pick.xp, scheduledAt: start + Math.floor(Math.random() * (end - start)),
            accepted: null, done: null, declined: false, at: now };
          t.set(dayRef, { urgent: u }, { merge: true });
        }
      }
      return u;
    }).then(async u => {
      if (!u || u.declined || u.done || u.notifiedAt) return;
      if (now < u.scheduledAt || now >= u.scheduledAt + WINDOW_MS) return;
      if (!(await sendOnce(uid, 'urgent-' + key))) return;
      await dayRef.update({ 'urgent.notifiedAt': now });
      await sendTo(uid, tokenDocs, 'Urgent quest: ' + u.name, 'Accept or decline in the app. You have 20 minutes.', 'urgent-' + key);
    });
  }

  // 2) 11 PM heads-up: quests still open, on a training or weekday with no declared rest.
  if (L.hour === 23 && L.minute < 5 && !isWeekend(L.weekday)) {
    const d = (await dayRef.get()).data() || {};
    if (!(d.rest && d.rest.on)) {
      const open = DAILY_CHECKS.filter(id => !(d.checks && d.checks[id] && d.checks[id].done));
      if (open.length && (await sendOnce(uid, 'reminder-' + key))) {
        await sendTo(uid, tokenDocs, '1 hour left', open.length + ' quest' + (open.length === 1 ? '' : 's') + ' still open. The day resets at midnight.', 'reminder-' + key);
      }
    }
  }

  // 3) Just after midnight: penalty notice for yesterday if it was missed.
  if (L.hour === 0 && L.minute < 5 && !isWeekendKey(yesterday)) {
    const y = (await yRef.get()).data() || {};
    if (!(y.rest && y.rest.on)) {
      const open = DAILY_CHECKS.filter(id => !(y.checks && y.checks[id] && y.checks[id].done));
      if (open.length && (await sendOnce(uid, 'penalty-' + yesterday))) {
        await sendTo(uid, tokenDocs, 'Missed day', 'Yesterday was not cleared: -20 XP, -10 HP. A penalty quest is waiting.', 'penalty-' + yesterday);
      }
    }
  }
}

exports.tick = onRequest({ region: 'us-central1', timeoutSeconds: 300, memory: '256MiB' }, async (req, res) => {
  try {
    const now = Date.now();
    const L = laParts(now);
    const pushDocs = await db.collectionGroup('push').get();
    const byUser = {};
    pushDocs.forEach(d => {
      const uid = d.ref.parent.parent.id;
      (byUser[uid] = byUser[uid] || []).push(d);
    });
    for (const uid of Object.keys(byUser)) {
      try { await processUser(uid, byUser[uid], now, L); }
      catch (err) { console.error('user ' + uid + ' failed', err); }
    }
    res.status(200).send('ok ' + Object.keys(byUser).length + ' user(s) at ' + L.date + ' ' + L.hour + ':' + String(L.minute).padStart(2, '0'));
  } catch (err) {
    console.error(err);
    res.status(500).send('failed');
  }
});
