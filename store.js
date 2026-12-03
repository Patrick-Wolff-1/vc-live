// store.js — keeps the deck and the session logs on the device, in IndexedDB.
//
// A session is one record that holds its events, so an export is one read and a
// session leaves the iPad as one JSON file. Every change is a get and a put inside a
// single transaction, so events logged in quick succession never overwrite each other.

const DB_NAME = 'vc-live';
const DB_VERSION = 1;
const DECK_KEY = 'current';
let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const idb = typeof indexedDB !== 'undefined' ? indexedDB : null;
    if (!idb) throw new Error('This browser cannot store data here (no IndexedDB). Private browsing can cause this.');
    const req = idb.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('deck')) db.createObjectStore('deck');
      if (!db.objectStoreNames.contains('sessions')) db.createObjectStore('sessions', { keyPath: 'id' });
    };
    req.onsuccess = () => {
      const db = req.result;
      // Safari can drop the connection (another tab upgrading, memory pressure): reopen next time.
      db.onversionchange = () => { db.close(); dbPromise = null; };
      db.onclose = () => { dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => reject(req.error || new Error('Storage could not be opened.'));
    req.onblocked = () => reject(new Error('Storage is busy in another tab. Close other vc-live tabs and reload.'));
  });
  dbPromise.catch(() => { dbPromise = null; });
  return dbPromise;
}

function explain(err) {
  if (err && err.name === 'QuotaExceededError') return new Error('This device has no storage space left for vc-live.');
  return err || new Error('Storage failed.');
}

// work(store, done, fail): done(value) sets the result, fail(error) aborts the transaction.
function run(name, mode, work) {
  return open().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(name, mode);
    const store = t.objectStore(name);
    let result;
    let failure = null;
    const done = (v) => { result = v; };
    const fail = (err) => {
      failure = err;
      try { t.abort(); } catch (e) { /* already finished */ }
    };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(failure || explain(t.error));
    t.onabort = () => reject(failure || explain(t.error));
    work(store, done, fail);
  })).catch((err) => {
    if (err && err.name === 'InvalidStateError') dbPromise = null;   // the connection had closed; reopen next call
    throw err;
  });
}

function getThen(store, key, cb) {
  const r = store.get(key);
  r.onsuccess = () => cb(r.result);
}

const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

// ---------------------------------------------------------------- deck

export const saveDeck = (bundle) => run('deck', 'readwrite', (s) => { s.put(bundle, DECK_KEY); });
export const loadDeck = () => run('deck', 'readonly', (s, done) => getThen(s, DECK_KEY, (v) => done(v || null)));
export const clearDeck = () => run('deck', 'readwrite', (s) => { s.delete(DECK_KEY); });

// ---------------------------------------------------------------- sessions

export function startSession(meta = {}) {
  const rec = { ...meta, id: newId(), app: 'vc-live', started: meta.started || Date.now(), ended: null, ear: [], events: [] };
  return run('sessions', 'readwrite', (s, done) => { s.add(rec); done(rec.id); });
}

function update(id, change) {
  return run('sessions', 'readwrite', (s, done, fail) => getThen(s, id, (rec) => {
    if (!rec) return fail(new Error('That session is no longer stored.'));
    const out = change(rec);
    if (out instanceof Error) return fail(out);
    s.put(rec);
    done(out);
  }));
}

export const addEvent = (sessionId, event) => update(sessionId, (rec) => {
  rec.events = Array.isArray(rec.events) ? rec.events : [];
  const id = rec.events.reduce((m, e) => Math.max(m, Number(e.id) || 0), 0) + 1;
  rec.events.push({ ...event, id });
  return id;
});

export const patchEvent = (sessionId, eventId, patch) => update(sessionId, (rec) => {
  const ev = (rec.events || []).find((e) => String(e.id) === String(eventId));
  if (!ev) return new Error('That event is no longer stored.');
  const p = { ...patch };
  delete p.id;
  if ('live' in p && ev.live) delete p.live;   // what was tapped in class is never rewritten
  Object.assign(ev, p);
  return { ...ev };
});

// Not in the spec's list: the ear's state changes go into the session's `ear` array.
export const addEar = (sessionId, entry) => update(sessionId, (rec) => {
  rec.ear = Array.isArray(rec.ear) ? rec.ear : [];
  rec.ear.push(entry);
  return rec.ear.length;
});

export const endSession = (id) => update(id, (rec) => {
  rec.ended = Date.now();
  return rec.ended;
});

export const listSessions = () => run('sessions', 'readonly', (s, done) => {
  const out = [];
  const r = s.openCursor();
  r.onsuccess = () => {
    const c = r.result;
    if (!c) {
      out.sort((a, b) => (b.started || 0) - (a.started || 0));
      done(out);
      return;
    }
    const v = c.value || {};
    const events = Array.isArray(v.events) ? v.events : [];
    out.push({ id: v.id, deckId: v.deckId, mode: v.mode, preset: v.preset, started: v.started, ended: v.ended,
      events: events.length, suggestions: events.filter((e) => e.type === 'suggestion').length });
    c.continue();
  };
});

export const getSession = (id) => run('sessions', 'readonly', (s, done) => getThen(s, id, (v) => done(v || null)));

export function exportSession(id) {
  return getSession(id).then((rec) => {
    if (!rec) throw new Error('That session is no longer stored.');
    return JSON.stringify(rec, null, 1);
  });
}

export function importSession(json) {
  let rec;
  try {
    rec = typeof json === 'string' ? JSON.parse(json) : json;
  } catch (e) {
    return Promise.reject(new Error('That file is not readable JSON.'));
  }
  if (!rec || rec.app !== 'vc-live' || !Array.isArray(rec.events)) {
    return Promise.reject(new Error('That file is not a vc-live session.'));
  }
  rec = { ...rec, id: rec.id || newId(), ear: Array.isArray(rec.ear) ? rec.ear : [] };
  return run('sessions', 'readwrite', (s, done) => { s.put(rec); done(rec.id); });
}

export const deleteSession = (id) => run('sessions', 'readwrite', (s) => { s.delete(id); });
