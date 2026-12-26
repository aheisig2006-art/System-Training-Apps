// THE SYSTEM usage report. Run it on your own computer, not in the app.
//
// One-time setup:
//   1. Firebase console -> Project settings -> Service accounts -> Generate new private key.
//      Save the file somewhere private (not in this folder, not in git).
//   2. cd functions && npm install
//
// Each run:
//   GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json node ../scripts/usage-report.js [days]
//
// Reads the "events" collection (written by the app) for the last N days (default 14).
// Nothing is changed in Firestore. Your own use is not logged, so it is not in the numbers.

const path = require('path');
const admin = require(path.join(__dirname, '..', 'functions', 'node_modules', 'firebase-admin'));

const DAYS = Number(process.argv[2]) || 14;
admin.initializeApp({ projectId: 'the-system-d364e' });
const db = admin.firestore();

const DAY = 24 * 60 * 60 * 1000;
const pct = (a, b) => (b ? Math.round((100 * a) / b) : 0);

(async () => {
  const since = Date.now() - DAYS * DAY;
  const snap = await db.collection('events').where('t', '>=', since).get();

  const users = {};   // uid -> summary
  const days = {};    // YYYY-MM-DD (Pacific) -> Set of uids
  const errors = {};  // error kind -> count
  const views = {};   // screen -> count
  let opens = 0, installs = 0, awaySecs = 0, awayCount = 0;
  const dayKey = t => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });

  snap.forEach(doc => {
    const e = doc.data();
    const u = (users[e.uid] = users[e.uid] || { opens: 0, app: 0, browser: 0, lastSeen: 0, notif: '-', plat: '-', versions: new Set(), actions: 0, sessions: new Set() });
    u.lastSeen = Math.max(u.lastSeen, e.t || 0);
    if (e.v) u.versions.add(e.v);
    if (e.sid) u.sessions.add(e.sid);
    const p = e.props || {};
    const key = dayKey(e.t);
    (days[key] = days[key] || new Set()).add(e.uid);

    if (e.name === 'open') {
      opens++; u.opens++;
      if (p.mode === 'app') u.app++; else if (p.mode === 'browser') u.browser++;
      if (p.notif) u.notif = p.notif;
      if (p.plat) u.plat = p.plat;
    } else if (e.name === 'installed') {
      installs++;
      u.installed = true;
    } else if (e.name === 'away') {
      awaySecs += p.secs || 0; awayCount++;
    } else if (e.name === 'js_error') {
      errors[p.kind || 'Error'] = (errors[p.kind || 'Error'] || 0) + 1;
    } else if (e.name === 'view') {
      views[p.to || '?'] = (views[p.to || '?'] || 0) + 1;
    } else {
      u.actions++;
    }
  });

  const now = Date.now();
  const active7 = Object.values(users).filter(u => now - u.lastSeen < 7 * DAY).length;
  const total = Object.keys(users).length;

  console.log(`\nTHE SYSTEM usage, last ${DAYS} days (${snap.size} events)\n`);
  console.log(`Accounts seen:            ${total}`);
  console.log(`Active in last 7 days:    ${active7}`);
  console.log(`Opens:                    ${opens}  (${Object.values(users).reduce((s, u) => s + u.app, 0)} from the home-screen app, ${Object.values(users).reduce((s, u) => s + u.browser, 0)} in a browser tab)`);
  console.log(`"Installed" events:       ${installs}`);
  console.log(`Average time per visit:   ${awayCount ? Math.round(awaySecs / awayCount) : 0} s`);
  console.log(`Screens opened:           ${Object.entries(views).sort((a, b) => b[1] - a[1]).map(([k, v]) => k + ' ' + v).join(', ') || 'none'}`);
  console.log(`Errors in the app:        ${Object.entries(errors).map(([k, v]) => k + ' ' + v).join(', ') || 'none'}`);

  console.log('\nDays (Pacific), accounts seen that day:');
  Object.keys(days).sort().forEach(k => console.log(`  ${k}  ${days[k].size}`));

  console.log('\nPer account (most recent first). Two sign-ins for one person show up as two rows.');
  console.log('uid                         opens  app  browser  reminders   phone    versions          last seen (PT)');
  Object.entries(users).sort((a, b) => b[1].lastSeen - a[1].lastSeen).forEach(([uid, u]) => {
    const seen = new Date(u.lastSeen).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    console.log(
      uid.padEnd(28) + String(u.opens).padEnd(7) + String(u.app).padEnd(5) + String(u.browser).padEnd(9) +
      String(u.notif).padEnd(12) + String(u.plat).padEnd(9) + [...u.versions].join(',').padEnd(18) + seen
    );
  });

  const tokens = await db.collectionGroup('push').get();
  console.log(`\nDevices set up for reminders: ${tokens.size}`);
  console.log(`Share of accounts with a reminder device: ${pct(new Set(tokens.docs.map(d => d.ref.parent.parent.id)).size, total)}%`);
  console.log('\nNote: people who never signed in are not counted; their events stay on their device.');
  process.exit(0);
})().catch(err => { console.error(err); process.exit(1); });
