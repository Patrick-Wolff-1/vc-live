// ear.js — keeps the browser's speech recognizer going for a whole seminar.
//
// Safari ends a recognition session at every pause, sometimes goes silent without an
// event, and may refuse to restart without a fresh tap. This restarts it, rebuilds it
// when it hangs, backs off when sessions die at once, and reports "needs-tap" when the
// browser will not go on by itself. No DOM, so a fake recognizer and clock can drive it.

const realClock = { set: (fn, ms) => setTimeout(fn, ms), clear: (t) => clearTimeout(t), now: () => Date.now() };

const WATCHDOG_MS = 15000;   // no event for this long while listening: the recognizer has hung
const QUICK_MS = 1000;       // a session that ends sooner than this, having heard nothing, failed
const MAX_FAILS = 3;
const QUIET_ERRORS = new Set(['no-speech', 'aborted']);   // ordinary ends, not failures
const backoff = (fails) => Math.min(8000, 500 * Math.pow(2, fails));

const g = typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {});

// On-device recognition is used only once the browser confirms it is available (checked at load,
// so the tap that starts listening does not have to wait).
let localOk = false;
try {
  const C = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
  if (C && typeof C.available === 'function') {
    C.available({ langs: ['en-US'], processLocally: true })
      .then((state) => { localOk = state === 'available'; })
      .catch(() => {});
  }
} catch { /* not offered */ }

export function createEar({ onText = () => {}, onState = () => {}, strategy = 'single', clock = realClock, Recognition = null } = {}) {
  const Ctor = Recognition || g.SpeechRecognition || g.webkitSpeechRecognition || null;
  const continuous = strategy === 'continuous';
  let current = Ctor ? 'off' : 'unsupported';
  let rec = null;
  let gen = 0;          // events from a recognizer we have let go of are ignored
  let wanted = false;
  let fails = 0;        // failed sessions or restarts in a row
  let micOk = false;    // audio arrived since the last tap, so permission is not the problem
  let session = null;   // { started, heard, error } for the running recognition session
  let watchdog = null;
  let retry = null;

  // A bug in the app's callback must not stop listening; rethrow it where the page sees it.
  const later = (e) => clock.set(() => { throw e; }, 0);

  function setState(s) {
    if (s === current) return;
    current = s;
    try { onState(s, clock.now()); } catch (e) { later(e); }
  }

  function emit(text, isFinal) {
    try { onText(text, isFinal); } catch (e) { later(e); }
  }

  function poke() {
    clock.clear(watchdog);
    watchdog = wanted ? clock.set(hang, WATCHDOG_MS) : null;
  }

  function halt() {
    clock.clear(watchdog);
    clock.clear(retry);
    watchdog = retry = null;
    gen++;
    const old = rec;
    rec = null;
    if (old) {
      try { old.abort(); } catch (e) { /* it had already ended */ }
    }
  }

  function giveUp(state) {
    wanted = false;
    halt();
    setState(state);
  }

  function build() {
    const r = new Ctor();
    r.lang = 'en-US';
    r.interimResults = true;
    r.continuous = continuous;
    r.maxAlternatives = 1;
    // Only when the browser says the on-device pack is installed; asking blindly kills every session.
    if (localOk && 'processLocally' in r) r.processLocally = true;
    const my = ++gen;
    const mine = () => my === gen;
    r.onstart = () => { if (mine()) poke(); };
    r.onaudiostart = r.onsoundstart = r.onspeechstart = () => {
      if (mine()) { micOk = true; poke(); }
    };
    r.onresult = (e) => { if (mine()) { micOk = true; poke(); heard(e); } };
    r.onerror = (e) => { if (mine()) failed(e && e.error); };
    r.onend = () => { if (mine()) ended(); };
    return r;
  }

  function heard(e) {
    if (session) session.heard = true;
    fails = 0;
    const results = (e && e.results) || [];
    let interim = '';
    for (let i = (e && e.resultIndex) || 0; i < results.length; i++) {
      const r = results[i];
      const text = r && r[0] ? String(r[0].transcript || '').trim() : '';
      if (!text) continue;
      if (r.isFinal) emit(text, true);
      else interim += (interim ? ' ' : '') + text;
    }
    if (interim) emit(interim, false);
  }

  function failed(error) {
    poke();
    if (QUIET_ERRORS.has(error)) return;
    // Refused before any audio ever came in: the microphone or dictation is switched off.
    if ((error === 'not-allowed' || error === 'service-not-allowed') && !micOk) return giveUp('blocked');
    if (error === 'language-not-supported') localOk = false;
    if (session) session.error = error || 'error';
  }

  function ended() {
    clock.clear(watchdog);
    watchdog = null;
    if (!wanted) { rec = null; setState('off'); return; }
    const s = session || { started: clock.now(), heard: false, error: null };
    const quick = !s.heard && clock.now() - s.started < QUICK_MS;
    fails = s.error || quick ? fails + 1 : 0;
    if (fails >= MAX_FAILS) return giveUp('needs-tap');
    if (!continuous) rec = null;   // "single": a brand-new recognizer every time
    if (fails) retry = clock.set(() => { retry = null; if (wanted) launch(false); }, backoff(fails));
    else launch(false);            // straight from the end event, where Safari is likeliest to allow it
  }

  function hang() {
    watchdog = null;
    if (!wanted) return;
    halt();
    launch(false);
  }

  function launch(fromTap) {
    session = { started: clock.now(), heard: false, error: null };
    try {
      if (!rec) rec = build();
      rec.start();
    } catch (e) {
      gen++;
      rec = null;
      if (fromTap && e && e.name === 'NotAllowedError') return giveUp('blocked');
      fails++;
      if (fromTap || fails >= MAX_FAILS) return giveUp('needs-tap');
      retry = clock.set(() => { retry = null; if (wanted) launch(false); }, backoff(fails));
      return;
    }
    poke();
    setState('listening');
  }

  // Must be called from a tap: browsers only open the microphone in answer to one.
  function start() {
    if (!Ctor) { setState('unsupported'); return; }
    halt();
    wanted = true;
    fails = 0;
    micOk = false;
    launch(true);
  }

  function stop() {
    wanted = false;
    halt();
    setState('off');
  }

  return { start, stop, state: () => current };
}
