// live.js — the app: a slide stage, a rail of suggestion cards, and the Debrief.
//
// Built for an iPad that nobody can debug in class: every browser feature is checked
// before use, every failure ends as a plain sentence on the page, and the matcher and
// spotter are loaded so that if either breaks the slides still work by hand.
import { createEar } from './ear.js';
import * as store from './store.js';

const VERSION = '1.0.0';
const MAX_CARDS = 3;
const CARD_MS = 60000;
const HAND = new Set(['swipe', 'key', 'button', 'overview']);
const PRESETS = ['quiet', 'normal', 'eager'];
const STRATEGIES = ['single', 'continuous'];
const SETTINGS_KEY = 'vc-live.settings';
const VIEWS = { load: 'loadView', overview: 'overviewView', settings: 'settingsView', debrief: 'debriefView' };
const EAR_TEXT = { off: 'Not listening', listening: 'Listening', 'needs-tap': 'Paused',
  unsupported: 'Cannot listen here', blocked: 'Microphone blocked' };

const $ = (id) => document.getElementById(id);

const S = {
  buildIndex: null, createSpotter: null,
  bundle: null, index: null, slides: [], byKey: new Map(), rank: new Map(), showable: [],
  cur: -1,                 // pos of the slide on screen
  spotter: null,
  ear: null, earState: 'off', wantListen: false,
  cards: [],               // open suggestion cards, oldest first
  pick: null,              // { card, at } while the overview is open for "✗ Other"
  sessionP: null, sessionId: null,
  settings: { preset: 'normal', keepWords: false, strategy: 'single' },
  view: 'stage',
};

// ---------------------------------------------------------------- messages

let msgTimer = null;
const recent = new Map();   // message -> time shown, so a repeating failure does not flood the page
const once = new Set();

function say(text, kind = 'info') {
  const box = $('msg');
  if (!box) return;
  $('msgText').textContent = text;
  box.className = 'msg ' + kind;
  box.hidden = false;
  clearTimeout(msgTimer);
  if (kind !== 'error') msgTimer = setTimeout(() => { box.hidden = true; }, 8000);
}
const errText = (e) => (e && e.message) || String(e);
const fail = (what, e) => say(`${what}: ${errText(e)}`, 'error');
function failOnce(what, e) {
  const text = `${what}: ${errText(e)}`;
  const now = Date.now();
  if (now - (recent.get(text) || 0) < 30000) return;
  recent.set(text, now);
  say(text, 'error');
}
function noteOnce(key, text, kind = 'info') {
  if (once.has(key)) return;
  once.add(key);
  say(text, kind);
}

// ---------------------------------------------------------------- small helpers

function el(tag, props = {}, kids = []) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null) continue;
    if (k in n) n[k] = v; else n.setAttribute(k, v);
  }
  for (const k of [].concat(kids)) if (k != null) n.append(typeof k === 'string' ? document.createTextNode(k) : k);
  return n;
}

const uniq = (xs) => [...new Set(xs)];
const round = (x) => (Number.isFinite(Number(x)) ? Math.round(Number(x) * 1000) / 1000 : null);
const keyOf = (pos) => (S.slides[pos] ? S.slides[pos].key : null);
const title = (s) => (s.deckLabel ? `${s.deckLabel} · ${s.title}` : s.title);
const nameOf = (key) => { const s = S.byKey.get(key); return s ? title(s) : (key || '—'); };
const rankOf = (s) => S.rank.get(s.key) || 0;
const byRank = (list) => list.slice().sort((a, b) => rankOf(b) - rankOf(a) || a.pos - b.pos);

function fmtTime(ms) {
  try { return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
  catch (e) { return String(ms); }
}
function fmtDate(ms) {
  try { return new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
  catch (e) { return String(ms); }
}

function readLocal(key) {
  try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (e) { return null; }
}
function writeLocal(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* private mode: settings last this visit only */ }
}

function readFile(file) {
  if (file && typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    if (typeof FileReader === 'undefined') { reject(new Error('This browser cannot read files.')); return; }
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(r.error || new Error('The file could not be read.'));
    r.readAsText(file);
  });
}

function thumbImg(key, cls = 'thumb', show = true) {
  const im = show && S.bundle && S.bundle.images ? S.bundle.images[key] : null;
  if (!im) return el('div', { className: `${cls} nothumb`, textContent: key || '—' });
  const img = el('img', { className: cls, alt: '' });
  img.setAttribute('loading', 'lazy');
  img.src = im.thumb || im.full;
  return img;
}

// ---------------------------------------------------------------- engine and deck

async function loadEngine() {
  try {
    const m = await import('./matcher.js');
    if (typeof m.buildIndex !== 'function') throw new Error('matcher.js has no buildIndex');
    S.buildIndex = m.buildIndex;
  } catch (e) {
    fail('The slide matcher did not load, so suggestions are off (slides still work by hand)', e);
  }
  try {
    const m = await import('./spotter.js');
    if (typeof m.createSpotter !== 'function') throw new Error('spotter.js has no createSpotter');
    S.createSpotter = m.createSpotter;
  } catch (e) {
    fail('The suggestion engine did not load, so suggestions are off (slides still work by hand)', e);
  }
}

// Without the matcher the slides can still be shown and moved through.
function plainSlides(course) {
  const out = [];
  course.decks.forEach((d, deckIdx) => (d.slides || []).forEach((s) => {
    out.push({ key: `${d.id}/${s.n}`, pos: out.length, deckIdx, deckLabel: d.label || '', title: s.title || `Slide ${s.n}` });
  }));
  return out;
}

function checkBundle(b) {
  if (!b || typeof b !== 'object') throw new Error('the file is empty or not a deck');
  if (b.format !== 'vcdeck/1') throw new Error(`this is not a vc-live deck (format: ${b.format || 'missing'})`);
  if (!b.course || !Array.isArray(b.course.decks)) throw new Error('the deck file has no slides');
  if (!b.images || typeof b.images !== 'object') throw new Error('the deck file has no slide images');
}

function useDeck(bundle) {
  checkBundle(bundle);
  let index = null;
  if (S.buildIndex) {
    try { index = S.buildIndex(bundle.course); } catch (e) { fail('This deck could not be indexed, so suggestions are off', e); }
  }
  const slides = index ? index.slides : plainSlides(bundle.course);
  // Only slides with an image in the bundle can be shown or suggested.
  for (const s of slides) s.canShow = !!(bundle.images[s.key] && bundle.images[s.key].full);
  const showable = slides.filter((s) => s.canShow);
  if (!showable.length) throw new Error('none of its slides has an image');
  const rank = new Map();
  bundle.course.decks.forEach((d) => (d.slides || []).forEach((s) => rank.set(`${d.id}/${s.n}`, Number(s.rank) || 0)));

  closeSession();
  S.cards.slice().forEach(removeCard);
  Object.assign(S, { bundle, index, slides, showable, rank, byKey: new Map(slides.map((s) => [s.key, s])) });
  const saved = readLocal(`vc-live.pos.${bundle.id}`);
  const start = showable.find((s) => s.key === saved) || showable[0];
  S.cur = start.pos;
  makeSpotter();
  renderStage();
  renderDeckInfo();
  showView('stage');
  if (S.wantListen) session();
}

async function loadDeckFile(input) {
  const file = input.files && input.files[0];
  input.value = '';
  if (!file) return;
  say(`Reading ${file.name}…`);
  let bundle;
  try {
    bundle = JSON.parse(await readFile(file));
  } catch (e) {
    fail('That file could not be read as a deck', e);
    return;
  }
  try {
    useDeck(bundle);
  } catch (e) {
    fail('That deck could not be opened', e);
    return;
  }
  try {
    await store.saveDeck(bundle);
    say(`Loaded "${bundle.title || bundle.id}": ${S.showable.length} slides. It is kept on this device.`);
  } catch (e) {
    fail('The deck is open but could not be kept on this device, so it must be loaded again next time', e);
  }
}

// ---------------------------------------------------------------- spotter

function makeSpotter() {
  S.spotter = null;
  if (!S.createSpotter || !S.index) return;
  try {
    S.spotter = S.createSpotter(S.index, { preset: S.settings.preset });
    S.spotter.setCurrent(S.cur);
  } catch (e) {
    S.spotter = null;
    fail('The suggestion engine could not start, so suggestions are off', e);
  }
}

function spot(fn) {
  if (!S.spotter) return undefined;
  try { return fn(S.spotter); } catch (e) { failOnce('The suggestion engine hit an error', e); return undefined; }
}

function tuningCopy() {
  try { return JSON.parse(JSON.stringify(S.spotter ? S.spotter.tuning : null)); } catch (e) { return null; }
}

// The words in the window, only when the person has switched keeping them on.
function addHeard(ev) {
  if (!S.settings.keepWords) return ev;
  const w = spot((sp) => sp.windowText());
  if (w) ev.heard = String(w);
  return ev;
}

function hear(text, isFinal = true) {
  pulse();
  if (!S.bundle) return [];
  const sugs = spot((sp) => sp.hear(String(text || ''), !!isFinal));
  const out = [];
  for (const sug of Array.isArray(sugs) ? sugs : []) {
    if (sug && sug.slide && sug.slide.canShow && addCard(sug)) out.push(sug.slide.key);
  }
  return out;
}

let pulseTimer = null;
function pulse() {
  const p = $('pulse');
  p.classList.add('on');
  clearTimeout(pulseTimer);
  pulseTimer = setTimeout(() => p.classList.remove('on'), 250);
}

// ---------------------------------------------------------------- session log

function session() {
  if (!S.sessionP) {
    const meta = { version: VERSION, deckId: S.bundle ? S.bundle.id : null,
      mode: S.settings.keepWords ? 'words' : 'no-words', preset: S.settings.preset, tuning: tuningCopy() };
    const p = store.startSession(meta).then((id) => {
      if (S.sessionP === p) S.sessionId = id;
      return id;
    });
    S.sessionP = p;
    p.catch((e) => {
      if (S.sessionP === p) S.sessionP = null;
      failOnce('Could not start the log for this session', e);
    });
  }
  return S.sessionP;
}

function closeSession() {
  const p = S.sessionP;
  S.sessionP = null;
  S.sessionId = null;
  if (p) p.then((id) => store.endSession(id)).catch((e) => failOnce('Could not close the session log', e));
}

// Resolves to { sid, id } of the stored event, or null when it could not be stored.
// Hand moves do not open a session by themselves; anything else does.
function log(ev, create = true) {
  if (!create && !S.sessionP) return Promise.resolve(null);
  return session()
    .then((sid) => store.addEvent(sid, ev).then((id) => ({ sid, id })))
    .catch((e) => { failOnce('Could not save to the log', e); return null; });
}

function patchLogged(refP, patch) {
  return refP
    .then((ref) => ref && store.patchEvent(ref.sid, ref.id, patch))
    .catch((e) => failOnce('Could not save an answer', e));
}

// ---------------------------------------------------------------- stage

function renderStage() {
  const s = S.slides[S.cur];
  const img = $('slideImg');
  const im = s && S.bundle ? S.bundle.images[s.key] : null;
  if (im) { img.src = im.full; img.alt = title(s); } else { img.removeAttribute('src'); img.alt = ''; }
  const i = S.showable.findIndex((x) => x.pos === S.cur);
  $('pos').textContent = S.showable.length ? `${i + 1} / ${S.showable.length}` : '–';
  $('prevBtn').disabled = i <= 0;
  $('nextBtn').disabled = i < 0 || i >= S.showable.length - 1;
}

function go(pos, how, extra = {}) {
  const s = S.slides[pos];
  if (!s || !s.canShow || pos === S.cur) return;
  const from = keyOf(S.cur);
  S.cur = pos;
  renderStage();
  spot((sp) => sp.setCurrent(pos));
  if (S.bundle) writeLocal(`vc-live.pos.${S.bundle.id}`, s.key);
  log(addHeard({ t: Date.now(), type: 'move', from, to: s.key, how, ...extra }), false);
}

function step(delta, how) {
  const i = S.showable.findIndex((s) => s.pos === S.cur);
  const next = S.showable[i + delta];
  if (i >= 0 && next) go(next.pos, how);
}

function wireSwipe(target) {
  let x0 = null, y0 = 0, t0 = 0;
  target.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) { x0 = null; return; }
    x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; t0 = Date.now();
  }, { passive: true });
  target.addEventListener('touchend', (e) => {
    if (x0 == null || !e.changedTouches.length) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - x0, dy = t.clientY - y0;
    x0 = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > 1.5 * Math.abs(dy) && Date.now() - t0 < 800) step(dx < 0 ? 1 : -1, 'swipe');
  }, { passive: true });
}

function flag() {
  if (!S.bundle) return;
  const b = $('flagBtn');
  b.classList.add('flashed');
  setTimeout(() => b.classList.remove('flashed'), 600);
  log(addHeard({ t: Date.now(), type: 'flag', onScreen: keyOf(S.cur) }))
    .then((ref) => { if (ref) say('Flagged. Fill it in during the Debrief.'); });
}

// ---------------------------------------------------------------- cards

function addCard(sug) {
  const slide = sug.slide;
  if (S.cards.some((c) => c.key === slide.key)) return false;
  while (S.cards.length >= MAX_CARDS) dropCard(S.cards[0]);   // the oldest is stored as unanswered
  const now = Date.now();
  const terms = Array.isArray(sug.terms) ? sug.terms : [];
  const card = {
    key: slide.key, pos: slide.pos, shown: now, done: false,
    terms: uniq(terms.map((t) => t && t.term).filter(Boolean)),
    said: uniq(terms.map((t) => t && (t.said || t.term)).filter(Boolean)),
  };
  // Privacy: `terms` are the deck's own index terms; raw speech only in words mode.
  const ev = addHeard({ t: now, type: 'suggestion', slide: slide.key, onScreen: keyOf(S.cur), score: round(sug.score),
    runnerUps: (Array.isArray(sug.runnerUps) ? sug.runnerUps : []).map((r) => ({ key: r.key, score: round(r.score) })),
    terms: card.terms, live: null });
  card.ref = log(ev);
  card.timer = setTimeout(() => dropCard(card), CARD_MS);
  card.el = renderCard(card, slide);
  S.cards.push(card);
  $('rail').append(card.el);
  return true;
}

function renderCard(card, slide) {
  const btn = (cls, text, label, fn) => {
    const b = el('button', { type: 'button', className: cls, textContent: text, 'aria-label': label });
    b.addEventListener('click', fn);
    return b;
  };
  return el('div', { className: 'card', role: 'group', 'aria-label': `Suggestion: ${title(slide)}` }, [
    el('div', { className: 'card-top' }, [
      thumbImg(card.key),
      el('div', { className: 'card-text' }, [
        el('div', { className: 'card-name', textContent: title(slide) }),
        el('div', { className: 'card-heard', textContent: card.said.length ? `heard: ${card.said.join(', ')}` : '' }),
      ]),
    ]),
    el('div', { className: 'card-btns' }, [
      btn('b-go', '✓ Go', 'Right, show it', () => answer(card, 'accept', 'move')),
      btn('b-stay', '✓ Stay', 'Right, keep my slide', () => answer(card, 'accept', 'stay')),
      btn('b-other', '✗ Other', 'Wrong, pick another slide', () => answerOther(card)),
      btn('b-no', '✗', 'Wrong', () => answer(card, 'reject', 'stay')),
    ]),
  ]);
}

function removeCard(card) {
  clearTimeout(card.timer);
  if (card.el) card.el.remove();
  S.cards = S.cards.filter((c) => c !== card);
}

// Expired or pushed out: already stored with live: null, so only the cool-down is left.
function dropCard(card) {
  if (card.done) return;
  card.done = true;
  removeCard(card);
  spot((sp) => sp.answered(card.pos, 'unanswered'));
}

function finishAnswer(card, grade, action, tappedAt, picked) {
  const live = { grade, action, t: Date.now(), ms: tappedAt - card.shown };
  if (picked) live.picked = picked;
  patchLogged(card.ref, { live });
  spot((sp) => sp.answered(card.pos, grade));
  if (grade === 'accept' && action === 'move') go(card.pos, 'suggestion', { terms: card.terms });
}

function answer(card, grade, action) {
  if (card.done) return;
  card.done = true;
  removeCard(card);
  finishAnswer(card, grade, action, Date.now());
}

function answerOther(card) {
  if (card.done) return;
  card.done = true;
  removeCard(card);
  S.pick = { card, at: Date.now() };
  openOverview();
}

// ---------------------------------------------------------------- views

function showView(name) {
  S.view = name;
  for (const [k, id] of Object.entries(VIEWS)) $(id).hidden = k !== name;
}

function closeView() {
  if (S.view === 'overview') closeOverview();
  else if (S.view !== 'load') showView(S.bundle ? 'stage' : 'load');
}

function openOverview() {
  if (!S.bundle) return;
  const grid = $('ovGrid');
  grid.textContent = '';
  $('ovTitle').textContent = S.pick ? 'Which slide did you want?' : 'All slides';
  for (const s of byRank(S.showable)) {
    const b = el('button', { type: 'button', className: s.pos === S.cur ? 'tile current' : 'tile' },
      [thumbImg(s.key), el('span', { className: 'tile-name', textContent: title(s) })]);
    b.addEventListener('click', () => pickFromOverview(s.pos));
    grid.append(b);
  }
  showView('overview');
}

function pickFromOverview(pos) {
  const p = S.pick;
  S.pick = null;
  showView('stage');
  if (p) finishAnswer(p.card, 'reject', 'move', p.at, keyOf(pos));
  go(pos, 'overview');
}

// Closing the overview without picking counts as a plain ✗.
function closeOverview() {
  const p = S.pick;
  S.pick = null;
  showView('stage');
  if (p) finishAnswer(p.card, 'reject', 'stay', p.at);
}

// ---------------------------------------------------------------- listening

function makeEar() {
  const old = S.ear;
  S.ear = null;
  if (old) { try { old.stop(); } catch (e) { /* replacing it anyway */ } }
  try {
    const ear = createEar({
      strategy: S.settings.strategy,
      onText: (text, isFinal) => { if (S.ear === ear) hear(text, isFinal); },
      onState: (state, t) => { if (S.ear === ear) onEarState(state, t); },
    });
    S.ear = ear;
    S.earState = ear.state();
  } catch (e) {
    S.earState = 'unsupported';
    fail('Listening is not available', e);
  }
  renderEar();
}

function startListening() {
  if (!S.ear) makeEar();
  if (!S.ear || S.earState === 'unsupported') {
    S.wantListen = false;
    renderEar();
    say('This browser cannot recognise speech. You can still type or dictate in Settings › "Type or dictate here".', 'error');
    return;
  }
  S.wantListen = true;
  session();
  try { S.ear.start(); } catch (e) { fail('Listening could not start', e); }   // synchronous: it needs this tap
  renderEar();
  lockScreen();
}

function stopListening() {
  S.wantListen = false;
  try { if (S.ear) S.ear.stop(); } catch (e) { fail('Listening did not stop cleanly', e); }
  unlockScreen();
  renderEar();
}

function onEarState(state, t) {
  const before = S.earState;
  S.earState = state;
  if (state === 'blocked' || state === 'unsupported') {
    S.wantListen = false;
    unlockScreen();
  }
  if (state === 'blocked' && before !== 'blocked') {
    say('The microphone is blocked. On iPad: Settings › Safari › Microphone › Allow, and Settings › General › Keyboard › Enable Dictation. Then tap Listen.', 'error');
  }
  if (state === 'unsupported' && before !== 'unsupported') {
    say('This browser cannot recognise speech. You can still type or dictate in Settings.', 'error');
  }
  renderEar();
  if (S.wantListen || S.sessionP) {
    session().then((sid) => store.addEar(sid, { t: t || Date.now(), state }))
      .catch((e) => failOnce('Could not save to the log', e));
  }
}

function renderEar() {
  $('earState').textContent = EAR_TEXT[S.earState] || S.earState;
  $('listenBtn').textContent = S.wantListen ? 'Stop' : 'Listen';
  $('listenBtn').setAttribute('aria-pressed', String(S.wantListen));
  $('tapBar').hidden = !(S.wantListen && S.earState === 'needs-tap');
  document.body.setAttribute('data-ear', S.earState);
}

let wake = null;
let locking = false;
async function lockScreen() {
  if (wake || locking || !S.wantListen || document.visibilityState === 'hidden') return;
  if (!navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') {
    noteOnce('nowake', 'This browser cannot keep the screen on. While listening, set Auto-Lock to Never (iPad Settings › Display & Brightness).');
    return;
  }
  locking = true;
  try {
    const w = await navigator.wakeLock.request('screen');
    w.addEventListener('release', () => { if (wake === w) wake = null; });
    if (S.wantListen) wake = w; else w.release().catch(() => null);
  } catch (e) {
    noteOnce('wakefail', `The screen may lock by itself (${errText(e)}).`);
  } finally {
    locking = false;
  }
}

function unlockScreen() {
  const w = wake;
  wake = null;
  if (w) w.release().catch(() => null);
}

// ---------------------------------------------------------------- settings

function loadSettings() {
  const s = readLocal(SETTINGS_KEY) || {};
  if (PRESETS.includes(s.preset)) S.settings.preset = s.preset;
  if (STRATEGIES.includes(s.strategy)) S.settings.strategy = s.strategy;
  S.settings.keepWords = s.keepWords === true;
}

function renderSettings() {
  document.querySelectorAll('#presetSeg button').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.getAttribute('data-preset') === S.settings.preset));
  });
  $('keepWords').checked = S.settings.keepWords;
  $('strategy').value = S.settings.strategy;
}

function renderDeckInfo() {
  const b = S.bundle;
  $('deckInfo').textContent = b
    ? `${b.title || b.id}: ${S.showable.length} of ${S.slides.length} slides have images${b.built ? ` · built ${b.built}` : ''}`
    : 'No deck loaded.';
}

function renderAbout() {
  const g = window;
  const bits = [
    `vc-live ${VERSION}`,
    `speech recognition: ${g.SpeechRecognition ? 'yes' : g.webkitSpeechRecognition ? 'yes (webkit)' : 'no'}`,
    `keep screen on: ${navigator.wakeLock ? 'yes' : 'no'}`,
    `storage: ${typeof indexedDB !== 'undefined' ? 'yes' : 'no'}`,
    `suggestions: ${S.spotter ? 'on' : 'off'}`,
  ];
  if (!window.isSecureContext) bits.push('not a secure (https) page, so the microphone will not work');
  $('aboutLine').textContent = bits.join(' · ');
}

function changeSettings(change) {
  const before = { ...S.settings };
  Object.assign(S.settings, change);
  writeLocal(SETTINGS_KEY, S.settings);
  renderSettings();
  // A session records one mode and one preset, so a change starts a new one.
  if (before.keepWords !== S.settings.keepWords || before.preset !== S.settings.preset) {
    closeSession();
    if (before.preset !== S.settings.preset) makeSpotter();
    if (S.wantListen) session();
  }
  if (before.strategy !== S.settings.strategy) {
    const was = S.wantListen;
    makeEar();
    if (was) startListening();   // this change came from a tap, so a restart is allowed
  }
  renderAbout();
}

function sendTyped() {
  const box = $('typeBox');
  const text = box.value.trim();
  if (!text) return;
  if (!S.bundle) { $('typeResult').textContent = 'Load a deck first.'; return; }
  if (!S.spotter) { $('typeResult').textContent = 'Suggestions are off (see the message above).'; return; }
  const got = hear(text, true);
  box.value = '';
  $('typeResult').textContent = got.length ? `Suggested: ${got.map(nameOf).join('; ')}` : 'No suggestion from that.';
}

async function renderSessionList() {
  const box = $('sessList');
  box.textContent = 'Loading…';
  let list;
  try {
    list = await store.listSessions();
  } catch (e) {
    box.textContent = `Sessions could not be read: ${errText(e)}`;
    return;
  }
  box.textContent = '';
  if (!list.length) { box.textContent = 'No sessions yet.'; return; }
  for (const s of list) {
    const exp = el('button', { type: 'button', textContent: 'Export' });
    exp.addEventListener('click', () => exportSession(s.id));
    const del = el('button', { type: 'button', className: 'danger', textContent: 'Delete' });
    // Two taps instead of a confirm() dialog.
    del.addEventListener('click', () => {
      if (del.textContent === 'Delete') { del.textContent = 'Tap again to delete'; return; }
      deleteSession(s.id);
    });
    box.append(el('div', { className: 'sess' }, [el('span', { textContent: sessionLabel(s) }), exp, del]));
  }
}

function sessionLabel(s) {
  const now = s.id === S.sessionId ? ' · now' : '';
  return `${fmtDate(s.started)} · ${s.deckId || 'no deck'} · ${s.suggestions} suggestions${s.mode === 'words' ? ' · words kept' : ''}${now}`;
}

async function deleteSession(id) {
  if (id === S.sessionId) {
    S.sessionP = null;
    S.sessionId = null;
    for (const c of S.cards) c.ref = Promise.resolve(null);
  }
  try { await store.deleteSession(id); } catch (e) { fail('Could not delete that session', e); }
  renderSessionList();
}

// ---------------------------------------------------------------- export

const canShareFiles = () => {
  try {
    return typeof navigator.share === 'function' && typeof navigator.canShare === 'function' && typeof File === 'function'
      && navigator.canShare({ files: [new File(['{}'], 'test.json', { type: 'application/json' })] });
  } catch (e) { return false; }
};

async function exportSession(id, share = false) {
  let json;
  try { json = await store.exportSession(id); } catch (e) { fail('Could not export that session', e); return; }
  const name = `vc-live-${id}.json`;
  if (share) {
    try {
      await navigator.share({ files: [new File([json], name, { type: 'application/json' })], title: name });
    } catch (e) {
      if (!e || e.name !== 'AbortError') fail('Sharing did not work; try Export instead', e);
    }
    return;
  }
  try {
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    const a = el('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (e) {
    fail('Could not download the file', e);
  }
}

// ---------------------------------------------------------------- debrief

const D = { rec: null, deckOk: false };

async function openDebrief() {
  showView('debrief');
  $('dbShare').hidden = !canShareFiles();
  await fillSessionSelect(S.sessionId);
}

async function fillSessionSelect(want) {
  const sel = $('dbSession');
  sel.textContent = '';
  let list = [];
  try { list = await store.listSessions(); } catch (e) { fail('Sessions could not be read', e); }
  if (!list.length) {
    sel.append(el('option', { value: '', textContent: 'No sessions yet' }));
    D.rec = null;
    renderDebrief();
    return;
  }
  for (const s of list) sel.append(el('option', { value: s.id, textContent: sessionLabel(s) }));
  sel.value = list.some((s) => s.id === want) ? want : list[0].id;
  await showDebriefSession(sel.value);
}

async function showDebriefSession(id) {
  if (!id) return;
  try {
    D.rec = await store.getSession(id);
  } catch (e) {
    fail('That session could not be read', e);
    D.rec = null;
  }
  renderDebrief();
}

function earMinutes(rec) {
  const ear = (Array.isArray(rec.ear) ? rec.ear : []).filter((x) => x && Number.isFinite(x.t));
  const times = ear.map((x) => x.t).concat((rec.events || []).map((e) => e.t)).filter(Number.isFinite);
  const end = rec.ended || (rec.id === S.sessionId ? Date.now() : (times.length ? Math.max(...times) : 0));
  let listen = 0, deaf = 0;
  ear.forEach((x, i) => {
    const d = Math.max(0, (i + 1 < ear.length ? ear[i + 1].t : end) - x.t);
    if (x.state === 'listening') listen += d;
    else if (x.state === 'needs-tap' || x.state === 'blocked') deaf += d;
  });
  return { listen: (listen / 60000).toFixed(1), deaf: (deaf / 60000).toFixed(1) };
}

// Ranks a suggestion by how likely it is to need clearing up (0 first).
function judgeFor(sugs, moves) {
  const sc = sugs.map((e) => Number(e.score)).filter(Number.isFinite).sort((a, b) => a - b);
  const q = Math.floor(sc.length * 0.25);
  const lo = sc.length >= 3 ? sc[q] : -Infinity;
  const hi = sc.length >= 3 ? sc[sc.length - 1 - q] : Infinity;
  const handTo = (key, from, ms) => moves.some((m) => HAND.has(m.how) && m.to === key && m.t >= from && m.t - from <= ms);
  return (e) => {
    const L = e.live;
    if (!L) return { rank: 0, why: 'Unanswered' };
    if (L.ms < 1000) return { rank: 1, why: 'Answered in under 1 s' };
    if (L.grade === 'accept' && L.action === 'stay' && handTo(e.slide, L.t, 30000)) return { rank: 2, why: '✓ Stay, then moved there by hand' };
    if (L.grade === 'reject' && handTo(e.slide, L.t, 60000)) return { rank: 2, why: '✗, then moved there by hand' };
    const s = Number(e.score);
    if (L.grade === 'accept' && s <= lo) return { rank: 3, why: 'Accepted with a weak score' };
    if (L.grade === 'reject' && s >= hi) return { rank: 3, why: 'Rejected with a strong score' };
    return { rank: 4, why: '' };
  };
}

function tappedText(live) {
  if (!live) return 'nothing (unanswered)';
  const what = live.grade === 'accept'
    ? (live.action === 'move' ? '✓ Go' : '✓ Stay')
    : (live.action === 'move' ? `✗ Other → ${nameOf(live.picked)}` : '✗');
  return Number.isFinite(live.ms) ? `${what} after ${(live.ms / 1000).toFixed(1)} s` : what;
}

function renderDebrief() {
  const rec = D.rec;
  const rows = $('dbRows');
  const note = $('dbNote');
  rows.textContent = '';
  if (!rec) {
    $('dbSummary').textContent = 'No session to show. A session starts when you listen, flag, or get a suggestion.';
    note.hidden = true;
    return;
  }
  D.deckOk = !!(S.bundle && rec.deckId === S.bundle.id);
  note.hidden = D.deckOk;
  note.textContent = `Load the deck "${rec.deckId || 'unknown'}" to see thumbnails and pick slides.`;

  const evs = Array.isArray(rec.events) ? rec.events : [];
  const sugs = evs.filter((e) => e.type === 'suggestion');
  const moves = evs.filter((e) => e.type === 'move');
  const answered = sugs.filter((e) => e.live).length;
  const accepted = sugs.filter((e) => e.live && e.live.grade === 'accept').length;
  const ear = earMinutes(rec);
  $('dbSummary').textContent = `${sugs.length} suggestions shown · ${answered} answered · ${sugs.length - answered} unanswered · `
    + `${accepted} accepted · ${ear.listen} min listening vs ${ear.deaf} min deaf · `
    + (rec.mode === 'words' ? 'words kept' : 'no words kept');

  const judge = judgeFor(sugs, moves);
  const ranked = sugs.map((e) => ({ e, ...judge(e) })).sort((a, b) => a.rank - b.rank || a.e.t - b.e.t);
  rows.append(el('h3', { textContent: 'Suggestions' }));
  if (!ranked.length) rows.append(el('p', { className: 'hint', textContent: 'No suggestions in this session.' }));
  for (const r of ranked) rows.append(suggestionRow(rec, r.e, r.why));

  const misses = evs.filter((e) => e.type === 'flag' || (e.type === 'move' && HAND.has(e.how))).sort((a, b) => a.t - b.t);
  rows.append(el('h3', { textContent: 'Possible misses: flags and moves by hand' }));
  if (!misses.length) rows.append(el('p', { className: 'hint', textContent: 'None.' }));
  for (const e of misses) rows.append(missRow(rec, e));
}

const field = (label, value) => el('div', { className: 'dfield' }, [el('span', { className: 'dlabel', textContent: `${label}: ` }), String(value)]);
const dhead = (t, why) => el('div', { className: 'dhead' }, [el('span', { className: 'dtime', textContent: fmtTime(t) }),
  why ? el('span', { className: 'why', textContent: why }) : null]);
const heardFields = (e) => [
  e.terms && e.terms.length ? field('Heard', e.terms.join(', ')) : null,
  e.heard ? field('Words', `“${e.heard}”`) : null,
];

function suggestionRow(rec, e, why) {
  return el('div', { className: 'drow' }, [
    thumbImg(e.slide, 'dthumb', D.deckOk),
    el('div', { className: 'dinfo' }, [
      dhead(e.t, why),
      field('Suggested', nameOf(e.slide)),
      field('On screen', nameOf(e.onScreen)),
      ...heardFields(e),
      field('Tapped', tappedText(e.live)),
      gradeButtons(rec, e),
      picker(rec, e, false),
      noteField(rec, e),
    ]),
  ]);
}

function missRow(rec, e) {
  const isFlag = e.type === 'flag';
  return el('div', { className: 'drow miss' }, [
    thumbImg(isFlag ? e.onScreen : e.to, 'dthumb', D.deckOk),
    el('div', { className: 'dinfo' }, [
      dhead(e.t, isFlag ? 'Flag' : `Moved by hand (${e.how})`),
      isFlag ? field('On screen', nameOf(e.onScreen)) : field('From → to', `${nameOf(e.from)} → ${nameOf(e.to)}`),
      e.note ? field('Note', e.note) : null,
      ...heardFields(e),
      picker(rec, e, true),
      noteField(rec, e),
    ]),
  ]);
}

// Debrief answers go in `fixed`; `live` (what was tapped in class) is never touched.
function saveFixed(rec, e, change) {
  const fixed = Object.assign({}, e.fixed, change, { t: Date.now() });
  for (const k of Object.keys(fixed)) if (fixed[k] == null || fixed[k] === '') delete fixed[k];
  e.fixed = fixed;
  store.patchEvent(rec.id, e.id, { fixed }).catch((err) => fail('Could not save that answer', err));
}

function gradeButtons(rec, e) {
  const box = el('div', { className: 'seg', role: 'group', 'aria-label': 'Was this suggestion right?' });
  const paint = () => box.querySelectorAll('button').forEach((b) => {
    b.setAttribute('aria-pressed', String(!!e.fixed && e.fixed.grade === b.getAttribute('data-g')));
  });
  for (const [g, label] of [['right', 'Right'], ['wrong', 'Wrong'], ['unsure', 'Unsure']]) {
    const b = el('button', { type: 'button', textContent: label, 'data-g': g });
    b.addEventListener('click', () => { saveFixed(rec, e, { grade: g }); paint(); });
    box.append(b);
  }
  paint();
  return box;
}

function picker(rec, e, miss) {
  const label = miss ? 'What should it have suggested?' : 'Should have been';
  const sel = el('select', { 'aria-label': label });
  sel.append(el('option', { value: '', textContent: '—' }));
  if (miss) sel.append(el('option', { value: 'none', textContent: 'Nothing was needed' }));
  if (D.deckOk) {
    for (const s of byRank(S.showable)) sel.append(el('option', { value: s.key, textContent: title(s) }));
  } else {
    sel.append(el('option', { value: '', disabled: true, textContent: 'Load this session\'s deck to pick a slide' }));
  }
  const f = e.fixed || {};
  if (f.picked && ![...sel.options].some((o) => o.value === f.picked)) {
    sel.append(el('option', { value: f.picked, textContent: nameOf(f.picked) }));
  }
  sel.value = f.picked || (miss && f.grade === 'nothing-needed' ? 'none' : '');
  sel.addEventListener('change', () => {
    const v = sel.value;
    if (!miss) saveFixed(rec, e, { picked: v || null });
    else if (v === 'none') saveFixed(rec, e, { grade: 'nothing-needed', picked: null });
    else saveFixed(rec, e, v ? { grade: 'missed', picked: v } : { grade: null, picked: null });
  });
  return el('label', { className: 'dpick' }, [el('span', { className: 'dlabel', textContent: label }), sel]);
}

function noteField(rec, e) {
  const inp = el('input', { type: 'text', placeholder: 'Note', 'aria-label': 'Note', value: (e.fixed && e.fixed.note) || '' });
  inp.addEventListener('change', () => saveFixed(rec, e, { note: inp.value.trim() || null }));
  return inp;
}

async function importSessionFile(input) {
  const file = input.files && input.files[0];
  input.value = '';
  if (!file) return;
  try {
    const id = await store.importSession(await readFile(file));
    say('Session imported.');
    await fillSessionSelect(id);
  } catch (e) {
    fail('That file could not be imported', e);
  }
}

// ---------------------------------------------------------------- wiring

function on(id, type, fn) {
  const n = $(id);
  if (n) n.addEventListener(type, fn);
}

function wire() {
  on('msgClose', 'click', () => { $('msg').hidden = true; });
  on('listenBtn', 'click', () => (S.wantListen ? stopListening() : startListening()));
  on('tapBar', 'click', startListening);
  on('prevBtn', 'click', () => step(-1, 'button'));
  on('nextBtn', 'click', () => step(1, 'button'));
  on('overviewBtn', 'click', () => (S.view === 'overview' ? closeOverview() : openOverview()));
  on('flagBtn', 'click', flag);
  on('debriefBtn', 'click', () => { if (S.view === 'overview') closeOverview(); openDebrief(); });
  on('settingsBtn', 'click', () => {
    if (S.view === 'overview') closeOverview();
    renderSettings(); renderDeckInfo(); renderAbout(); renderSessionList();
    showView('settings');
  });
  on('ovClose', 'click', closeOverview);
  on('settingsClose', 'click', closeView);
  on('debriefClose', 'click', closeView);
  on('loadDebrief', 'click', openDebrief);
  on('deckFile', 'change', (e) => loadDeckFile(e.target));
  on('deckFile2', 'change', (e) => loadDeckFile(e.target));
  on('dbImport', 'change', (e) => importSessionFile(e.target));
  on('dbSession', 'change', (e) => showDebriefSession(e.target.value));
  on('dbExport', 'click', () => { if (D.rec) exportSession(D.rec.id); });
  on('dbShare', 'click', () => { if (D.rec) exportSession(D.rec.id, true); });
  on('presetSeg', 'click', (e) => {
    const p = e.target && e.target.getAttribute && e.target.getAttribute('data-preset');
    if (PRESETS.includes(p)) changeSettings({ preset: p });
  });
  on('keepWords', 'change', (e) => changeSettings({ keepWords: !!e.target.checked }));
  on('strategy', 'change', (e) => { if (STRATEGIES.includes(e.target.value)) changeSettings({ strategy: e.target.value }); });
  on('typeSend', 'click', sendTyped);
  on('typeBox', 'keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendTyped(); } });
  on('slideImg', 'error', () => { if ($('slideImg').getAttribute('src')) failOnce('This slide image could not be shown', new Error(keyOf(S.cur))); });
  wireSwipe($('stage'));

  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag)) return;
    if (e.key === 'Escape') { closeView(); return; }
    if (S.view !== 'stage') return;
    if (e.key === 'ArrowRight' || e.key === 'PageDown') { e.preventDefault(); step(1, 'key'); }
    else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); step(-1, 'key'); }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && S.wantListen) lockScreen();
  });
  window.addEventListener('pagehide', closeSession);
}

function registerSW() {
  if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
  try {
    navigator.serviceWorker.register('./sw.js').catch((e) => say(`The app will not open offline: ${errText(e)}`));
  } catch (e) {
    say(`The app will not open offline: ${errText(e)}`);
  }
}

async function init() {
  window.vcLiveStarted = true;
  // Test hook: lets a script drive the app without a microphone.
  window.vcLive = {
    hear: (text, isFinal = true) => hear(text, isFinal),
    state: () => ({
      version: VERSION, view: S.view, deck: S.bundle ? S.bundle.id : null,
      slide: keyOf(S.cur), position: S.showable.findIndex((s) => s.pos === S.cur) + 1, of: S.showable.length,
      ear: S.earState, listening: S.wantListen, suggestions: !!S.spotter,
      cards: S.cards.map((c) => ({ key: c.key, terms: c.terms.slice() })),
      session: S.sessionId, mode: S.settings.keepWords ? 'words' : 'no-words', preset: S.settings.preset,
      strategy: S.settings.strategy,
    }),
  };
  loadSettings();
  wire();
  renderSettings();
  makeEar();
  registerSW();
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => null); } catch (e) { /* optional */ }

  await loadEngine();
  let bundle = null;
  try {
    bundle = await store.loadDeck();
  } catch (e) {
    fail('Saved data could not be read on this device, so please load the deck file', e);
  }
  if (bundle) {
    try {
      useDeck(bundle);
    } catch (e) {
      fail('The saved deck could not be opened, so please load it again', e);
      bundle = null;
    }
  }
  if (!bundle) showView('load');
}

init().catch((e) => fail('The app could not start', e));
