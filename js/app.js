import { RULES, compute, dateKey, dayName, addDays, pv, isChecked, liveSets, setAt, rawSetAt, e1rm, trainingEvents, levelFromTotal, questsFor, migrateLegacy,
  getQuests, MANDATORY_QUESTS, isSkipped, isLowDay, isPrAttempt, canSkip, skipsUsed, plannedSets, MAX_SKIPS, liftOf, cycleInfo, prE1RM, suggestWeight, POTIONS, POTION_CAP, potionEffects, potionClears, potionGrants, potionStock, potionRecs, rollPotion, penaltyQuest, periodStarts, CYCLE_PHASE, replacementOf, REPLACEMENT_ACTIVITIES, REPLACEMENT_XP, URGENT_WINDOW_MS, pickUrgent, urgentScheduleFor, dayRec } from './engine.js';
import { LIFTS, getProgram, rpeFor } from './program.js';
import { LIBRARY, generatePlan, GOALS, FOCUS, EQUIPMENT, EXPERIENCE, QUEST_PRESETS, blockWeek } from './library.js';
import { loadStore, saveStore, putLeaf, mergeStore, local, setLocal, getAt } from './store.js';
import { CHARACTERS, characterArt, applyFrame } from './characters.js';
import { parseProgram, pdfToText, makeExercise, refreshTargets, ALL_DAYS } from './importer.js';
import { APP_VERSION, WHATS_NEW } from './version.js';
import { track, setView, setSender, flush } from './track.js';
import { rirOf, rirText, rirInText, rpeFromRirText, effortTag } from './effort.js';
import { isOwner } from './owner.js';

let { store } = loadStore();
let sync = null;                 // the sync module, once loaded
let syncState = 'loading', syncUser = null;
let today = dateKey();
let game = compute(store, today);
let regIndex = 0;
let regOpen = false;
let view = local().view || 'quests';
let trainDay = null;             // chosen from the player's program
let swapOpen = null;             // exercise id with the swap list open
let replaceOpen = false;         // Training Replacement picker open
let openInfo = null;             // which (i) explanation is open, if any
let wiz = null;                  // welcome flow state
let emailOpen = false;
let ed = null;                   // plan editor: { plan, origin: 'profile' | 'wizard', note }
let qed = null;                  // quest editor: { list, base } (base = ids when opened)
let imp = null;                  // program import screen: { text, busy, msg }
let editing = null;              // logged set being edited: { week, ex, i }
let skipTyped = false;           // the next redraw takes the boxes from the data, not from what was typed
let timer = null, timerIv = null; // stopwatch for a timed set: { ex, i, t0 }

const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const prettyDate = key => { const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }); };
const round5 = x => Math.round(x / 5) * 5;

// ---------- changes ----------
function commit(path, leaf) {
  const before = game, evBefore = countEvents();
  if (!putLeaf(store, path, leaf)) return;
  saveStore(store);
  if (sync) sync.push(path, leaf);
  refresh();
  celebrate(before, evBefore);
}
function commitMany(list) {
  list.forEach(([path, leaf]) => { if (putLeaf(store, path, leaf) && sync) sync.push(path, leaf); });
  saveStore(store);
  refresh();
}
function setProfile(field, v) { commit(['profile', field], { v, at: Date.now() }); }
function hasProgress() {
  const b = pv(store, 'baseline', { xp: 0 });
  return (b && b.xp > 0) || Object.keys(store.days || {}).length > 0 || Object.keys(store.weeks || {}).length > 0;
}

function countEvents() {
  const ev = trainingEvents(store);
  return { pr: ev.filter(e => e.kind === 'pr').length, session: ev.filter(e => e.kind === 'session').length };
}
function celebrate(before, evBefore) {
  const ev = countEvents();
  if (game.rank !== before.rank && game.level > before.level) return flash('RANK UP\n' + game.rank + '-RANK', true);
  if (game.level > before.level) return flash('LEVEL ' + game.level);
  if (ev.pr > evBefore.pr) return flash('NEW PR\n+' + RULES.PR_XP + ' XP', true);
  if (ev.session > evBefore.session) return flash('SESSION CLEARED');
  if (game.today.allDone && !before.today.allDone) {
    return flash(game.streak && game.streak % RULES.STREAK_EVERY === 0 ? 'DAY CLEARED\n' + game.streak + '-DAY STREAK +' + RULES.STREAK_BONUS + ' XP' : 'DAY CLEARED');
  }
}
function flash(text, big) {
  const f = $('flash');
  $('flashText').textContent = text;
  f.classList.toggle('big', !!big);
  f.classList.remove('on'); void f.offsetWidth; f.classList.add('on');
}

function refresh() {
  today = dateKey();
  game = compute(store, today);
  if (syncState !== 'loading' && applyPotionGrants()) game = compute(store, today);
  render();
}

// ---------- potions ----------
// Writes whatever is owed (a cleared day, a level, a rank) and rolls each drop's type once.
function applyPotionGrants() {
  const res = potionGrants(store, game, today);
  const now = Date.now();
  const writes = [];
  // Set Break potions are retired: any still in stock becomes a Clear potion.
  const recs = potionRecs(store);
  Object.keys(recs).forEach(id => {
    const p = recs[id];
    if (p && !p.wasted && !p.used && p.type === 'setbreak') writes.push([['profile', 'potion:' + id], { ...p, type: 'clear', at: now }]);
  });
  if (res.setup) {
    writes.push([['profile', 'potionsFrom'], { v: res.setup, at: now }], [['profile', 'potionLevel'], { v: res.level, at: now }]);
  } else {
    let stock = potionStock(store).length;
    res.grants.forEach(id => {
      const wasted = stock >= POTION_CAP;
      if (!wasted) stock++;
      writes.push([['profile', 'potion:' + id], { type: rollPotion(), wasted, at: now }]);
    });
    if (res.level !== pv(store, 'potionLevel', null)) writes.push([['profile', 'potionLevel'], { v: res.level, at: now }]);
  }
  let changed = false;
  writes.forEach(([path, leaf]) => { if (putLeaf(store, path, leaf)) { changed = true; if (sync) sync.push(path, leaf); } });
  if (changed) saveStore(store);
  return changed;
}
function usePotion(id) {
  const p = (store.profile || {})['potion:' + id];
  if (!p || p.wasted || p.used) return;
  const used = { day: today, at: Date.now() };
  if (p.type === 'clear') {
    const sel = document.querySelector('[data-potion-quest="' + id + '"]');
    if (!sel || !CLEAR_QUESTS.includes(sel.value)) return;
    used.quest = sel.value;
  }
  commit(['profile', 'potion:' + id], { ...p, used, at: Date.now() });
}
// Potion bottle icon for the panel heading (the word "Potions" is shown as an aria-label).
const POTION_ICON = '<svg viewBox="0 0 24 32" width="20" height="27" aria-hidden="true" focusable="false">' +
  '<defs><linearGradient id="potionFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#9b5cff"/><stop offset="1" stop-color="#3fa9ff"/></linearGradient></defs>' +
  '<rect x="9" y="0.5" width="6" height="4" rx="1" fill="#7d88b0"/>' +
  '<rect x="8" y="4.5" width="8" height="4.5" fill="#2a3368"/>' +
  '<path d="M8 9 H16 L22 17 V28 Q22 31 19 31 H5 Q2 31 2 28 V17 Z" fill="#0d1020" stroke="#3fa9ff" stroke-width="1.2"/>' +
  '<path d="M3.2 17.5 H20.8 V28 Q20.8 30 18.8 30 H5.2 Q3.2 30 3.2 28 Z" fill="url(#potionFill)"/>' +
  '<circle cx="9" cy="23" r="1.2" fill="#e6ecff" opacity=".8"/><circle cx="14.5" cy="25.5" r=".9" fill="#e6ecff" opacity=".7"/>' +
  '</svg>';
// The only quests a Clear potion can complete.
const CLEAR_QUESTS = ['steps', 'pushups', 'protein'];
function renderPotions() {
  const stock = potionStock(store);
  const quests = questsFor(store, today).filter(q => CLEAR_QUESTS.includes(q.id) && !isChecked(store, today, q.id));
  // Potions only clear a quest or add XP. Sets are never touched.
  const rows = stock.filter(p => POTIONS[p.type]).map(p => {
    const def = POTIONS[p.type];
    let control;
    if (p.type === 'clear') control = quests.length
      ? '<select data-potion-quest="' + esc(p.id) + '">' + quests.map(q => '<option value="' + esc(q.id) + '">' + esc(q.name) + '</option>').join('') + '</select> <button class="btn xs" data-action="potion-use" data-id="' + esc(p.id) + '">Use</button>'
      : '<span class="note">No quests left to clear today.</span>';
    else control = '<button class="btn xs" data-action="potion-use" data-id="' + esc(p.id) + '">Use: +' + def.xp + ' XP</button>';
    return '<div class="prow"><span>' + esc(def.name) + (def.xp ? ' <span class="muted">+' + def.xp + ' XP</span>' : '') + '</span>' + control + '</div>';
  }).join('');
  const usedToday = Object.keys(potionRecs(store)).map(id => potionRecs(store)[id])
    .filter(p => p && !p.wasted && p.used && p.used.day === today && POTIONS[p.type])
    .map(p => '<p class="note">Used today: ' + esc(POTIONS[p.type].name) + (p.used.quest ? ' on a quest' : '') + (POTIONS[p.type].xp ? ' (+' + POTIONS[p.type].xp + ' XP)' : '') + '.</p>').join('');
  return '<div class="panel"><h1 class="pot-h"><span class="pot-ico" role="img" aria-label="Potions">' + POTION_ICON + '</span><span>· ' + stock.length + ' / ' + POTION_CAP + '</span></h1>' +
    '<p class="note">Earned: one per cleared day, one per level, two per rank-up. Drops are random: XP, or a Clear that checks off 8,000 steps, 100 push-ups or your protein target. You can hold ' + POTION_CAP + '. They only work on today.</p>' +
    (rows || '<p class="note">None yet.</p>') + usedToday + '</div>';
}

// ---------- rendering ----------
function render() {
  applyFrame(CHARACTERS.find(c => c.id === pv(store, 'character', null)));
  renderHunter();
  document.querySelectorAll('.tab[data-view]').forEach(t => t.classList.toggle('on', t.dataset.view === view));
  if (view === 'quests') renderQuests();
  else if (view === 'training') renderTraining();
  else renderProfile();
  renderOverlay();
  renderUrgentDock();
}

function syncLabel() {
  return { loading: 'LOCAL', 'signed-out': 'LOCAL', unavailable: 'LOCAL', syncing: 'SYNCING', synced: 'SYNCED', offline: 'OFFLINE', error: 'SYNC ERROR' }[syncState] || 'LOCAL';
}

// Inline SVG icons for the STATUS panel (stroke icons, colored by CSS).
const ICON = {
  str: '<path d="M2 9v6M5 7v10M19 7v10M22 9v6M5 12h14"/>',
  agi: '<path d="M7 3h5v8l6 3c1.5.8 2 2 2 3v3H5V3z"/>',
  vit: '<path d="M12 21s-7-4.5-9.5-9A5 5 0 0 1 12 6a5 5 0 0 1 9.5 6c-2.5 4.5-9.5 9-9.5 9z"/>',
  hp: '<path d="M9 3h6v6h6v6h-6v6H9v-6H3V9h6z"/>',
  fatigue: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'
};
const icon = (k, label) => '<svg class="ico ico-' + k + '" viewBox="0 0 24 24" role="img" aria-label="' + label + '">' + ICON[k] + '</svg>';

function renderHunter() {
  const ch = CHARACTERS.find(c => c.id === pv(store, 'character', null));
  const st = game.stats;
  const gauge = (k, label, value, text, cls) => '<div class="vital"><div class="vhead2">' + icon(k, label) + '<span>' + label + '</span><b>' + text + '</b></div>' +
    '<div class="bar"><div class="fill ' + cls + '" style="width:' + Math.max(0, Math.min(100, value)) + '%"></div></div></div>';
  const attr = (k, label) => '<div class="attr"><div class="ahead">' + icon(k, label) + '<b>LV ' + st[k].level + '</b></div>' +
    '<div class="bar thin"><div class="fill" style="width:' + Math.min(100, st[k].xp / st[k].need * 100) + '%"></div></div>' +
    '<div class="muted">' + st[k].points + ' pts</div></div>';
  $('hunter').innerHTML =
    '<div class="hunter">' +
      '<div class="avatar">' + (ch ? characterArt(ch, 64) : '') + '</div>' +
      '<div class="who"><div class="hname">' + esc(pv(store, 'name', '') || 'Unnamed hunter') + '</div><div class="lvl">Title: ' + esc(game.title) + '</div></div>' +
      '<div style="text-align:right"><div class="rank">' + game.rank + '<span class="rsuf">-RANK</span></div><div class="lvl">LEVEL ' + game.level + '</div></div>' +
    '</div>' +
    '<div class="bar"><div class="fill" style="width:' + Math.min(100, game.xp / game.need * 100) + '%"></div></div>' +
    '<div class="stats"><span>XP <b>' + game.xp + ' / ' + game.need + '</b></span><span>Streak <b>' + game.streak + '</b></span><span>Days cleared <b>' + game.days + '</b></span>' +
    '<span class="sync sync-' + syncState + '">' + syncLabel() + '</span></div>' +
    '<div class="vitals">' + gauge('hp', 'HP', game.hp / game.maxHp * 100, game.hp + ' / ' + game.maxHp, 'hpfill') +
    gauge('fatigue', 'Fatigue', st.fatigue.value, st.fatigue.label + ' · ' + st.fatigue.value, 'fatfill') + '</div>' +
    '<div class="attrs">' + attr('str', 'Strength') + attr('agi', 'Agility') + attr('vit', 'Vitality') + '</div>';
}

// ---------- urgent quests ----------
// One offer per day, stored on the day record so it syncs like everything else.
function ensureUrgent() {
  if (dayRec(store, today).urgent) return;
  const prev = dayRec(store, addDays(today, -1)).urgent;
  const pick = pickUrgent(prev && prev.id);
  const leaf = { id: pick.id, name: pick.name, xp: pick.xp, scheduledAt: urgentScheduleFor(today), accepted: null, done: null, declined: false, at: Date.now() };
  if (putLeaf(store, ['days', today, 'urgent'], leaf)) { saveStore(store); if (sync) sync.push(['days', today, 'urgent'], leaf); }
}
function urgentExpiry(u) { return u.scheduledAt + URGENT_WINDOW_MS; }
// waiting: not offered yet. ready: offered, not answered. counting: accepted, still on screen.
// none: gone (declined, finished, or the 20 minutes ran out). Gone means no points and no penalty.
function urgentState(u) {
  if (!u || u.declined || u.done) return 'none';
  const now = Date.now();
  if (now < u.scheduledAt) return 'waiting';
  if (now >= urgentExpiry(u)) return 'none';
  return u.accepted ? 'counting' : 'ready';
}
function countdownText(u) {
  const sec = Math.max(0, Math.ceil((urgentExpiry(u) - Date.now()) / 1000));
  return 'Time left ' + Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
}
// The urgent quest is its own floating field, shown on every tab while it is live,
// so a notification tap always finds it. It vanishes when answered, finished or timed out.
function renderUrgentDock() {
  let dock = document.getElementById('urgentDock');
  if (!dock) { dock = document.createElement('div'); dock.id = 'urgentDock'; document.body.appendChild(dock); }
  const u = dayRec(store, today).urgent;
  const s = urgentState(u);
  if (s !== 'ready' && s !== 'counting') { dock.hidden = true; dock.innerHTML = ''; return; }
  const action = s === 'ready'
    ? '<button class="btn sm primary" data-action="urgent-accept">Accept</button> <button class="btn sm" data-action="urgent-decline">Decline</button>'
    : '<button class="btn sm primary" data-action="urgent-done">Done</button>';
  const hint = s === 'ready' ? 'Accept or decline. Gone when the timer runs out.' : 'Mark it done before the timer runs out.';
  dock.hidden = false;
  dock.innerHTML = '<div class="panel urgent"><h1>&#9889; Urgent Quest</h1>' +
    '<div class="quest"><span class="qt"><span class="n">' + esc(u.name) + '</span><span class="d">' + hint + ' <b data-countdown>' + countdownText(u) + '</b></span></span><span class="xp">+' + u.xp + ' XP</span></div>' +
    '<div class="urgent-actions">' + action + '</div></div>';
}
// Redraw the dock when the state changes; tick the countdown in place so taps aren't lost.
let urgentSeen = null;
setInterval(() => {
  ensureUrgent();
  const u = dayRec(store, today).urgent;
  const s = urgentState(u);
  if (s !== urgentSeen) { urgentSeen = s; renderUrgentDock(); return; }
  if ((s === 'ready' || s === 'counting') && u) document.querySelectorAll('[data-countdown]').forEach(el => { el.textContent = countdownText(u); });
}, 1000);

function renderQuests() {
  ensureUrgent();
  const t = game.today;
  const prog = getProgram(store);
  let html = '';
  if (game.penaltyOpen) {
    const pq = penaltyQuest(game.penaltyFor);
    html += '<div class="panel penalty"><h1>&#9888; Penalty Zone</h1>' +
      '<p class="note">You missed a day. −' + RULES.MISSED_XP + ' XP and −' + RULES.HP_MISSED + ' HP were taken and your streak reset. Complete the penalty to clear the mark.</p>' +
      '<button class="quest" data-action="penalty"><span class="box"></span><span class="qt"><span class="n">' + esc(pq.name) + '</span><span class="d">' + esc(pq.desc) + '</span></span></button></div>';
  }
  let restLine;
  if (t.declaredRest) restLine = '<div class="restbox on"><b>Rest day.</b> Every quest is excused today' + (t.paidRest ? ' (−' + RULES.EXTRA_REST_XP + ' XP, extra rest day this week)' : ' (free rest day this week)') + '. Your streak is safe. <button class="btn sm" data-action="unrest">Cancel rest day</button></div>';
  else if (t.weekend) restLine = '<div class="restbox on"><b>Weekend: automatic rest day.</b> Quests are optional. Clear them all and it still counts toward your streak.</div>';
  else restLine = '<div class="restbox"><button class="btn" data-action="rest">Take a rest day</button> <span class="note">' + (game.restCostToday ? 'Free rest day used this week. This one costs −' + RULES.EXTRA_REST_XP + ' XP.' : 'Free: your one weekday rest day this week.') + '</span></div>';

  html += '<div class="panel"><h1>Daily Quests · ' + esc(dayName(today)) + '</h1>' +
    '<p class="note">Resets at midnight. Failure to complete the quests results in −' + RULES.MISSED_XP + ' XP and a penalty quest.</p>' + restLine;
  if (prog.custom && !prog.DAY_ORDER.includes(dayName(today)) && !t.weekend && !t.declaredRest) {
    html += '<p class="note">No training scheduled today, so "Work out" is off the list.</p>';
  }
  const dayQuests = questsFor(store, today);
  let lastGroup = null;
  dayQuests.forEach(q => {
    const d = isChecked(store, today, q.id);
    const viaPotion = potionClears(store, today).has(q.id);
    const viaReplacement = q.id === 'workout' && !!replacementOf(store, today);
    const locked = viaPotion || viaReplacement;
    if ((q.group || 'Daily') !== lastGroup) { lastGroup = q.group || 'Daily'; html += '<div class="qgroup">' + esc(lastGroup) + '</div>'; }
    html += '<button class="quest' + (d ? ' done' : '') + '" data-action="quest" data-id="' + esc(q.id) + '" aria-pressed="' + d + '"' + (locked ? ' disabled' : '') + '>' +
      '<span class="box">' + (d ? '&#10003;' : '') + '</span>' +
      '<span class="qt"><span class="n">' + esc(q.name) + '</span><span class="d">' + esc(viaPotion ? 'Cleared by a Clear potion.' : viaReplacement ? 'Covered by Training Replacement.' : questDesc(q)) + '</span></span>' +
      '<span class="xp">+' + q.xp + ' XP</span></button>';
  });
  const doneCount = dayQuests.filter(q => t.doneIds.includes(q.id)).length;
  html += '<div class="foot"><span>' + doneCount + ' / ' + dayQuests.length + ' complete</span><span>' +
    (t.allDone ? 'Day cleared: +' + RULES.BONUS_XP + ' XP' : 'Clear all for +' + RULES.BONUS_XP + ' XP') + '</span></div>' +
    '<p class="note" style="margin-top:8px">Every ' + RULES.STREAK_EVERY + ' cleared days in a row: +' + RULES.STREAK_BONUS + ' XP.</p></div>';

  html += renderPotions();
  const recent = game.log.slice(-14);
  if (recent.length > 1) {
    html += '<div class="panel"><h1>Record</h1><div class="days">' + recent.map(r =>
      '<div class="dcell ' + r.status + '" title="' + r.date + ': ' + r.status + (r.delta ? ' (' + (r.delta > 0 ? '+' : '') + r.delta + ' XP)' : '') + '"><span>' + dayName(r.date)[0] + '</span></div>').join('') +
      '</div><div class="legend"><span class="dcell cleared"></span>cleared <span class="dcell rest"></span>rest <span class="dcell missed"></span>missed <span class="dcell open"></span>today</div></div>';
  }
  $('view').innerHTML = html;
}

function a0(t) { return t.dataset.action || 'none'; }
function bestE1RM(lift) {
  const EX = getProgram(store).EX;
  let best = 0;
  liveSets(store).forEach(s => { if (liftOf(s, EX) === lift && s.reps <= 12 && s.wt > 0) best = Math.max(best, e1rm(s.wt, s.reps)); });
  return best;
}
// Last logged set of the same exercise (matched across days and swaps).
function lastSetFor(e) {
  const EX = getProgram(store).EX;
  let best = null;
  liveSets(store).forEach(s => {
    const same = e.lib ? (s.lib ? s.lib === e.lib : EX[s.ex] && EX[s.ex].lib === e.lib && !EX[s.ex].swappedFrom) : (s.ex === e.id && !s.lib);
    if (same && s.i !== 'pr' && (!best || s.ts > best.ts)) best = s;
  });
  return best;
}
const upper = reps => { const n = String(reps).match(/\d+/g); return n ? +n[n.length - 1] : 0; };

let cycDetails = false;
// Fix a logged start: move it to another date (keeps its end if the end still follows the new start).
function moveCycleStart(oldD, newD) {
  const now = Date.now();
  const rec = store.days[oldD] && store.days[oldD].period;
  if (!rec || !rec.on || !newD || newD === oldD) return refresh();
  if (newD > today) { alert("A period start can't be in the future."); return refresh(); }
  if (store.days[newD] && store.days[newD].period && store.days[newD].period.on) { alert('There is already a period start on ' + prettyDate(newD) + '.'); return refresh(); }
  const leaf = { on: true, at: now };
  if (rec.end && rec.end >= newD) leaf.end = rec.end;
  commitMany([[['days', oldD, 'period'], { on: false, at: now }], [['days', newD, 'period'], leaf]]);
}
// Set or clear the end date of a logged period.
function setCycleEnd(startD, endD) {
  const rec = store.days[startD] && store.days[startD].period;
  if (!rec || !rec.on) return refresh();
  if (endD && (endD < startD || endD > today)) { alert('The end date has to be on or after the start and no later than today.'); return refresh(); }
  const leaf = { on: true, at: Date.now() };
  if (endD) leaf.end = endD;
  commit(['days', startD, 'period'], leaf);
}
const CYCLE_HEAVY_NOTE = { follicular: 'Follicular: good window for heavy work and PR attempts.', ovulation: 'Ovulation: heavy work is fine.', luteal: 'Luteal: heavy work is fine; recovery can run slower.' };
const CYCLE_LEGEND = [['m', 'menstrual · no max'], ['f', 'follicular'], ['o', 'ovulation'], ['l', 'luteal'], ['n', 'late luteal / PMS · no max']];
function lastPeriodStart() { const s = periodStarts(store).filter(d => d <= today); return s[s.length - 1] || null; }
function cycleHtml(ci) {
  if (!ci.on) {
    if (ci.asked) return '';
    return '<div class="panel cyc"><p class="note">Track your cycle and the System flags the days to skip max-effort lifting (mid-PMS through period week) and tells you when heavy work is back on. Warnings only: it never blocks a lift.</p>' +
      '<div class="row"><button class="btn primary" data-action="cycleon">Turn on</button><button class="btn" data-action="cycleoff">Not for me</button></div></div>';
  }
  const startedToday = !!(store.days[today] && store.days[today].period && store.days[today].period.on);
  if (!ci.known) {
    return '<div class="panel cyc"><p class="note">Log the first day of your most recent period to start.</p>' +
      '<div class="row"><button class="btn sm primary" data-action="period">Period started today</button></div>' +
      '<div class="row"><label class="note" for="pastPeriod" style="align-self:center;margin:0">Or pick the first day:</label><input id="pastPeriod" type="date" max="' + today + '" value="' + addDays(today, -1) + '" aria-label="First day of period" style="width:auto"><button class="btn sm" data-action="pastperiod">Log it</button></div>' +
      '<div class="row"><label class="note" for="cycleLen" style="align-self:center;margin:0">Usual cycle length (optional):</label><input id="cycleLen" type="number" min="21" max="40" placeholder="28" value="' + (pv(store, 'cycleLen', '') || '') + '" style="width:80px"> <span class="note" style="align-self:center;margin:0">days</span></div></div>';
  }
  const L = ci.length;
  const btns = '<div class="row">' +
    (startedToday ? '<button class="btn sm" data-action="periodundo">Started today · undo</button>' : '<button class="btn sm primary" data-action="period">Period started today</button>') +
    (ci.periodEnd === today ? '<button class="btn sm" data-action="periodendundo">Ended today · undo</button>' : (!ci.periodEnd ? '<button class="btn sm primary" data-action="periodend">Period ended today</button>' : '')) +
    '</div>';
  let strip = '';
  ci.strip.forEach((key, i) => {
    const d = i + 1;
    strip += '<span class="cd ' + CYCLE_PHASE[key].cls + (d === Math.min(ci.day, L) ? ' today' : '') + '" title="Day ' + d + ' · ' + CYCLE_PHASE[key].label + '"></span>';
  });
  const msg = ci.noMax
    ? '<div class="cycwarn">Heads up: no-max-effort window (' + (ci.inPeriodWeek ? 'period week' : ci.phase.toLowerCase()) + '). Keep top sets at RIR 2 or more and save PR attempts. Heavy work is back on from <b>' + prettyDate(ci.heavyFrom) + '</b>. Your call: nothing is blocked.</div>'
    : (ci.phaseKey === 'overdue'
      ? '<div class="cycnote">Period is overdue. Tap "Period started today" when it arrives.</div>'
      : '<div class="cycgo">' + (CYCLE_HEAVY_NOTE[ci.phaseKey] || 'Heavy work is fine.') + ' The next no-max window starts around <b>' + prettyDate(ci.noMaxFrom) + '</b>.</div>');
  let details = '';
  if (cycDetails) {
    details = '<div class="cychist"><b>Logged starts</b>' +
      '<p class="note">Log a missed start, or fix a date below. Changing a start moves it; clearing an end date reopens the period.</p>' +
      '<div class="row"><label class="note" for="pastPeriod" style="align-self:center;margin:0">Past start date:</label><input id="pastPeriod" type="date" max="' + today + '" value="' + addDays(today, -1) + '" aria-label="Past period start date" style="width:auto"><button class="btn sm" data-action="pastperiod">Log it</button></div>' +
      ci.history.map(h => '<div class="cychrow">' +
        '<div class="row" style="margin-top:6px">' +
          '<label class="note" style="align-self:center;margin:0">Start <input type="date" max="' + today + '" value="' + h.date + '" data-cycstart="' + h.date + '" aria-label="Start date" style="width:auto"></label>' +
          '<label class="note" style="align-self:center;margin:0">End <input type="date" min="' + h.date + '" max="' + today + '" value="' + (h.end || '') + '" data-cycend="' + h.date + '" aria-label="End date" style="width:auto"></label>' +
          '<button class="btn xs red" data-action="perioddel" data-date="' + h.date + '" aria-label="Remove ' + h.date + '">Remove</button></div>' +
        '<div class="note">' + (h.periodDays ? h.periodDays + '-day period' : 'period not ended') + (h.length ? ' · ' + h.length + '-day cycle' : ' · current') + '</div></div>').join('') +
      (ci.estimated ? '<div class="row"><label class="note" for="cycleLen" style="align-self:center;margin:0">Usual cycle length:</label><input id="cycleLen" type="number" min="21" max="40" placeholder="28" value="' + (pv(store, 'cycleLen', '') || '') + '" style="width:80px"> <span class="note" style="align-self:center;margin:0">days (used until you log a second start)</span></div>' : '<p class="note">Cycle length is the average of your logged cycles.</p>') + '</div>';
  }
  return '<div class="panel cyc">' +
    '<div class="cycrow"><span>Day <b>' + ci.day + '</b> of ~' + L + ' · <b>' + ci.phase + '</b></span><span class="muted">Next period ~' + prettyDate(ci.nextStart) + '</span></div>' +
    '<div class="cstrip" role="img" aria-label="Cycle day ' + ci.day + ' of about ' + L + ', ' + ci.phase + '">' + strip + '</div>' +
    '<div class="clegend">' + CYCLE_LEGEND.map(([c, l]) => '<span class="li"><span class="cd ' + c + '"></span>' + l + '</span>').join('') + '</div>' +
    msg + btns +
    '<button class="linkbtn" data-action="cycdetails" style="margin-top:8px">' + (cycDetails ? 'Hide history' : 'History &amp; settings') + '</button>' + details + '</div>';
}

function undoButton() {
  return undoStack().length ? '<div class="undorow"><button class="btn sm red" data-action="undo">Undo last change</button></div>' : '';
}
function renderTraining() {
  const prog = getProgram(store);
  const week = pv(store, 'week', 1);
  if (!trainDay || !prog.DAY_ORDER.includes(trainDay)) {
    const saved = local().trainDay;
    trainDay = prog.DAY_ORDER.includes(dayName(today)) ? dayName(today) : (prog.DAY_ORDER.includes(saved) ? saved : prog.DAY_ORDER[0]);
  }
  const day = prog.DAYS[trainDay];
  const onToday = trainDay === dayName(today);
  const rep = onToday ? replacementOf(store, today) : null;
  const bw = blockWeek(week);
  const deload = prog.generated ? bw === 5 : (prog.imported ? false : week % 5 === 0);
  const low = isLowDay(store, week, trainDay);
  const ci = cycleInfo(store, today);
  const used = skipsUsed(store, week, day);

  let html = section('cycle', 'Cycle tracking', cycleHtml(ci)) + cardioPanel() + '<div class="panel"><h1>Weekly Split</h1>' +
    '<div class="weekrow">Week <b>' + week + '</b> <button class="btn sm" data-action="week" data-d="-1" aria-label="Previous week">−</button> <button class="btn sm" data-action="week" data-d="1" aria-label="Next week">+</button></div>' +
    (prog.generated ? '<p class="note">Block week ' + bw + ' of 5 · ' + (bw === 5 ? 'deload' : bw === 4 ? 'peak week: hardest effort' : 'building: sets and effort rise each week') + '</p>' : '') +
    '<div class="tabs">' + prog.DAY_ORDER.map(d => '<button class="tab' + (d === trainDay ? ' on' : '') + '" data-action="tday" data-d="' + d + '">' + d + '</button>').join('') + '</div>' +
    (deload ? '<div class="deload">Deload week. Take about half the sets, stay around RIR 4–5, and do not test maxes.</div>' : '') +
    '<div class="dayname">' + trainDay + ': ' + esc(day.title) + '</div><div class="dayhint">' + esc(rirInText(day.hint)) + '</div>' +
    '<div class="daytools"><button class="btn sm' + (low ? ' on' : '') + '" data-action="low" aria-pressed="' + low + '">' + (low ? '✓ Low-recovery day' : 'Low-recovery day') + '</button>' +
    infoBtn('low') + '</div>' + infoBox('low', 'Slept badly or still sore? Cuts every exercise to about 2/3 of the sets. The session still counts.') +
    (rep ? '' : (onToday ? replacementControls() : '')) +
    '<p class="note">Skips used today: ' + used + ' / ' + MAX_SKIPS + '</p>' + undoButton();

  if (rep) html += '<div class="restbox on"><b>Training replaced today:</b> ' + esc(rep.activity) + (rep.note ? ' (' + esc(rep.note) + ')' : '') +
    '. Work out is complete for +' + REPLACEMENT_XP + ' XP. Sets logged earlier today stay in your history. <button class="btn sm" data-action="unreplace">Cancel replacement</button></div>';

  (rep ? [] : day.ex).forEach((e, idx) => {
    const nSets = plannedSets(store, e, week, trainDay), rpe = rpeFor(e, week);
    const skipped = isSkipped(store, week, e.id);
    const pr = !!e.lift && isPrAttempt(store, week, e.id);
    const last = lastSetFor(e);
    const sugNow = (e.lift || e.sug) && !skipped ? suggestedLoad(e, week) : null;
    const loadLine = (e.lift || e.sug) ? (sugNow ? '<div class="exm">Suggested load: ' + sugNow + ' lb</div>' : '<div class="exm">No load yet. Log a set or add a PR in Profile.</div>') : '';
    let lastHtml = '';
    if (last && !skipped) {
      const hit = upper(e.reps) && last.reps >= upper(e.reps) && last.rpe <= 8 && e.lift;
      lastHtml = '<div class="last">Last: <b>' + setSummary(last, isTimedEx(e), e.unit) + '</b>' + effortTag(last.rpe) +
        (hit ? ' <span class="hint">&rarr; top of range at RIR 2 or more. Add 5 lb next time.</span>' : '') + '</div>';
    }
    const skippable = canSkip(day, e);
    const base = e.baseSets || e.sets;
    let tools = '<div class="tools">' +
      '<span class="setctl">Sets <button class="btn xs" data-action="setadj" data-ex="' + e.id + '" data-d="-1"' + (e.sets <= 1 ? ' disabled' : '') + ' aria-label="Remove a set">−</button> <b>' + e.sets + '</b> <button class="btn xs" data-action="setadj" data-ex="' + e.id + '" data-d="1"' + (e.sets >= base + 3 ? ' disabled' : '') + ' aria-label="Add a set">+</button></span>' +
      '<button class="btn xs" data-action="swapopen" data-ex="' + e.id + '">' + (swapOpen === e.id ? 'Close' : 'Swap') + '</button>' +
      '<button class="btn xs" data-action="track" data-ex="' + e.id + '">' + (e.track === 'time' ? 'Log by reps' : 'Log by time') + '</button>' +
      (e.track === 'time' ? '<button class="btn xs" data-action="unit" data-ex="' + e.id + '">' + (e.unit === 'min' ? 'Use seconds' : 'Use minutes') + '</button>' : '') +
      (skipped ? '<button class="btn xs" data-action="unskip" data-ex="' + e.id + '">Unskip</button>'
        : (skippable ? '<button class="btn xs" data-action="skip" data-ex="' + e.id + '"' + (used >= MAX_SKIPS ? ' disabled title="2 skips used"' : '') + '>Skip today</button>' : '<span class="tag">main lift: no skip</span>')) +
      (e.lift ? '<button class="btn xs' + (pr ? ' on' : '') + '" data-action="pr" data-ex="' + e.id + '">' + (pr ? '✓ PR attempt' : 'Go for a PR') + '</button>' : '') +
      '</div>';
    if (swapOpen === e.id) {
      const opts = LIBRARY.filter(x => x.pat && x.pat === e.pat && x.id !== e.lib && x.name.toLowerCase() !== e.name.toLowerCase() && x.eq.every(q => prog.has.includes(q))).sort((a, b) => a.d - b.d);
      tools += '<div class="swaplist"><p class="note">Swap for the rest of your plan (logged sets stay in your history):</p>' +
        (opts.length ? opts.map(o => '<button class="opt sm" data-action="swapto" data-ex="' + e.id + '" data-lib="' + o.id + '">' + esc(o.name) + '</button>').join('') : '<p class="note">No alternatives for this one with your equipment.</p>') +
        (e.swappedFrom ? '<button class="opt sm" data-action="swapto" data-ex="' + e.id + '" data-lib="">Back to original: ' + esc(e.swappedFrom) + '</button>' : '') + '</div>';
    }
    let rows = '';
    if (skipped) rows = '<p class="note skipnote">Skipped today. Doesn\'t block the session clear.</p>';
    else {
      for (let i = 0; i < nSets; i++) rows += potionEffects(store).breaks.has(String(week) + '|' + e.id + '|' + i) ? '<div class="set done"><span>Set ' + (i + 1) + '</span><span>Removed by a Set Break potion</span></div>' : setRow(e, week, i, 'Set ' + (i + 1));
      if (pr) {
        const best = bestE1RM(e.lift);
        rows += '<div class="prbox"><b>PR attempt.</b> Warm up, then work up to one heavy single.' +
          (best ? ' Your best estimated max is <b>' + Math.round(best) + ' lb</b>. A single at <b>' + round5(best + 5) + ' lb</b> or more is a new PR.' : ' Log it and it becomes your baseline.') +
          (ci.on && ci.noMax ? '<div class="cycwarn">Your cycle window says no max effort until ' + prettyDate(ci.heavyFrom) + '. Your call.</div>' : '') +
          setRow(e, week, 'pr', 'PR') + '</div>';
      }
    }
    const heavyNote = (ci.on && ci.noMax && e.lift && !skipped && !pr) ? '<div class="cycnote">Cycle window: keep the top set at RIR 2 or more today.</div>' : '';
    html += '<div class="ex' + (skipped ? ' skipped' : '') + '"><div class="exh"><span class="exn">' + esc(rirInText(e.name)) + '</span><span class="tgt">' + nSets + ' × ' + esc(e.reps) + (rpe ? ' @ RIR ' + rirText(rpe) : '') + '</span></div>' +
      (e.swappedFrom ? '<div class="exm">Swapped from ' + esc(e.swappedFrom) + '</div>' : '') +
      loadLine +
      (e.m ? '<div class="exm">' + esc(prog.NAMES[e.m] || e.m) + (e.focus ? ' · focus' : '') + (e.bw ? ' · bodyweight' : '') + '</div>' : '') +
      tools + heavyNote + lastHtml + rows + '</div>';
  });
  html += '<p class="note">+' + RULES.SET_XP + ' XP per set · +' + RULES.SESSION_XP + ' XP for a full session · +' + RULES.PR_XP + ' XP for a new PR</p></div>';

  const statsAt = html.length;
  const lifts = Object.keys(LIFTS).filter(l => Object.values(prog.EX).some(e => e.lift === l) || bestE1RM(l) > 0);
  if (lifts.length) {
    html += '<div class="panel"><h1>Big Three (estimated 1RM)</h1><p class="note">Epley: weight × (1 + reps / 30). Best logged set, all weeks.</p>' +
      lifts.map(l => { const v = bestE1RM(l); return '<div class="prow"><span>' + LIFTS[l] + '</span><span>' + (v ? '<b>' + Math.round(v) + ' lb</b> <span class="muted">est. 1RM</span>' : '<span class="muted">no sets logged</span>') + '</span></div>'; }).join('') + '</div>';
  }

  const counts = {};
  liveSets(store).forEach(s => { if (s.week !== week || s.i === 'pr') return; const e = prog.EX[s.ex]; const m = s.lib ? (LIBRARY.find(x => x.id === s.lib) || {}).m : e && e.m; if (m) counts[m] = (counts[m] || 0) + 1; });
  html += '<div class="panel"><h1>Weekly Volume (hard sets per muscle)</h1>' + (prog.generated ? '<p class="note">Ranges are minimum effective to maximum recoverable sets per week (Renaissance Periodization).</p>' : '') + Object.keys(prog.TARGETS).map(m => {
    const [lo, hi] = prog.TARGETS[m]; const c = counts[m] || 0;
    return '<div class="vrow"><div class="vhead"><span>' + esc(prog.NAMES[m] || m) + '</span><span>' + c + ' / ' + lo + '–' + hi + ' sets</span></div><div class="vbar"><div class="vfill' + (c >= lo ? ' ok' : '') + '" style="width:' + Math.min(100, c / hi * 100) + '%"></div></div></div>';
  }).join('') + '</div>';

  html = html.slice(0, statsAt) + section('stats', 'Training statistics', html.slice(statsAt));

  // keep numbers typed into unlogged sets when the screen redraws (not after Log, Edit or Undo, which set the boxes themselves)
  const typed = {};
  if (!skipTyped) document.querySelectorAll('#view .set[data-ex] input').forEach(inp => { if (inp.value) typed[inp.closest('.set').dataset.ex + '|' + inp.closest('.set').dataset.i + '|' + inp.name] = inp.value; });
  skipTyped = false;
  $('view').innerHTML = html;
  document.querySelectorAll('#view .set[data-ex] input').forEach(inp => {
    const k = inp.closest('.set').dataset.ex + '|' + inp.closest('.set').dataset.i + '|' + inp.name;
    if (typed[k]) inp.value = typed[k];
  });
}
// Collapsible block. The open or closed state is a synced profile field, so every device matches.
// Training Replacement controls for today's session: a button, then the activity picker when open.
function replacementControls() {
  const btn = '<div class="daytools"><button class="btn sm" data-action="replace-open" aria-expanded="' + replaceOpen + '">Training Replacement</button>' + infoBtn('replace') + '</div>' +
    infoBox('replace', 'Climbing, hiking, snowboarding, paddling or camping instead of today\'s session. It must be a full-day, physically demanding activity away from gym equipment. It completes Work out for +' + REPLACEMENT_XP + ' XP, grays out today\'s session, and is free and unlimited. Sets, PRs and weekly targets are not affected.');
  if (!replaceOpen) return btn;
  return btn + '<div class="swaplist">' +
    REPLACEMENT_ACTIVITIES.filter(a => a !== 'Other').map(a => '<button class="opt sm" data-action="replace-pick" data-act="' + esc(a) + '">' + esc(a) + '</button>').join('') +
    '<div class="row"><input id="replaceOther" type="text" maxlength="60" placeholder="Other: what did you do?" aria-label="Other activity"><button class="btn sm" data-action="replace-other">Log other</button></div>' +
    '<button class="btn sm" data-action="replace-open">Cancel</button></div>';
}
// (i) button and the explanation it opens. Only one explanation is open at a time.
function infoBtn(key) {
  return '<button class="info" data-action="info" data-key="' + key + '" aria-expanded="' + (openInfo === key) + '" aria-label="About this">i</button>';
}
function infoBox(key, text) {
  return openInfo === key ? '<div class="infobox">' + esc(text) + '</div>' : '';
}
function section(key, title, inner) {
  const collapsed = !!pv(store, 'fold_' + key, false);
  return '<div class="sect"><button class="sechead" data-action="fold" data-key="' + key + '" aria-expanded="' + !collapsed + '">' +
    '<span class="chev">' + (collapsed ? '▸' : '▾') + '</span> ' + esc(title) + '</button>' + (collapsed ? '' : inner) + '</div>';
}
function cardioPanel() {
  const c = game.stats.cardioToday;
  return '<div class="panel cardio"><h1>Cardio · Vitality</h1>' +
    '<p class="note">Enter the day\'s total. Each minute adds to VIT, and hard sessions count more. 0 clears the day.</p>' +
    (c ? '<p class="note">Logged today: <b>' + c.min + ' min</b> · ' + (c.hard ? 'hard' : 'easy') + '</p>' : '') +
    '<div class="row cardiorow"><input id="cardioMin" type="number" inputmode="numeric" min="0" max="300" placeholder="minutes" aria-label="Cardio minutes">' +
    '<label class="note cardiohard"><input type="checkbox" id="cardioHard"> Hard</label><button class="btn sm" data-action="cardio">Log cardio</button></div></div>';
}
// Set rows. A logged set can be edited in place. Undo reverses only the latest set action (log or edit).
function setRow(e, week, i, label) {
  const s = setAt(store, week, e.id, i);            // logged set (counts toward XP)
  const draft = rawSetAt(store, week, e.id, i);     // a set reopened by Undo
  const cur = s || (draft && draft.open ? draft : null);   // what the boxes show
  const timed = isTimedEx(e);
  const at = 'data-ex="' + e.id + '" data-i="' + i + '"';
  if (s && !isEditing(week, e.id, i)) {
    return '<div class="set done"><span>' + label + '</span><span>' + setSummary(s, timed, e.unit) + effortTag(s.rpe) + '</span>' +
      '<span class="rowtools"><button class="btn sm" data-action="editset" ' + at + '>Edit</button></span></div>';
  }
  const rir = cur && cur.rpe > 0 ? rirOf(cur.rpe) : '';
  const running = !!timer && timer.ex === e.id && timer.i === String(i);
  const rirBox = '<input name="rpe" type="number" inputmode="decimal" placeholder="RIR" value="' + rir + '" step="0.5" min="0" max="10" aria-label="Reps in reserve (optional), ' + label + '">';
  if (timed) {
    const unit = e.unit || 'sec';
    const tools = s
      ? '<button class="btn sm" data-action="saveedit" ' + at + '>Save</button><button class="btn sm" data-action="canceledit">Cancel</button>'
      : '<button class="btn sm" data-action="timer" data-unit="' + unit + '" data-timer="' + e.id + '|' + i + '" ' + at + '>' + (running ? '■ ' + mmss(Date.now() - timer.t0) : '▶ Timer') + '</button>' +
        '<button class="btn sm" data-action="log">Log</button>';
    return '<div class="set timed" ' + at + '><span class="lab">' + label + '</span>' +
      (unit === 'min'
        ? '<input name="secs" type="text" inputmode="numeric" placeholder="m:ss" value="' + (cur ? timeInBox(cur, unit) : '') + '" aria-label="Time, minutes and seconds, ' + label + '">'
        : '<input name="secs" type="number" inputmode="decimal" placeholder="sec" value="' + (cur ? timeInBox(cur, unit) : '') + '" aria-label="Seconds, ' + label + '">') +
      rirBox + '<span class="rowtools">' + tools + '</span></div>';
  }
  const tools = s
    ? '<button class="btn sm" data-action="saveedit" ' + at + '>Save</button><button class="btn sm" data-action="canceledit">Cancel</button>'
    : '<button class="btn sm" data-action="log">Log</button>';
  return '<div class="set" ' + at + '><span class="lab">' + label + '</span>' +
    '<input name="wt" type="number" inputmode="decimal" placeholder="' + (e.bw ? '+lb' : (suggestedLoad(e, week) || 'lb')) + '" value="' + (cur && cur.wt > 0 ? cur.wt : '') + '" aria-label="' + (e.bw ? 'Added weight (optional)' : 'Weight') + ', ' + label + '">' +
    '<input name="reps" type="number" inputmode="numeric" placeholder="reps" value="' + (cur && cur.reps ? cur.reps : '') + '" aria-label="Reps, ' + label + '">' +
    rirBox + '<span class="rowtools">' + tools + '</span></div>';
}

// Timed exercises log sets of seconds (track 'time', set in program.js). Older sets logged as reps keep their reps.
const isTimedEx = e => !!e && e.track === 'time';
const secsOf = s => (s.secs != null ? s.secs : s.reps);
const mmss = ms => { const s = Math.floor(ms / 1000); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const setSummary = (s, timed, unit) => (timed ? (unit === 'min' ? mmss(secsOf(s) * 1000) : secsOf(s) + ' sec') : (s.wt > 0 ? s.wt + ' × ' : 'BW × ') + s.reps);
// The seconds box shows minutes for exercises logged in minutes.
const timeInBox = (s, unit) => { const n = secsOf(s); if (!n) return ''; return unit === 'min' ? mmss(n * 1000) : n; };
// Reads a time typed in minutes mode: 1:30, 130 (last two digits are seconds), 90 (seconds), or 1.5 (decimal minutes).
const parseClock = str => {
  const t = String(str || '').trim();
  if (!t) return null;
  let total;
  if (t.includes('.')) total = parseFloat(t) * 60;
  else if (t.includes(':')) { const [a, b = '0'] = t.split(':'); total = (+a) * 60 + (+b); }
  else { const d = t.replace(/\D/g, ''); total = d.length <= 2 ? +d : (+d.slice(0, -2)) * 60 + (+d.slice(-2)); }
  total = Math.round(total);
  return isFinite(total) && total > 0 ? total : null;
};
const isEditing = (week, exId, i) => !!editing && editing.week === +week && editing.ex === exId && String(editing.i) === String(i);

// Stopwatch for timed sets. Uses the clock, so it stays right when the phone sleeps.
function tickTimer() {
  if (!timer) return;
  const btn = document.querySelector('[data-timer="' + timer.ex + '|' + timer.i + '"]');
  if (btn) btn.textContent = '■ ' + mmss(Date.now() - timer.t0);
}
function startTimer(exId, i, unit) {
  stopTimer();
  timer = { ex: exId, i: String(i), t0: Date.now(), unit: unit || 'sec' };
  timerIv = setInterval(tickTimer, 250);
}
// Stops the stopwatch and puts the elapsed time (in the exercise's unit) in that row's box. Logging stays a separate tap.
function stopTimer() {
  if (!timer) return;
  clearInterval(timerIv); timerIv = null;
  const box = document.querySelector('.set[data-ex="' + timer.ex + '"][data-i="' + timer.i + '"] [name=secs]');
  if (box) box.value = timer.unit === 'min' ? mmss(Math.max(1000, Date.now() - timer.t0)) : Math.max(1, Math.round((Date.now() - timer.t0) / 1000));
  timer = null;
}

// Undo history: one entry per step. Each step takes back one field of a set, in this order:
// RIR, then time or reps, then weight. A step that leaves a set partly filled reopens it as a draft.
const UNDO_FIELDS = ['rpe', 'secs', 'reps', 'wt'];
const undoStack = () => local().undoStack || [];
const fieldVal = x => (x == null ? 0 : +x);
function recordAndCommit(week, exId, i, leaf) {
  const path = ['weeks', String(week), 'sets', exId + '|' + i];
  if (timer && timer.ex === exId && timer.i === String(i)) stopTimer();
  const cur = getAt(store, path);
  const before = cur && !cur.del ? cur : null;
  // Walk back from the new values, one changed field at a time, to the values before.
  const steps = [];
  let st = { ...leaf };
  UNDO_FIELDS.forEach(f => {
    if (fieldVal(leaf[f]) !== fieldVal(before && before[f])) { st = { ...st, [f]: before ? before[f] : null }; steps.push(st); }
  });
  // Every step but the last is an open draft; the last step is what was there before.
  const seq = steps.slice(0, -1).map(x => ({ ...x, open: true })).concat([before ? { ...before } : null]);
  const hist = undoStack().slice();
  for (let k = seq.length - 1; k >= 0; k--) hist.push({ week: +week, ex: exId, i: String(i), state: seq[k] });
  setLocal({ undoStack: hist.slice(-60) });
  editing = null;
  skipTyped = true;
  commit(path, leaf);
}

function authBox() {
  return '<div class="authbox"><button class="btn primary" data-action="signin">Sign in with Google</button>' +
    '<button class="linkbtn" data-action="emailtoggle">' + (emailOpen ? 'Hide email sign-in' : 'Use email instead') + '</button>' +
    (emailOpen ? '<div class="emailform"><label class="note" for="authEmail">Email</label><input id="authEmail" name="email" type="email" autocomplete="email">' +
      '<label class="note" for="authPw">Password</label><input id="authPw" name="password" type="password" autocomplete="current-password" minlength="6">' +
      '<div class="row"><button class="btn primary" data-action="emailsignin">Sign in</button><button class="btn" data-action="emailsignup">Create account</button></div>' +
      '<button class="linkbtn" data-action="emailreset">Forgot password?</button></div>' : '') +
    '<p class="note err authmsg" role="status"></p></div>';
}
function authMsg(text, ok) { document.querySelectorAll('.authmsg').forEach(el => { el.textContent = text; el.classList.toggle('ok', !!ok); }); }
async function runAuth(fn, okText) {
  if (!sync) { authMsg('Sync is still loading. Try again in a moment.'); return; }
  authMsg('');
  try { await fn(); track('auth_ok', {}); if (okText) authMsg(okText, true); }
  catch (err) {
    const code = (err && err.code) || '';
    track('auth_fail', { code: code.replace('auth/', '') || 'unknown' });
    const m = {
      'auth/operation-not-allowed': 'Email sign-in isn\'t switched on yet (Firebase setting).',
      'auth/invalid-credential': 'Email or password is wrong.', 'auth/wrong-password': 'Email or password is wrong.', 'auth/user-not-found': 'No account with that email. Tap Create account.',
      'auth/email-already-in-use': 'That email already has an account. Tap Sign in.', 'auth/weak-password': 'Password needs at least 6 characters.',
      'auth/invalid-email': 'That email doesn\'t look right.', 'auth/popup-closed-by-user': 'The sign-in window was closed.', 'auth/popup-blocked': 'The browser blocked the sign-in window. Allow pop-ups and try again.',
      'auth/network-request-failed': 'No connection. Try again when you\'re online.'
    }[code];
    authMsg(m || ('Sign-in did not finish: ' + (code.replace('auth/', '') || err.message || err)));
  }
}

function renderProfile() {
  const ch = CHARACTERS.find(c => c.id === pv(store, 'character', null));
  const prog = getProgram(store);
  const st = prog.settings;
  let acct;
  if (syncUser) acct = '<p>Signed in as <b>' + esc(syncUser.email) + '</b>. Progress syncs across every device signed in to this account.</p><button class="btn" data-action="signout">Sign out</button>';
  else if (syncState === 'unavailable') acct = '<p class="note">Sync could not load. Check your connection and reopen the app.</p>';
  else acct = '<p class="note">Signed out: progress is saved on this device only.</p>' + authBox();
  const ci = cycleInfo(store, today);
  const removed = prog.removed;
  $('view').innerHTML =
    '<div class="panel"><h1>Hunter</h1><div class="prof">' + (ch ? characterArt(ch, 96) : '') +
      '<div><label class="note" for="nameInput">Hunter name</label><input id="nameInput" maxlength="20" value="' + esc(pv(store, 'name', '')) + '"><br>' +
      '<button class="btn sm" data-action="register" style="margin-top:8px">Change character</button></div></div></div>' +
    section('rules', 'How the System works', '<div class="panel rules">' +
      '<p class="note"><b>XP.</b> Each quest awards its XP once checked. Clearing every daily quest adds +' + RULES.BONUS_XP + ' XP. Training adds +' + RULES.SET_XP + ' per set, +' + RULES.SESSION_XP + ' per cleared session and +' + RULES.PR_XP + ' per PR.</p>' +
      '<p class="note"><b>Streak.</b> Every ' + RULES.STREAK_EVERY + ' cleared days in a row adds +' + RULES.STREAK_BONUS + ' XP.</p>' +
      '<p class="note"><b>Missed weekday.</b> −' + RULES.MISSED_XP + ' XP, −' + RULES.HP_MISSED + ' HP, your streak resets, and a penalty quest appears. Weekends are automatic rest days.</p>' +
      '<p class="note"><b>Rest days.</b> One weekday rest day per week is free. Each extra costs −' + RULES.EXTRA_REST_XP + ' XP. A rest day excuses every quest and keeps your streak.</p>' +
      '<p class="note"><b>Strength.</b> Loaded sets, plus the Work out quest. <b>Agility.</b> Bodyweight and skill reps, plus push-ups and mobility. <b>Vitality.</b> Cardio minutes (2 a minute easy, 3 hard), plus steps and runs.</p>' +
      '<p class="note"><b>Quests.</b> Edit them from Your Plan. Changes start today; past days keep the quests you had. Each quest you remove costs −' + RULES.QUEST_CUT_XP + ' XP. Adding is free.</p>' +
      '<p class="note"><b>Attributes never award XP.</b> They level on their own track.</p>' +
      '<p class="note"><b>HP and fatigue.</b> HP is lost on a missed day and regained (+' + RULES.HP_CLEAR + ') on each cleared day. Health quests restore HP and lower fatigue.</p>' +
    '</div>') +
    '<div class="panel"><h1>Your Plan</h1><p class="note">' +
      (prog.generated && st ? 'Built from your answers: ' + esc(GOALS[st.goal].label) + ' · ' + esc((FOCUS[st.focus] || FOCUS.none).label) + ' · ' + esc(EQUIPMENT[st.equipment].label) + ' · ' + st.days + ' days/week · ' + esc(EXPERIENCE[st.experience].label) + '.'
        : prog.imported ? 'Your own program, ' + prog.DAY_ORDER.length + ' days a week.' : 'Your original program, ' + prog.DAY_ORDER.length + ' days a week.') +
      ' Logged history and XP stay when you change it.</p>' +
      '<div class="row"><button class="btn" data-action="editplan">Edit my plan</button><button class="btn" data-action="importplan">Paste or upload a program</button><button class="btn" data-action="editquests">Edit quests</button></div></div>' +
    '<div class="panel"><h1>Body &amp; PRs</h1><p class="note">Sets your suggested loads and protein target. Change any time.</p><div id="bodyEdit">' + bodyFormHtml(pv(store, 'body', null), getProgram(store).settings) + '</div><button class="btn" data-action="savebody">Save</button></div>' +
    '<div class="panel"><h1>Cycle Tracking</h1><p class="note">Track period start dates. The tracker lives at the top of the Training tab.</p>' +
      '<label class="switch"><input type="checkbox" id="cycleToggle"' + (ci.on ? ' checked' : '') + '> <span>' + (ci.on ? 'On' : 'Off') + '</span></label></div>' +
    (removed.length ? '<div class="panel"><h1>Removed Exercises</h1>' + removed.map(r => '<div class="prow"><span>' + esc(r.day) + ': ' + esc(r.name) + '</span><button class="btn sm" data-action="restore" data-ex="' + r.id + '">Restore</button></div>').join('') + '</div>' : '') +
    '<div class="panel"><h1>Account &amp; Sync</h1>' + acct + '<p class="note">The developer records basic usage (screens, buttons, sign-in and import results) to find confusing parts. Workout numbers, weights and names are never recorded.</p></div>' +
    (isOwner(syncUser) ? '<div class="panel"><h1>New Players</h1><p class="note">See exactly what a friend goes through the first time they open the app. Nothing is saved.</p><button class="btn" data-action="preview">Preview new-player setup</button></div>' : '') +
    '<div class="panel"><h1>Reminders</h1><p class="note">A heads-up at 11 PM if quests are still open, a penalty notice after a missed day, and urgent quests when they drop. On iPhone, add the app to your home screen first.</p><button class="btn" data-action="reminders">Turn on reminders</button></div>' +
    '<div class="panel"><h1>Backup</h1><p class="note">Your progress lives in the cloud once you sign in. A backup file is extra insurance: export one every month or so.</p>' +
      '<div class="row"><button class="btn" data-action="export">Export backup</button><label class="btn" for="importFile">Import backup</label><input type="file" id="importFile" accept="application/json" hidden></div></div>' +
    '<div class="panel"><h1>Danger Zone</h1><p class="note">Restart wipes your level, XP and streak. Training history and PRs are kept.</p><button class="btn red" data-action="restart">Restart from Level 1</button></div>' +
    '<p class="ver">SYSTEM v' + APP_VERSION + '</p>';
}

// ---------- loads, body numbers and PRs ----------
// Best estimate of a lift's 1RM: the better of logged sets and an entered PR.
function liftBase(lift) {
  const body = pv(store, 'body', null);
  return Math.max(bestE1RM(lift), prE1RM(body && body.prs && body.prs[lift]));
}
function suggestedLoad(e, week) {
  const lift = e.lift || e.sug;
  return lift ? suggestWeight(liftBase(lift), e.reps, rpeFor(e, week)) : null;
}
function questDesc(q) {
  if (q.id === 'protein') {
    const w = (pv(store, 'body', null) || {}).weightLb;
    if (w) return 'Target about ' + Math.round(w) + ' g: 1 g per lb of bodyweight.';
  }
  return q.desc || '';
}
// Change one exercise's plan without losing its other edits (swap, removed, set offset).
function editCommit(id, patch) {
  const cur = (store.profile.edits || {})[id] || {};
  commit(['profile', 'edits', id], { swap: cur.swap || null, removed: !!cur.removed, sets: cur.sets || 0, track: cur.track || null, unit: cur.unit || null, ...patch, at: Date.now() });
}
// PR fields depend on the plan. Lifts (weight, one rep) are stored in prs; bodyweight bests (one number) in reps.
const LIFT_KEYS = ['squat', 'bench', 'deadlift', 'wpull'], REP_KEYS = ['pushups', 'dips', 'pullups', 'pistol', 'muscleup', 'hspu'];
const LIFT_ROWS = [['squat', 'Squat', 'one rep, lb'], ['bench', 'Bench', 'one rep, lb'], ['deadlift', 'Deadlift', 'one rep, lb']];
const SKILL_ROWS = [
  ['pushups', 'Push-ups', 'best strict set'], ['dips', 'Dips', 'best strict set'], ['pullups', 'Pull-ups', 'best strict set'],
  ['pistol', 'Pistol squat', 'best set per leg, full depth'], ['muscleup', 'Muscle-up', 'best strict set'],
  ['hspu', 'Handstand push-up', 'best strict set, wall OK'], ['wpull', 'Weighted pull-up', 'added lb, one rep']
];
// Which PR rows a plan needs. Gym strength or hypertrophy plans get the lifts; calisthenics, bodyweight and mix plans get the skills.
function prGroups(settings) {
  if (!settings || (!settings.goal && !settings.equipment)) return { lifts: true, skills: true };
  return {
    lifts: settings.equipment !== 'none' && settings.goal !== 'calisthenics',
    skills: settings.goal === 'calisthenics' || settings.goal === 'mix' || settings.equipment === 'none'
  };
}
function bodyFormHtml(b, settings) {
  b = b || {};
  const prs = b.prs || {}, reps = b.reps || {};
  const g = prGroups(settings);
  const v = x => (x === null || x === undefined ? '' : esc(x));
  const wtRow = (k, label, hint) => { const p = prs[k] || {}; return '<div class="prline one"><span>' + label + ' <span class="muted">' + hint + '</span></span>' +
    '<input type="number" inputmode="decimal" data-body="' + k + '.wt" placeholder="lb" aria-label="' + label + ' PR" value="' + v(p.wt) + '"></div>'; };
  const nRow = (k, label, hint) => { const p = reps[k] || {}; return '<div class="prline one"><span>' + label + ' <span class="muted">' + hint + '</span></span>' +
    '<input type="number" inputmode="numeric" data-body="' + k + '.n" placeholder="number" aria-label="' + label + ' PR" value="' + v(p.n) + '"></div>'; };
  let html = '<div class="bodyform">' +
    '<div class="prline one"><span>Height (inches)</span><input type="number" inputmode="decimal" data-body="height.v" placeholder="66" aria-label="Height in inches" value="' + v(b.heightIn) + '"></div>' +
    '<div class="prline one"><span>Bodyweight (lb)</span><input type="number" inputmode="decimal" data-body="weight.v" placeholder="lb" aria-label="Bodyweight in pounds" value="' + v(b.weightLb) + '"></div>';
  if (g.lifts) html += '<p class="note">Your lift PRs. Leave blank if unknown.</p>' + LIFT_ROWS.map(r => wtRow(r[0], r[1], r[2])).join('');
  if (g.skills) html += '<p class="note">Your bodyweight PRs. Leave blank if unknown.</p>' + SKILL_ROWS.map(r => (r[0] === 'wpull' ? wtRow(r[0], r[1], r[2]) : nRow(r[0], r[1], r[2]))).join('');
  return html + '</div>';
}
// Reads the form. Rows that are not on screen keep their saved values, so a calisthenics plan never wipes lift PRs.
function readBody(root, prev) {
  const rec = {};
  if (root) root.querySelectorAll('[data-body]').forEach(inp => { const [k, f] = inp.dataset.body.split('.'); (rec[k] = rec[k] || {})[f] = inp.value.trim(); });
  const num = x => { const n = parseFloat(x); return n > 0 ? n : null; };
  const old = prev || {};
  const out = { heightIn: num((rec.height || {}).v), weightLb: num((rec.weight || {}).v), prs: { ...(old.prs || {}) }, reps: { ...(old.reps || {}) } };
  LIFT_KEYS.forEach(k => { if (!rec[k]) return; const wt = num(rec[k].wt); if (wt) out.prs[k] = { wt }; else delete out.prs[k]; });
  REP_KEYS.forEach(k => { if (!rec[k]) return; const n = num(rec[k].n); if (n) out.reps[k] = { n: Math.round(n) }; else delete out.reps[k]; });
  return out;
}

// ---------- welcome flow for new players ----------
function newWizard(preview) {
  regIndex = 0;
  return {
    preview, step: 0,
    d: { name: preview ? '' : pv(store, 'name', ''), character: CHARACTERS[0].id, goal: null, focus: null, equipment: null, pullupBar: false, days: null, experience: null, cycle: null,
      quests: new Set(QUEST_PRESETS.filter(q => q.on).map(q => q.id)), custom: [], body: {} }
  };
}
function wizSteps() {
  const s = ['welcome'];
  if (!wiz.preview && !syncUser) s.push('start');
  s.push('hunter', 'source');
  if (wiz.d.source === 'own') s.push('equipment', 'import');
  else s.push('goal', 'focus', 'equipment', 'days', 'experience');
  s.push('body', 'cycle', 'quests', 'plan');
  return s;
}
function wizSettings() {
  const d = wiz.d;
  return { goal: d.goal, focus: d.focus, equipment: d.equipment, days: d.days, experience: d.experience, pullupBar: d.equipment === 'none' && d.pullupBar };
}
function optCards(key, defs, cur) {
  return '<div class="opts">' + Object.keys(defs).map(k =>
    '<button class="opt' + (String(cur) === String(k) ? ' on' : '') + '" data-action="wizpick" data-k="' + key + '" data-v="' + k + '" aria-pressed="' + (String(cur) === String(k)) + '"><b>' + esc(defs[k].label) + '</b><span>' + esc(defs[k].desc) + '</span></button>').join('') + '</div>';
}
function renderWizard(o) {
  const steps = wizSteps();
  if (wiz.step >= steps.length) wiz.step = steps.length - 1;
  const step = steps[wiz.step];
  const d = wiz.d;
  const typedName = $('wizName') ? $('wizName').value : null;
  let body = '', canNext = true, nextLabel = 'Next';
  switch (step) {
    case 'welcome':
      body = '<h2 class="sysmsg">Welcome, Player.</h2><p class="note">Register your hunter to begin.</p>';
      nextLabel = 'Begin'; break;
    case 'start':
      body = '<h2 class="sysmsg">You have been chosen as a Player.</h2><p class="note">Sign in so your progress is saved and syncs to every device. Already a player? Signing in loads your progress.</p>' + authBox() +
        '<button class="linkbtn" data-action="wizskip" style="margin-top:12px">Continue without an account</button>';
      canNext = false; break;
    case 'hunter':
      body = '<h2 class="sysmsg">Register your hunter.</h2>' +
        '<div class="carousel" id="carousel">' + CHARACTERS.map((c, i) => '<div class="cslide" data-i="' + i + '">' + characterArt(c, 170) + '<div class="cname">' + esc(c.name) + '</div></div>').join('') + '</div>' +
        '<div class="dots">' + CHARACTERS.map((c, i) => '<button class="dot' + (i === regIndex ? ' on' : '') + '" data-action="regdot" data-i="' + i + '" aria-label="' + esc(c.name) + '"></button>').join('') + '</div>' +
        '<label class="note" for="wizName">Hunter name</label><input id="wizName" maxlength="20" value="' + esc(d.name) + '" placeholder="Your name">';
      break;
    case 'source': body = '<h2 class="sysmsg">How do you want your training plan?</h2>' +
      optCards('source', { build: { label: 'Build one for me', desc: 'Answer a few questions and the System builds an RP-based plan' }, own: { label: 'I have my own program', desc: 'Type it, paste it, or upload a PDF' } }, d.source);
      canNext = !!d.source; break;
    case 'import':
      body = '<h2 class="sysmsg">Add your program.</h2>' + importBody();
      canNext = false; break;
    case 'goal': body = '<h2 class="sysmsg">What do you want from training?</h2>' + optCards('goal', GOALS, d.goal); canNext = !!d.goal; break;
    case 'focus': body = '<h2 class="sysmsg">Any focus area?</h2>' + optCards('focus', FOCUS, d.focus); canNext = !!d.focus; break;
    case 'equipment':
      body = '<h2 class="sysmsg">Where do you train?</h2>' + optCards('equipment', EQUIPMENT, d.equipment) +
        (d.equipment === 'none' ? '<label class="switch"><input type="checkbox" id="wizBar"' + (d.pullupBar ? ' checked' : '') + '> <span>I have a pull-up bar</span></label>' : '');
      canNext = !!d.equipment; break;
    case 'days': body = '<h2 class="sysmsg">How many days a week?</h2>' + optCards('days', { 3: { label: '3 days', desc: 'Full body: Mon, Wed, Fri' }, 4: { label: '4 days', desc: 'Upper / lower: Mon, Tue, Thu, Fri' }, 5: { label: '5 days', desc: 'Upper, lower, push, pull, legs: Mon–Fri' } }, d.days); canNext = !!d.days; break;
    case 'experience': body = '<h2 class="sysmsg">Training experience?</h2>' + optCards('experience', EXPERIENCE, d.experience); canNext = !!d.experience; break;
    case 'body':
      body = '<h2 class="sysmsg">Your numbers.</h2><p class="note">Optional. The System uses these to suggest your starting loads and protein target. Leave out anything you do not know.</p><div id="wizBody">' + bodyFormHtml(d.body, { goal: d.goal, equipment: d.equipment }) + '</div>';
      break;
    case 'cycle': body = '<h2 class="sysmsg">Cycle-aware scheduling?</h2><p class="note">Optional. Log period start dates and the System flags the days to avoid max-effort lifting. You can change this later.</p>' +
      optCards('cycle', { on: { label: 'Turn it on', desc: 'Track my cycle' }, off: { label: 'No thanks', desc: 'Skip it' } }, d.cycle); canNext = !!d.cycle; break;
    case 'quests':
      body = '<h2 class="sysmsg">Choose your daily quests.</h2><p class="note">Clear them all each day for bonus XP. Miss a weekday and the System takes XP.</p><div class="chks">' +
        QUEST_PRESETS.map(q => '<label class="chk"><input type="checkbox" data-quest="' + q.id + '"' + (d.quests.has(q.id) ? ' checked' : '') + '> <span><b>' + esc(q.name) + '</b> <span class="xp">+' + q.xp + ' XP</span></span></label>').join('') +
        d.custom.map((c, i) => '<div class="chk"><span><b>' + esc(c) + '</b> <span class="xp">+30 XP</span></span><button class="btn xs red" data-action="wizdelquest" data-i="' + i + '">Remove</button></div>').join('') +
        '</div><div class="row"><input id="customQuest" maxlength="40" placeholder="Add your own quest"><button class="btn sm" data-action="wizaddquest">Add</button></div>';
      canNext = d.quests.size + d.custom.length > 0; break;
    case 'plan': {
      if (d.source === 'own') {
        if (!ed || ed.origin !== 'wizard') { body = '<p class="note">Go back and add your program first.</p>'; canNext = false; break; }
        body = '<h2 class="sysmsg">Check your program.</h2>' + editorBody();
        nextLabel = wiz.preview ? 'Exit preview' : 'Begin';
        break;
      }
      const plan = generatePlan(wizSettings());
      body = '<h2 class="sysmsg">Your training plan.</h2><p class="note">Built from your answers on Renaissance Periodization principles: sets and effort build for 4 weeks, then a deload week. Swap or skip exercises anytime.</p>' +
        plan.DAY_ORDER.map(dn => '<div class="planday"><b>' + dn + ' · ' + esc(plan.DAYS[dn].title) + '</b><ul>' + plan.DAYS[dn].ex.map(e => '<li>' + esc(e.name) + ' <span class="muted">' + e.sets + ' × ' + esc(e.reps) + '</span></li>').join('') + '</ul></div>').join('');
      nextLabel = wiz.preview ? 'Exit preview' : 'Begin';
      break;
    }
  }
  o.innerHTML = '<div class="modal wiz"><h1>[ System ]' + (wiz.preview ? ' · Preview' : '') + '</h1>' +
    '<div class="stepper" aria-label="Step ' + (wiz.step + 1) + ' of ' + steps.length + '">' + steps.map((s, i) => '<span class="' + (i < wiz.step ? 'done' : i === wiz.step ? 'on' : '') + '"></span>').join('') + '</div>' +
    body +
    '<p class="note err" id="wizMsg"></p>' +
    '<div class="row wiznav">' + (wiz.step > 0 ? '<button class="btn" data-action="wizback">Back</button>' : '') +
      (wiz.preview ? '<button class="btn" data-action="wizexit">Close</button>' : '') +
      (step !== 'start' ? '<button class="btn primary" data-action="' + (step === 'plan' ? 'wizfinish' : 'wiznext') + '"' + (canNext ? '' : ' disabled') + '>' + nextLabel + '</button>' : '') + '</div></div>';
  o.hidden = false;
  if (step === 'hunter') {
    if (typedName !== null) $('wizName').value = typedName;
    bindCarousel();
  }
}
function wizPick(k, v) { wiz.d[k] = k === 'days' ? +v : v; renderOverlay(); }

// ---------- program import + plan editor ----------
function importBody() {
  const st = imp || (imp = { text: (wiz && wiz.d.importText) || '', msg: '' });
  return '<p class="note">One day per heading, one exercise per line. Like this:</p>' +
    '<pre class="example">Mon - Upper\nBench press 4x6 @8\nPull-ups 3x8\n\nWed - Lower\nSquat 4x5\nRDL 3x8-10</pre>' +
    '<label class="note" for="impText">Type or paste your program</label>' +
    '<textarea id="impText" rows="9" placeholder="Paste from Notes, a doc or a spreadsheet">' + esc(st.text) + '</textarea>' +
    '<div class="row"><button class="btn primary" data-action="impread"' + (st.busy ? ' disabled' : '') + '>Read my program</button>' +
    '<label class="btn" for="impPdf">' + (st.busy ? 'Reading PDF…' : 'Upload a PDF') + '</label><input type="file" id="impPdf" accept="application/pdf" hidden></div>' +
    '<p class="note err" id="impMsg">' + esc(st.msg || '') + '</p>' +
    '<p class="note">PDFs work when they contain real text (exported from Docs, Word or an app). Scanned pages or photos can\'t be read; type those in instead.</p>';
}
function renderImport(o) {
  o.innerHTML = '<div class="modal wiz"><h1>[ Import a Program ]</h1>' + importBody() +
    '<div class="row wiznav"><button class="btn" data-action="impcancel">Cancel</button></div></div>';
  o.hidden = false;
}
function readImport(fromPdf) {
  const ta = $('impText');
  if (!fromPdf && ta) imp.text = ta.value;
  if (wiz) wiz.d.importText = imp.text;
  const r = parseProgram(imp.text, { equipment: wiz ? wiz.d.equipment : null });
  if (!r.plan.DAY_ORDER.length) { track('import_fail', {}); imp.msg = 'Couldn\'t find any exercises. Put one exercise per line, like "Squat 4x5".'; renderOverlay(); return; }
  let note = 'Read ' + r.plan.DAY_ORDER.length + ' day' + (r.plan.DAY_ORDER.length > 1 ? 's' : '') + ' and ' + Object.values(r.plan.DAYS).reduce((a, d) => a + d.ex.length, 0) + ' exercises. Check everything below.';
  if (r.guessed) note += ' ' + r.guessed + ' had no sets × reps, so they\'re set to 3 × 8-12: fix them if needed.';
  if (r.skipped.length) note += ' Skipped lines: ' + r.skipped.slice(0, 5).map(x => '"' + x.slice(0, 30) + '"').join(', ') + (r.skipped.length > 5 ? '…' : '') + '.';
  track('import_ok', { days: r.plan.DAY_ORDER.length, from: wiz ? 'wizard' : 'profile' });
  ed = { plan: r.plan, origin: wiz ? 'wizard' : 'profile', note };
  imp = null;
  if (wiz) { wiz.step = wizSteps().indexOf('cycle'); }
  renderOverlay();
}
async function readPdf(file) {
  imp.text = $('impText') ? $('impText').value : imp.text;
  imp.busy = true; imp.msg = ''; renderOverlay();
  try {
    const text = await pdfToText(file);
    imp.busy = false;
    if (!text.replace(/\s/g, '').length) { imp.msg = 'This PDF has no readable text (probably a scan or photo). Type the program in instead.'; renderOverlay(); return; }
    imp.text = text.trim();
    readImport(true);
  } catch (err) {
    console.warn('[SYSTEM] pdf', err);
    imp.busy = false; imp.msg = 'Couldn\'t read that PDF. Paste or type the program instead.'; renderOverlay();
  }
}
function planFromProgram() {
  // start the editor from whatever plan is active now (swaps included), keeping exercise ids so history still links up
  const prog = getProgram(store);
  const plan = { DAY_ORDER: prog.DAY_ORDER.slice(), DAYS: {}, targets: {}, imported: true, settings: { source: 'edit', equipment: (prog.settings && prog.settings.equipment) || 'home' } };
  prog.DAY_ORDER.forEach(d => {
    const day = prog.DAYS[d];
    plan.DAYS[d] = { title: day.title, hint: day.hint, ex: day.ex.map(e => {
      const x = { id: e.id, name: e.name, sets: e.prog ? e.sets : e.sets, reps: e.reps, rpe: e.rpe, m: e.m, t: e.t || 'c' };
      ['lib', 'pat', 'bw', 'lift', 'sug'].forEach(k => { if (e[k] !== undefined) x[k] = e[k]; });
      x._orig = e.name;
      return x;
    }) };
  });
  return plan;
}
function editorBody() {
  const p = ed.plan;
  return (ed.note ? '<p class="note ok">' + esc(ed.note) + '</p>' : '') +
    '<p class="note">Changes apply from today. Logged sets and XP stay.</p>' +
    p.DAY_ORDER.map((dn, di) => {
      const day = p.DAYS[dn];
      return '<div class="edday"><div class="edhead">' +
        '<select data-ed="day" data-d="' + di + '" aria-label="Day of the week">' + ALL_DAYS.map(x => '<option' + (x === dn ? ' selected' : '') + '>' + x + '</option>').join('') + '</select>' +
        '<input data-ed="title" data-d="' + di + '" value="' + esc(day.title) + '" aria-label="Day name" placeholder="Day name">' +
        '<button class="btn xs red" data-action="edrmday" data-d="' + di + '" aria-label="Remove ' + dn + '">✕</button></div>' +
        day.ex.map((e, ei) => '<div class="edex' + (e.guessed ? ' guessed' : '') + '">' +
          '<input class="edname" data-ed="name" data-d="' + di + '" data-e="' + ei + '" value="' + esc(e.name) + '" aria-label="Exercise">' +
          '<div class="ednums"><input data-ed="sets" data-d="' + di + '" data-e="' + ei + '" type="number" min="1" max="12" value="' + e.sets + '" aria-label="Sets"><span>×</span>' +
          '<input data-ed="reps" data-d="' + di + '" data-e="' + ei + '" value="' + esc(e.reps) + '" aria-label="Reps"><span>@</span>' +
          '<input data-ed="rpe" data-d="' + di + '" data-e="' + ei + '" value="' + esc(rirText(e.rpe)) + '" aria-label="RIR">' +
          '<button class="btn xs" data-action="edup" data-d="' + di + '" data-e="' + ei + '" aria-label="Move up"' + (ei ? '' : ' disabled') + '>↑</button>' +
          '<button class="btn xs red" data-action="edrmex" data-d="' + di + '" data-e="' + ei + '" aria-label="Remove exercise">✕</button></div></div>').join('') +
        '<button class="btn xs" data-action="edaddex" data-d="' + di + '">+ Add exercise</button></div>';
    }).join('') +
    (p.DAY_ORDER.length < 7 ? '<button class="btn sm" data-action="edaddday">+ Add a day</button>' : '') +
    '<p class="note err" id="edMsg"></p>';
}
function renderQuestEditor(o) {
  const ids = qed.list.map(q => q.id);
  const cut = qed.base.filter(id => !ids.includes(id)).length;
  const addable = QUEST_PRESETS.filter(p => !ids.includes(p.id));
  const row = q => '<div class="prow"><span><b>' + esc(q.name) + '</b> <span class="xp">+' + q.xp + ' XP</span><br><span class="muted">' + esc(q.desc || '') + '</span></span>' +
    (MANDATORY_QUESTS.includes(q.id) ? '<span class="muted">always on</span>' : '<button class="btn xs red" data-action="qrm" data-id="' + esc(q.id) + '">Remove</button>') + '</div>';
  o.innerHTML = '<div class="modal wiz edmodal"><h1>[ Quests ]</h1>' +
    '<p class="note">Changes start today; past days keep the quests you had. Each quest you remove costs −' + RULES.QUEST_CUT_XP + ' XP. Adding is free. Protein, creatine and water stay on.</p>' +
    qed.list.map(row).join('') +
    (addable.length ? '<h2 class="sysmsg">Add a quest</h2><div class="row">' + addable.map(p => '<button class="btn xs" data-action="qadd" data-id="' + esc(p.id) + '">+ ' + esc(p.name) + ' · ' + p.xp + ' XP</button>').join('') + '</div>' : '') +
    '<h2 class="sysmsg">Your own quest</h2><div class="row"><input id="qName" maxlength="40" placeholder="Quest name" style="flex:1"><input id="qXp" type="number" inputmode="numeric" min="5" max="150" value="30" style="width:70px" aria-label="XP"><button class="btn sm" data-action="qaddcustom">Add</button></div>' +
    '<p class="note">' + (cut ? 'Saving removes ' + cut + ' quest' + (cut > 1 ? 's' : '') + ': −' + (cut * RULES.QUEST_CUT_XP) + ' XP.' : 'No quests removed.') + '</p>' +
    '<p class="note err" id="qMsg"></p>' +
    '<div class="row wiznav"><button class="btn" data-action="qcancel">Cancel</button><button class="btn primary" data-action="qsave">Save quests</button></div></div>';
  o.hidden = false;
}
function qMsg(m) { const el = $('qMsg'); if (el) el.textContent = m; }
function saveQuests() {
  const ids = qed.list.map(q => q.id);
  if (!ids.length) { qMsg('Keep at least one quest.'); return; }
  const cut = qed.base.filter(id => !ids.includes(id)).length;   // net removals: add-then-remove costs nothing
  const at = Date.now();
  const prev = (store.days[today] && store.days[today].questCuts && store.days[today].questCuts.n) || 0;
  const writes = [[['days', today, 'quests'], { list: qed.list.map(q => ({ ...q })), at }]];
  if (cut) writes.push([['days', today, 'questCuts'], { n: prev + cut, at }]);
  commitMany(writes);
  qed = null; renderOverlay();
}
function renderEditor(o) {
  o.innerHTML = '<div class="modal wiz edmodal"><h1>[ Your Plan ]</h1>' + editorBody() +
    '<div class="row wiznav"><button class="btn" data-action="edcancel">Cancel</button><button class="btn primary" data-action="edsave">Save plan</button></div></div>';
  o.hidden = false;
}
function syncEditorInputs() {
  if (!ed) return;
  const p = ed.plan;
  document.querySelectorAll('[data-ed]').forEach(inp => {
    const di = +inp.dataset.d, dn = p.DAY_ORDER[di];
    if (!dn) return;
    const k = inp.dataset.ed;
    if (k === 'title') p.DAYS[dn].title = inp.value.trim();
    else if (k === 'day') inp.dataset.pending = inp.value;
    else {
      const e = p.DAYS[dn].ex[+inp.dataset.e];
      if (!e) return;
      if (k === 'sets') e.sets = Math.max(1, Math.min(12, parseInt(inp.value, 10) || 1));
      else e[k] = k === 'rpe' ? rpeFromRirText(inp.value) : inp.value.trim();
      if (k !== 'name') delete e.guessed;
    }
  });
  // weekday changes last, so indexes above stay valid
  const moves = [...document.querySelectorAll('[data-ed="day"]')].map(s => ({ from: p.DAY_ORDER[+s.dataset.d], to: s.value }));
  if (moves.some(m => m.from !== m.to)) {
    const days = {}, order = [];
    moves.forEach(m => { days[m.to] = days[m.to] ? null : p.DAYS[m.from]; order.push(m.to); });
    if (order.every(x => days[x]) && new Set(order).size === order.length) {
      p.DAYS = days; p.DAY_ORDER = order.sort((a, b) => ALL_DAYS.indexOf(a) - ALL_DAYS.indexOf(b));
    } else { ed.dupDays = true; }
  }
}
function finalizePlan(p) {
  if (ed && ed.dupDays) { ed.dupDays = false; return 'Two days are set to the same weekday. Pick a different day for one of them.'; }
  if (!p.DAY_ORDER.length) return 'Add at least one training day.';
  for (const dn of p.DAY_ORDER) {
    const day = p.DAYS[dn];
    day.ex = day.ex.filter(e => e.name && e.name.trim());
    if (!day.ex.length) return dn + ' has no exercises. Add one or remove the day.';
    const used = {};
    p.DAY_ORDER.forEach(x => p.DAYS[x].ex.forEach(e => { if (e.id) used[e.id] = 1; }));
    day.ex.forEach(e => {
      if (e._orig === undefined || e.name !== e._orig) {
        // new or renamed: re-match to the library (muscle, swaps, big-three) but keep the id
        const fresh = makeExercise({ name: e.name, sets: e.sets, reps: e.reps, rpe: e.rpe }, dn, used);
        ['lib', 'pat', 'bw', 'lift', 'start'].forEach(k => { delete e[k]; if (fresh[k] !== undefined) e[k] = fresh[k]; });
        e.m = fresh.m; e.t = fresh.t;
        if (!e.id) e.id = fresh.id;
      }
      delete e._orig; delete e.guessed;
    });
    if (!day.title) day.title = 'Workout';
    if (!day.hint) day.hint = 'Your own program. Swap or skip exercises anytime; edit it from Profile → Your Plan.';
  }
  refreshTargets(p);
  return null;
}
function saveEditor() {
  syncEditorInputs();
  const err = finalizePlan(ed.plan);
  if (err) { $('edMsg').textContent = err; return; }
  const now = Date.now();
  const list = [[['profile', 'plan'], { v: ed.plan, at: now }]];
  // swaps are baked into the saved plan, so clear them
  Object.keys(store.profile.edits || {}).forEach(id => list.push([['profile', 'edits', id], { swap: null, removed: false, sets: 0, at: now + 1 }]));
  ed = null; trainDay = null;
  commitMany(list);
  flash('PLAN UPDATED');
}
function edRender() { if (wiz) renderOverlay(); else renderOverlay(); }
function wizNext() {
  const steps = wizSteps();
  track('wiz_next', { step: steps[wiz.step] || 'end' });
  if (steps[wiz.step] === 'hunter') {
    const n = $('wizName').value.trim();
    if (!n) { $('wizMsg').textContent = 'Enter a hunter name.'; $('wizName').focus(); return; }
    wiz.d.name = n; wiz.d.character = CHARACTERS[regIndex].id;
  }
  if (steps[wiz.step] === 'body') wiz.d.body = readBody($('wizBody'), wiz.d.body);
  wiz.step++; renderOverlay();
  const m = document.querySelector('.modal'); if (m) m.scrollTop = 0;
}
function wizBack() {
  if (wizSteps()[wiz.step] === 'plan' && ed) syncEditorInputs();
  if (wizSteps()[wiz.step] === 'hunter') wiz.d.name = $('wizName').value.trim();
  if (wizSteps()[wiz.step] === 'body') wiz.d.body = readBody($('wizBody'), wiz.d.body);
  wiz.step = Math.max(0, wiz.step - 1); renderOverlay();
}
function wizFinish() {
  if (wiz.preview) { wiz = null; ed = null; imp = null; renderOverlay(); return; }
  const d = wiz.d, now = Date.now();
  track('wiz_finish', { src: d.source || 'none' });
  let plan;
  if (d.source === 'own') {
    syncEditorInputs();
    const err = finalizePlan(ed.plan);
    if (err) { $('wizMsg').textContent = err; return; }
    plan = ed.plan; plan.settings = { source: 'import', equipment: d.equipment || 'gym' };
    ed = null;
  } else plan = generatePlan(wizSettings());
  const quests = QUEST_PRESETS.filter(q => d.quests.has(q.id)).map(({ on, ...q }) => q)
    .concat(d.custom.map((c, i) => ({ id: 'custom' + (i + 1), name: c, desc: 'Your own quest.', xp: 30 })));
  const P = (k, v, i = 0) => [['profile', k], { v, at: now + i }];
  wiz = null;
  commitMany([
    P('name', d.name), P('plan', plan, 1), P('quests', quests, 2), P('cycle', d.cycle === 'on', 3), P('week', 1, 4),
    P('startDate', today, 5), P('startTs', now, 6), P('baseline', { xp: 0, streak: 0, days: 0, penalty: false }, 7),
    P('character', d.character, 8), P('body', d.body || {}, 9)
  ]);
  view = 'quests'; setLocal({ view });
  render();
  flash('WELCOME, PLAYER', true);
}
function bindCarousel() {
  const car = $('carousel');
  if (!car) return;
  car.scrollLeft = regIndex * car.clientWidth;
  car.addEventListener('scroll', () => {
    const i = Math.round(car.scrollLeft / car.clientWidth);
    if (i !== regIndex) { regIndex = i; applyFrame(CHARACTERS[i]); if (wiz) wiz.d.character = CHARACTERS[i].id; document.querySelectorAll('.dot').forEach((dd, j) => dd.classList.toggle('on', j === i)); }
  }, { passive: true });
}

function renderOverlay() {
  const o = $('overlay');
  // While registering, the frame follows the character being previewed.
  applyFrame(wiz || regOpen || !pv(store, 'character', null) ? CHARACTERS[regIndex] : CHARACTERS.find(c => c.id === pv(store, 'character', null)));
  if (game.dead && !wiz) {
    o.innerHTML = '<div class="modal failed"><h2>PLAYER\'S HEART STOPPED</h2><p>Your HP ran out. The System ends this run.</p>' +
      '<div class="row"><button class="btn red" data-action="deadrestart">Restart at E-Rank</button></div>' +
      '<p class="note">Restart wipes level, XP and streak. Training history, PRs and cardio are kept.</p></div>';
    o.hidden = false; return;
  }
  if (game.failed && !wiz) {
    o.innerHTML = '<div class="modal failed"><h2>YOU HAVE FAILED</h2><p>Your XP has fallen to zero.</p>' +
      '<div class="row"><button class="btn red" data-action="failrestart">Restart</button><button class="btn" data-action="failcontinue">Continue at Level 1</button></div>' +
      '<p class="note">Restart wipes level, XP and streak. Training history and PRs are kept.</p></div>';
    o.hidden = false; return;
  }
  if (ed && !wiz) { renderEditor(o); return; }
  if (qed && !wiz) { renderQuestEditor(o); return; }
  if (imp && !wiz) { renderImport(o); return; }
  if (wiz && !wiz.preview && pv(store, 'character', null)) wiz = null;   // signed in and existing progress loaded
  if (!wiz && !pv(store, 'character', null) && !hasProgress()) wiz = newWizard(false);
  if (wiz) { renderWizard(o); return; }
  const needsReg = regOpen || !pv(store, 'character', null);
  if (needsReg) {
    const sel = pv(store, 'character', null);
    const typedName = $('regName') ? $('regName').value : null;
    if (!regOpen && sel) regIndex = Math.max(0, CHARACTERS.findIndex(c => c.id === sel));
    o.innerHTML = '<div class="modal reg"><h1>[ Player Registration ]</h1>' +
      (!syncUser ? '<p class="note">Already have progress on another device? Sign in first and it loads here.</p>' + authBox() : '') +
      '<div class="carousel" id="carousel">' + CHARACTERS.map((c, i) => '<div class="cslide" data-i="' + i + '">' + characterArt(c, 170) + '<div class="cname">' + esc(c.name) + '</div></div>').join('') + '</div>' +
      '<div class="dots">' + CHARACTERS.map((c, i) => '<button class="dot' + (i === regIndex ? ' on' : '') + '" data-action="regdot" data-i="' + i + '" aria-label="' + esc(c.name) + '"></button>').join('') + '</div>' +
      '<label class="note" for="regName">Hunter name</label><input id="regName" maxlength="20" value="' + esc(pv(store, 'name', '')) + '" placeholder="Hunter name">' +
      '<div class="row"><button class="btn primary" data-action="regconfirm">Confirm</button>' + (regOpen && sel ? '<button class="btn" data-action="regcancel">Cancel</button>' : '') + '</div>' +
      '<p class="note err" id="regMsg"></p></div>';
    o.hidden = false;
    if (typedName !== null) $('regName').value = typedName;
    bindCarousel();
    return;
  }
  o.hidden = true; o.innerHTML = '';
}

// ---------- actions ----------
document.addEventListener('click', async e => {
  const t = e.target.closest('[data-action], .tab[data-view]');
  if (!t || t.disabled) return;
  if (t.dataset.view) { track('view', { to: t.dataset.view }); view = t.dataset.view; setView(view); setLocal({ view }); swapOpen = null; render(); window.scrollTo(0, 0); return; }
  track('tap', { a: a0(t) });
  const a = t.dataset.action, now = Date.now();
  const week = String(pv(store, 'week', 1));
  switch (a) {
    case 'quest': if (!potionClears(store, today).has(t.dataset.id)) commit(['days', today, 'checks', t.dataset.id], { done: !isChecked(store, today, t.dataset.id), at: now }); break;
    case 'potion-use': usePotion(t.dataset.id); break;
    case 'penalty': commit(['days', today, 'penaltyClear'], { on: true, at: now }); break;
    case 'reminders': if (sync) sync.enableReminders().then(() => alert('Reminders are on.')).catch(err => alert(err.message)); break;
    case 'urgent-accept': { const u = dayRec(store, today).urgent; if (urgentState(u) === 'ready') commit(['days', today, 'urgent'], { ...u, accepted: now, at: now }); break; }
    case 'urgent-decline': { const u = dayRec(store, today).urgent; if (urgentState(u) === 'ready') commit(['days', today, 'urgent'], { ...u, declined: true, at: now }); break; }
    case 'urgent-done': { const u = dayRec(store, today).urgent; if (urgentState(u) === 'counting') commit(['days', today, 'urgent'], { ...u, done: now, at: now }); break; }
    case 'rest': {
      const msg = game.restCostToday ? 'Take an extra rest day? It costs ' + RULES.EXTRA_REST_XP + ' XP. All quests are excused and your streak is kept.' : 'Use your free rest day for this week? All quests are excused and your streak is kept.';
      if (confirm(msg)) commit(['days', today, 'rest'], { on: true, at: now });
      break;
    }
    case 'unrest': commit(['days', today, 'rest'], { on: false, at: now }); break;
    case 'week': editing = null; setProfile('week', Math.max(1, pv(store, 'week', 1) + parseInt(t.dataset.d, 10))); break;
    case 'tday': trainDay = t.dataset.d; swapOpen = null; editing = null; setLocal({ trainDay }); render(); break;
    case 'log':
    case 'saveedit': {
      // Logging a new set, or saving changes to a logged one. Both read the same fields.
      const row = t.closest('.set');
      const exId = row.dataset.ex, i = row.dataset.i;
      const exDef = getProgram(store).EX[exId] || {};
      const rirIn = parseFloat(row.querySelector('[name=rpe]').value);
      const rpe = isFinite(rirIn) ? 10 - rirIn : 0;   // entered as RIR, stored as RPE
      let fields;
      if (isTimedEx(exDef)) {
        const box = row.querySelector('[name=secs]');
        const secsVal = exDef.unit === 'min' ? parseClock(box.value) : (parseFloat(box.value) > 0 ? Math.round(parseFloat(box.value)) : null);
        if (!secsVal) { box.focus(); return; }
        fields = { wt: 0, reps: 0, secs: secsVal };
      } else {
        const wt = parseFloat(row.querySelector('[name=wt]').value) || 0;
        const reps = parseInt(row.querySelector('[name=reps]').value, 10);
        if (!reps) { row.querySelector('[name=reps]').focus(); return; }
        if (!wt && !exDef.bw) { row.querySelector('[name=wt]').focus(); return; }
        fields = { wt, reps, secs: null };
      }
      if (a === 'saveedit') {
        const cur = setAt(store, week, exId, i);
        if (cur) recordAndCommit(week, exId, i, { ...cur, ...fields, rpe, at: now, del: false });
        break;
      }
      const leaf = { ex: exId, ...fields, rpe, ts: now, del: false, at: now };
      if (exDef.lib) leaf.lib = exDef.lib;
      leaf.lift = exDef.lift || null;
      recordAndCommit(week, exId, i, leaf);
      break;
    }
    case 'editset': editing = { week: +week, ex: t.dataset.ex, i: t.dataset.i }; render(); break;
    case 'canceledit': editing = null; render(); break;
    case 'unit': {
      const exDef = getProgram(store).EX[t.dataset.ex];
      if (exDef) editCommit(t.dataset.ex, { unit: exDef.unit === 'min' ? 'sec' : 'min' });
      break;
    }
    case 'track': {
      // Switch one exercise between logging by time and by reps. Past sets keep their values.
      const exDef = getProgram(store).EX[t.dataset.ex];
      if (exDef) editCommit(t.dataset.ex, { track: exDef.track === 'time' ? 'reps' : 'time' });
      break;
    }
    case 'timer': {
      const same = timer && timer.ex === t.dataset.ex && timer.i === t.dataset.i;
      if (same) stopTimer(); else startTimer(t.dataset.ex, t.dataset.i, t.dataset.unit);
      render();
      break;
    }
    case 'undo': {
      // Takes back the latest step. The set reopens with the values it still has.
      const hist = undoStack();
      const top = hist[hist.length - 1];
      if (!top) break;
      setLocal({ undoStack: hist.slice(0, -1) });
      editing = null;
      skipTyped = true;
      const path = ['weeks', String(top.week), 'sets', top.ex + '|' + top.i];
      commit(path, top.state ? { ...top.state, del: false, at: now } : { ex: top.ex, wt: 0, reps: 0, rpe: 0, del: true, at: now });
      break;
    }
    case 'info': openInfo = openInfo === t.dataset.key ? null : t.dataset.key; render(); break;
    case 'replace-open': replaceOpen = !replaceOpen; render(); break;
    case 'replace-pick': replaceOpen = false; commit(['days', today, 'replace'], { on: true, activity: t.dataset.act, note: '', at: now }); break;
    case 'replace-other': {
      const v = ($('replaceOther').value || '').trim().slice(0, 60);
      if (!v) break;
      replaceOpen = false;
      commit(['days', today, 'replace'], { on: true, activity: 'Other', note: v, at: now });
      break;
    }
    case 'unreplace': commit(['days', today, 'replace'], { on: false, at: now }); break;
    case 'skip': commit(['weeks', week, 'skips', t.dataset.ex], { on: true, at: now }); break;
    case 'unskip': commit(['weeks', week, 'skips', t.dataset.ex], { on: false, at: now }); break;
    case 'low': commit(['weeks', week, 'low', trainDay], { on: !isLowDay(store, +week, trainDay), at: now }); break;
    case 'pr': commit(['weeks', week, 'pr', t.dataset.ex], { on: !isPrAttempt(store, +week, t.dataset.ex), at: now }); break;
    case 'swapopen': swapOpen = swapOpen === t.dataset.ex ? null : t.dataset.ex; render(); break;
    case 'swapto': swapOpen = null; editCommit(t.dataset.ex, { swap: t.dataset.lib || null, removed: false, track: null, unit: null }); break;
    case 'setadj': {
      const ex = getProgram(store).EX[t.dataset.ex];
      if (!ex) break;
      const base = ex.baseSets || ex.sets;
      const next = Math.min(base + 3, Math.max(1, ex.sets + parseInt(t.dataset.d, 10)));
      editCommit(t.dataset.ex, { sets: next - base });
      break;
    }
    case 'savebody': setProfile('body', readBody($('bodyEdit'), pv(store, 'body', null))); break;
    case 'remove': {
      const ex = getProgram(store).EX[t.dataset.ex];
      if (ex && confirm('Remove "' + ex.name + '" from your plan? You can restore it from the Profile tab.')) editCommit(t.dataset.ex, { removed: true });
      break;
    }
    case 'restore': editCommit(t.dataset.ex, { removed: false }); break;
    case 'period': commitMany([[['days', today, 'period'], { on: true, at: now }], [['profile', 'cycle'], { v: true, at: now }]]); break;
    case 'periodundo': commit(['days', today, 'period'], { on: false, at: now }); break;
    case 'periodend': { const s0 = lastPeriodStart(); if (s0) commit(['days', s0, 'period'], { on: true, at: now, end: today }); break; }
    case 'periodendundo': { const s0 = lastPeriodStart(); if (s0) commit(['days', s0, 'period'], { on: true, at: now }); break; }
    case 'pastperiod': {
      const v = $('pastPeriod').value;
      if (!v || v > today) break;
      if (store.days[v] && store.days[v].period && store.days[v].period.on) { alert('There is already a period start on ' + prettyDate(v) + '.'); break; }
      commitMany([[['days', v, 'period'], { on: true, at: now }], [['profile', 'cycle'], { v: true, at: now }]]);
      break;
    }
    case 'perioddel': if (confirm('Remove the period start on ' + prettyDate(t.dataset.date) + '?')) commit(['days', t.dataset.date, 'period'], { on: false, at: now }); break;
    case 'cycleon': setProfile('cycle', true); break;
    case 'cycleoff': setProfile('cycle', false); break;
    case 'cycdetails': cycDetails = !cycDetails; render(); break;
    case 'signin': await runAuth(() => sync.signIn()); break;
    case 'emailtoggle': emailOpen = !emailOpen; if (wiz || !pv(store, 'character', null) || regOpen) renderOverlay(); else render(); break;
    case 'emailsignin': case 'emailsignup': case 'emailreset': {
      const box = t.closest('.authbox');
      const email = box.querySelector('[name=email]').value.trim(), pw = box.querySelector('[name=password]').value;
      if (!email) { authMsg('Enter your email.'); return; }
      if (a === 'emailreset') { await runAuth(() => sync.resetPassword(email), 'Password reset email sent. Check your inbox.'); return; }
      if (pw.length < 6) { authMsg('Password needs at least 6 characters.'); return; }
      await runAuth(() => a === 'emailsignup' ? sync.signUpEmail(email, pw) : sync.signInEmail(email, pw));
      break;
    }
    case 'signout': if (confirm('Sign out? Progress stays on this device but stops syncing.')) await sync.signOutNow(); break;
    case 'register': regOpen = true; renderOverlay(); break;
    case 'regcancel': regOpen = false; renderOverlay(); break;
    case 'regdot': {
      const car = $('carousel'); regIndex = +t.dataset.i; applyFrame(CHARACTERS[regIndex]);
      if (wiz) wiz.d.character = CHARACTERS[regIndex].id;
      car.scrollTo({ left: regIndex * car.clientWidth, behavior: 'smooth' });
      document.querySelectorAll('.dot').forEach((d, j) => d.classList.toggle('on', j === regIndex));
      break;
    }
    case 'regconfirm': {
      const name = $('regName').value.trim();
      if (!name) { $('regMsg').textContent = 'Enter a hunter name.'; $('regName').focus(); return; }
      regOpen = false;
      const list = [];
      if (name !== pv(store, 'name', '')) list.push([['profile', 'name'], { v: name, at: now }]);
      list.push([['profile', 'character'], { v: CHARACTERS[regIndex].id, at: now + 1 }]);
      commitMany(list);
      break;
    }
    case 'preview': if (!isOwner(syncUser)) break; wiz = newWizard(true); ed = null; imp = null; renderOverlay(); break;
    case 'editplan': ed = { plan: planFromProgram(), origin: 'profile' }; renderOverlay(); break;
    case 'importplan': imp = { text: '', msg: '' }; renderOverlay(); break;
    case 'impcancel': imp = null; renderOverlay(); break;
    case 'impread': readImport(false); break;
    case 'edcancel': ed = null; renderOverlay(); break;
    case 'edsave': saveEditor(); break;
    case 'editquests': { ed = null; const cur = getQuests(store, today); qed = { list: cur.map(q => ({ ...q })), base: cur.map(q => q.id) }; renderOverlay(); break; }
    case 'qcancel': qed = null; renderOverlay(); break;
    case 'qadd': { const p = QUEST_PRESETS.find(x => x.id === t.dataset.id); if (p && !qed.list.some(q => q.id === p.id)) qed.list.push({ id: p.id, name: p.name, desc: p.desc, xp: p.xp, group: p.group, ...(p.trainingOnly ? { trainingOnly: true } : {}) }); renderOverlay(); break; }
    case 'qrm': if (!MANDATORY_QUESTS.includes(t.dataset.id)) qed.list = qed.list.filter(q => q.id !== t.dataset.id); renderOverlay(); break;
    case 'qaddcustom': {
      const name = $('qName').value.trim().slice(0, 40), xp = parseInt($('qXp').value, 10);
      if (!name) { qMsg('Name the quest first.'); break; }
      if (!(xp >= 5 && xp <= 150)) { qMsg('XP must be between 5 and 150.'); break; }
      qed.list.push({ id: 'custom-' + Date.now(), name, desc: 'Your own quest.', xp, group: 'Daily' }); renderOverlay(); break;
    }
    case 'qsave': saveQuests(); break;
    case 'edaddex': { syncEditorInputs(); const dn = ed.plan.DAY_ORDER[+t.dataset.d]; ed.plan.DAYS[dn].ex.push({ id: '', name: '', sets: 3, reps: '8-12', rpe: '8', m: null, t: 'c' }); edRender(); const inputs = document.querySelectorAll('.edday')[+t.dataset.d].querySelectorAll('.edname'); inputs[inputs.length - 1].focus(); break; }
    case 'edrmex': { syncEditorInputs(); const dn = ed.plan.DAY_ORDER[+t.dataset.d]; ed.plan.DAYS[dn].ex.splice(+t.dataset.e, 1); edRender(); break; }
    case 'edup': { syncEditorInputs(); const dn = ed.plan.DAY_ORDER[+t.dataset.d], i = +t.dataset.e, list = ed.plan.DAYS[dn].ex; [list[i - 1], list[i]] = [list[i], list[i - 1]]; edRender(); break; }
    case 'edrmday': { syncEditorInputs(); const dn = ed.plan.DAY_ORDER[+t.dataset.d]; if (confirm('Remove ' + dn + ' from your plan?')) { ed.plan.DAY_ORDER.splice(+t.dataset.d, 1); delete ed.plan.DAYS[dn]; edRender(); } break; }
    case 'edaddday': { syncEditorInputs(); const free = ALL_DAYS.find(x => !ed.plan.DAY_ORDER.includes(x)); ed.plan.DAY_ORDER.push(free); ed.plan.DAY_ORDER.sort((a, b) => ALL_DAYS.indexOf(a) - ALL_DAYS.indexOf(b)); ed.plan.DAYS[free] = { title: 'Workout', hint: '', ex: [{ id: '', name: '', sets: 3, reps: '8-12', rpe: '8', m: null, t: 'c' }] }; edRender(); break; }
    case 'wizpick': wizPick(t.dataset.k, t.dataset.v); break;
    case 'wiznext': wizNext(); break;
    case 'wizback': wizBack(); break;
    case 'wizskip': wiz.step++; renderOverlay(); break;
    case 'wizfinish': wizFinish(); break;
    case 'wizexit': track('wiz_exit', { step: wiz ? wizSteps()[wiz.step] || 'end' : 'none' }); wiz = null; renderOverlay(); break;
    case 'wizaddquest': { const v = $('customQuest').value.trim(); if (v) { wiz.d.custom.push(v.slice(0, 40)); renderOverlay(); } break; }
    case 'wizdelquest': wiz.d.custom.splice(+t.dataset.i, 1); renderOverlay(); break;
    case 'export': exportBackup(); break;
    case 'restart':
      if (confirm('Restart from Level 1? This wipes your level, XP and streak on every device. Training history and PRs are kept.')) doRestart();
      break;
    case 'failrestart': doRestart(); break;
    case 'deadrestart': doRestart(); break;
    case 'fold': setProfile('fold_' + t.dataset.key, !pv(store, 'fold_' + t.dataset.key, false)); break;
    case 'cardio': {
      const raw = $('cardioMin').value;
      const min = Math.round(+raw);
      if (raw === '' || !(min >= 0 && min <= 300)) break;
      commit(['days', today, 'cardio'], { min, hard: $('cardioHard').checked, at: now });
      break;
    }
    case 'failcontinue': setProfile('failAck', game.failed); break;
  }
});
document.addEventListener('change', e => {
  const t = e.target;
  if (t.dataset && t.dataset.quest && wiz) { if (t.checked) wiz.d.quests.add(t.dataset.quest); else wiz.d.quests.delete(t.dataset.quest); renderOverlay(); }
  if (t.id === 'wizBar' && wiz) wiz.d.pullupBar = t.checked;
  if (t.id === 'cycleToggle') setProfile('cycle', t.checked);
  if (t.dataset && t.dataset.cycstart) moveCycleStart(t.dataset.cycstart, t.value);
  if (t.dataset && t.dataset.cycend) setCycleEnd(t.dataset.cycend, t.value);
  if (t.id === 'cycleLen') { const n = parseInt(t.value, 10); setProfile('cycleLen', n >= 21 && n <= 40 ? n : null); }
  if (t.id === 'nameInput') { const v = t.value.trim(); if (v) setProfile('name', v); }
  if (t.id === 'importFile' && t.files[0]) { importBackup(t.files[0]); t.value = ''; }
  if (t.id === 'impPdf' && t.files[0]) { const f = t.files[0]; t.value = ''; readPdf(f); }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.id === 'customQuest') { e.preventDefault(); document.querySelector('[data-action="wizaddquest"]').click(); }
});

function doRestart() {
  const now = Date.now();
  commitMany([[['profile', 'restart'], { v: { date: today, ts: now }, at: now }], [['profile', 'failAck'], { v: null, at: now + 1 }]]);
}

function exportBackup() {
  const blob = new Blob([JSON.stringify({ app: 'the-system', version: APP_VERSION, exported: new Date().toISOString(), data: store }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'the-system-backup-' + today + '.json';
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
function importBackup(file) {
  const r = new FileReader();
  r.onload = () => {
    try {
      const obj = JSON.parse(r.result);
      let incoming = obj.data || obj;
      if (incoming.v !== 2) {
        const isTraining = incoming.sets !== undefined;
        incoming = migrateLegacy(isTraining ? null : incoming, isTraining ? incoming : null, today, Date.now());
        if (!confirm('This is a backup from the old app. Add its progress on top of your current progress?')) return;
        const cur = pv(store, 'baseline', { xp: 0, streak: 0, days: 0, penalty: false });
        const add = pv(incoming, 'baseline', { xp: 0 });
        incoming.profile = { baseline: { v: { ...cur, xp: cur.xp + add.xp }, at: Date.now() }, ...(incoming.profile.week ? { week: incoming.profile.week } : {}) };
      } else if (!confirm('Merge this backup into your current progress? Newer entries win.')) return;
      const n = mergeStore(store, incoming);
      saveStore(store);
      if (sync && syncUser) {
        ['profile', 'days', 'weeks'].forEach(top => {
          const walk = (o, p) => { if (o && typeof o.at === 'number') sync.push(p, o); else if (o && typeof o === 'object') Object.keys(o).forEach(k => walk(o[k], p.concat(k))); };
          walk(incoming[top], [top]);
        });
      }
      refresh();
      alert('Backup imported (' + n + ' entries).');
    } catch (err) { alert('That file is not a valid backup.'); }
  };
  r.readAsText(file);
}

// ---------- midnight + returning to the app ----------
setInterval(() => { if (dateKey() !== today) refresh(); }, 30000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { refresh(); if (swReg) swReg.update().catch(() => {}); }
});

// ---------- add to home screen ----------
// Shown once per device: until dismissed, or until the app runs from the home screen.
(function installCard() {
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (standalone || local().installDismissed) return;
  window.addEventListener('appinstalled', () => setLocal({ installDismissed: true }));
  const card = (text, goLabel, onGo) => {
    const b = $('banner');
    if (!b.hidden) return; // the update banner comes first
    b.innerHTML = '<span>' + text + '</span>' + (onGo ? '<button class="btn sm primary" id="insGo">' + goLabel + '</button>' : '') + '<button class="btn sm" id="insNo">Not now</button>';
    b.hidden = false;
    $('insNo').onclick = () => { b.hidden = true; setLocal({ installDismissed: true }); };
    if (onGo) $('insGo').onclick = onGo;
  };
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(ua)) {
    const inSafari = !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
    setTimeout(() => card(inSafari
      ? 'Install THE SYSTEM: tap Share (the square with an arrow), then Add to Home Screen.'
      : 'Open this page in Safari first, then tap Share and Add to Home Screen.'), 1500);
  } else {
    let deferred = null;
    window.addEventListener('beforeinstallprompt', e => {
      e.preventDefault();
      deferred = e;
      setTimeout(() => card('Install THE SYSTEM to your home screen.', 'Install', () => {
        deferred.prompt();
        deferred.userChoice.finally(() => { $('banner').hidden = true; setLocal({ installDismissed: true }); });
      }), 1500);
    });
  }
})();

// ---------- reminders card ----------
// Once signed in, on the home-screen app (iPhone only allows reminders from there).
// The browser only shows the permission prompt after a tap, so the card has a button.
// "Not now" hides it for good on this device.
function reminderCard() {
  if (!sync || !sync.currentUser() || !('Notification' in window)) return;
  if (Notification.permission !== 'default' || local().notifDismissed) return;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (ios && !standalone) return;
  const b = $('banner');
  if (!b.hidden) return; // another card is showing; this one comes on a later open
  b.innerHTML = '<span>Turn on reminders: an 11 PM heads-up when quests are open, and urgent quests.</span>' +
    '<button class="btn sm primary" id="remGo">Turn on</button><button class="btn sm" id="remNo">Not now</button>';
  b.hidden = false;
  $('remNo').onclick = () => { b.hidden = true; setLocal({ notifDismissed: true }); track('notif_card', { a: 'later' }); };
  $('remGo').onclick = () => {
    // Call straight from the tap so the browser allows its permission prompt.
    sync.enableReminders().then(() => {
      b.hidden = true; track('notif_card', { a: 'on' });
    }).catch(err => {
      $('banner').innerHTML = '<span>' + esc(err.message) + '</span><button class="btn sm" id="remClose">OK</button>';
      $('remClose').onclick = () => { $('banner').hidden = true; };
      track('notif_card', { a: 'fail' });
    });
  };
  track('notif_card', { a: 'shown' });
}

// ---------- updates ----------
let swReg = null;
let updating = false;
function showUpdateBanner(worker) {
  const b = $('banner');
  b.innerHTML = '<span>SYSTEM UPDATE available</span><button class="btn sm primary" id="updBtn">Install</button>';
  b.hidden = false;
  $('updBtn').onclick = () => { updating = true; worker.postMessage({ type: 'SKIP_WAITING' }); b.innerHTML = '<span>Installing update…</span>'; };
}
if ('serviceWorker' in navigator) {
  let reloading = false;
  // reload only when the player tapped Install, not when the first worker takes over
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (updating && !reloading) { reloading = true; location.reload(); } });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').then(reg => {
      swReg = reg;
      if (reg.waiting && navigator.serviceWorker.controller) showUpdateBanner(reg.waiting);
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        nw && nw.addEventListener('statechange', () => { if (nw.state === 'installed' && navigator.serviceWorker.controller) showUpdateBanner(nw); });
      });
    }).catch(() => {});
  });
}
// Release notes after an update show only on the owner's devices; other players just get the Install banner.
(function whatsNew() {
  const l = local();
  if (l.ownerDevice && l.lastVersion && l.lastVersion !== APP_VERSION && WHATS_NEW[APP_VERSION]) {
    const b = $('banner');
    b.innerHTML = '<span><b>Updated to v' + APP_VERSION + ':</b> ' + esc(WHATS_NEW[APP_VERSION]) + '</span><button class="btn sm" id="nwBtn">OK</button>';
    b.hidden = false;
    $('nwBtn').onclick = () => { b.hidden = true; };
  }
  setLocal({ lastVersion: APP_VERSION });
})();

window.addEventListener('error', e => track('js_error', { kind: (e.error && e.error.name) || 'Error' }));

// ---------- start ----------
render();
import('./sync.js').then(mod => {
  sync = mod;
  setSender(mod.sendEvent);
  return mod.initSync({
    getStore: () => store,
    replaceStore: s => { store = s; saveStore(store); refresh(); },
    onRemoteChange: () => { saveStore(store); refresh(); },
    onStatus: (s, u) => {
      const userChanged = (u && u.uid) !== (syncUser && syncUser.uid);
      syncState = s; syncUser = u;
      if (u) setLocal({ ownerDevice: isOwner(u) });
      renderHunter();
      if (view === 'profile') renderProfile();
      if (u) flush();
      if (u && userChanged) setTimeout(reminderCard, 4000);
      if (userChanged) renderOverlay();
    }
  });
}).catch(() => { syncState = 'unavailable'; render(); });

// exposed for testing in the browser console
window.__system = { get store() { return store; }, get game() { return game; }, levelFromTotal };
