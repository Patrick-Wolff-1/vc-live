// spotter.js — listens to the whole discussion and, now and then, suggests a slide.
//
// Nobody is asking for anything here: the words are the talk in the room, and most of
// it is about nothing on the slides. So the bar is high and does not drop the longer
// the talk runs: telling words heard recently (two distinct ones, or one phrase the
// deck author wrote down as a cue), a clear lead over the slide already on screen, and
// a pause between suggestions so the rail does not chatter.
//
// Scores are recomputed from scratch from the words in a short rolling window on every
// call, and count each distinct word once, so interim text that the recognizer re-sends
// or corrects can never be counted twice.
import { normalize, tokenize, resolveTerm } from './matcher.js';

export const PRESETS = {
  quiet: { threshold: 2.0, margin: 2.0, gapMs: 10000 },
  normal: { threshold: 1.3, margin: 1.5, gapMs: 6000 },
  eager: { threshold: 0.9, margin: 1.25, gapMs: 6000 },
};

const BASE = {
  windowWords: 40, windowMs: 20000,
  minTerms: 2,              // distinct telling words needed when no cue phrase was heard
  minRarity: 0.3,           // below this a word is too ordinary to count as telling
  commonShare: 0.25,        // a word on more than this share of the slides...
  commonMinDf: 3,           // ...(and on at least this many) carries no weight at all
  chatterWeight: 0.4,
  weakWeight: 0.2,          // a word found only in body text or synonyms
  pairBonus: 0.3,
  cueBonus: 0.5,
  fuzzyMin: 6,              // shorter misheard words too often land on some real word
  acceptCoolMs: 90000,
  rejectCoolMs: 300000,
  rejectBeat: 2,            // a rejected slide comes back early only at double its score
  openMs: 60000,            // a card nobody answers expires after this
  leftMs: 20000,            // a slide just left is not offered straight back
  dupFinalMs: 1500,
};

// Strong fields, relative to the title (matcher.js FIELD_WEIGHT / 3). Body text and
// synonyms only add a little; the deck name is on every slide of a deck and adds nothing.
const STRONG = { learned: 1.3, label: 1.15, title: 1, asks: 1, cues: 1, caption: 0.7 };
const WEAK = { syn: true, text: true };
const STRONG_SEQ = ['learned', 'title', 'asks', 'cues', 'caption'];

// Words people say all the time whatever the topic, plus words about the form of a slide.
// When a slide has them they still count, lightly, but never as one of the two telling words.
const CHATTER = new Set(tokenize(`think thought know knew mean means right well actually yeah yep sure
  maybe probably people person guy guys everyone everybody someone anyone something anything nothing
  everything way time times year years day days today week morning afternoon minute minutes good great
  nice bad big small little long high low lot lots bit make made want need use used work works working
  start end first last next new old different same other another much many more most less point
  question example idea part case side number data back out after before between around table figure
  chart graph map picture image photo diagram plot comparison compare list summary overview discussion
  result versus deal share hand gets`));

const realClock = { now: () => Date.now() };
const round = (x) => Math.round(x * 100) / 100;
const readable = (s) => s.replace(/\bunitedstates\b/g, 'US');

// options: { preset: 'quiet' | 'normal' | 'eager', clock: { now() }, tuning: { ...overrides } }
export function createSpotter(index, options = {}) {
  const preset = PRESETS[options.preset] ? options.preset : 'normal';
  const tuning = { preset, ...BASE, ...PRESETS[preset], ...(options.tuning || {}) };
  const T = tuning;
  const clock = options.clock || realClock;

  // Rarity runs from 1 (a word on one slide only) down to 0 (a word all over the course).
  // Every slide counts here, whether or not it can be shown.
  const live = index.slides.filter((s) => !s.skip);
  const N = Math.max(1, live.length);
  const idfOne = Math.log(1 + (N - 0.5) / 1.5);
  function rarity(term) {
    const df = index.df.get(term) || 0;
    if (!df || (df >= T.commonMinDf && df / N > T.commonShare)) return 0;
    return Math.min(1, index.idf(term) / idfOne);
  }
  function telling(term) {
    return !CHATTER.has(term) && rarity(term) >= T.minRarity;
  }

  // term -> [{ s, strong }], strong 0 meaning the word is only in weak fields
  const post = new Map();
  // pos -> [{ line: ' a b ', toks }], the slide's cue phrases of two words or more
  const cuePhrases = new Map();
  for (const s of live) {
    const hits = new Map();
    for (const [name, tf] of Object.entries(s.fields)) {
      const w = STRONG[name] || 0;
      if (!w && !WEAK[name]) continue;
      for (const term of tf.keys()) {
        const h = hits.get(term) || { s, strong: 0 };
        h.strong = Math.max(h.strong, w);
        hits.set(term, h);
      }
    }
    for (const [term, h] of hits) {
      if (!post.has(term)) post.set(term, []);
      post.get(term).push(h);
    }
    const raw = index.course.decks[s.deckIdx].slides.find((x) => x.n === s.n);
    const phrases = ((raw && raw.cues) || []).map((c) => tokenize(c, index.hears))
      .filter((toks) => toks.length >= 2 && toks.some(telling));   // "the big picture" is not a cue
    if (phrases.length) cuePhrases.set(s.pos, phrases.map((toks) => ({ line: ` ${toks.join(' ')} `, toks })));
  }

  let words = [];                 // closed pieces of speech: { w, t }
  let pending = [];               // the piece still being spoken, replaced by every interim
  let lastFinal = { key: '', words: [], t: -Infinity };
  let current = null;
  let lastAt = -Infinity;         // when the last suggestion was made
  const open = new Map();         // pos -> when it was suggested, while its card is up
  const cools = new Map();        // pos -> { until, grade, score }
  const scoreAt = new Map();      // pos -> score when last suggested
  const cache = new Map();        // heard token -> { said, term, weight, telling } or null

  // Words keep the time they were first heard, so a piece re-sent many times as it grows
  // does not look newer than it is.
  const stamp = (ws, now) => ws.map((w, i) => ({ w, t: i < pending.length ? pending[i].t : now }));

  function inWindow(now) {
    words = words.filter((x) => now - x.t < T.windowMs).slice(-T.windowWords);
    return words.concat(pending.filter((x) => now - x.t < T.windowMs)).slice(-T.windowWords);
  }

  function resolve(tok) {
    if (cache.has(tok)) return cache.get(tok);
    let r = index.df.has(tok) ? { term: tok, weight: 1 } : null;
    if (!r && tok.length >= T.fuzzyMin && !CHATTER.has(tok)) r = resolveTerm(index, tok);
    let out = null;
    if (r) {
      const plain = !CHATTER.has(tok) && !CHATTER.has(r.term);
      const weight = rarity(r.term) * r.weight * (plain ? 1 : T.chatterWeight);
      if (weight > 0) out = { said: tok, term: r.term, weight, telling: plain && rarity(r.term) >= T.minRarity };
    }
    cache.set(tok, out);
    return out;
  }

  // pos -> { slide, score, telling, fresh, cue, terms } for every slide the window touches
  function score(win) {
    if (cache.size > 5000) cache.clear();
    const toks = tokenize(win.map((x) => x.w).join(' '), index.hears);
    // tokens heard since the last suggestion: the same words must not suggest twice
    const fresh = new Set(tokenize(win.filter((x) => x.t > lastAt).map((x) => x.w).join(' '), index.hears));

    const heard = new Map();      // index term -> best heard token for it
    for (const tok of toks) {
      const r = resolve(tok);
      if (!r) continue;
      const had = heard.get(r.term);
      if (!had || r.weight > had.weight) heard.set(r.term, { ...r, fresh: fresh.has(tok) || (had ? had.fresh : false) });
      else if (fresh.has(tok)) had.fresh = true;
    }

    const recs = new Map();
    for (const h of heard.values()) {
      for (const hit of post.get(h.term) || []) {
        let r = recs.get(hit.s.pos);
        if (!r) recs.set(hit.s.pos, (r = { slide: hit.s, score: 0, telling: 0, fresh: false, cue: false, terms: [] }));
        if (!hit.strong) { r.score += h.weight * T.weakWeight; continue; }
        const v = h.weight * hit.strong;
        r.score += v;
        r.terms.push({ said: h.said, term: h.term, weight: round(v) });
        if (h.telling) {
          r.telling++;
          if (h.fresh) r.fresh = true;
        }
      }
    }

    // Words next to each other in the talk and on the slide say more than the same words apart.
    const seen = new Set();
    for (let i = 0; i + 1 < toks.length; i++) {
      const a = cache.get(toks[i]), b = cache.get(toks[i + 1]);
      if (!a || !b || a.term === b.term) continue;
      const pair = ` ${a.term} ${b.term} `;
      if (seen.has(pair)) continue;
      seen.add(pair);
      for (const r of recs.values()) {
        if (STRONG_SEQ.some((name) => r.slide.seq[name] && r.slide.seq[name].includes(pair))) {
          r.score += T.pairBonus * (a.weight + b.weight);
        }
      }
    }

    const line = ` ${toks.join(' ')} `;
    for (const [pos, phrases] of cuePhrases) {
      const r = recs.get(pos);
      const hit = r && phrases.find((p) => line.includes(p.line));
      if (!hit) continue;
      r.cue = true;
      r.score += T.cueBonus;
      if (hit.toks.some((tok) => fresh.has(tok))) r.fresh = true;
    }
    return recs;
  }

  function ready(best, now, recs) {
    const pos = best.slide.pos;
    // While the talk is still mostly about the slide on screen or an open card, offering
    // the runner-up instead would only be noise.
    if (pos === current || open.has(pos)) return false;
    const c = cools.get(pos);
    if (c && now < c.until && !(c.grade === 'reject' && best.score >= c.score * T.rejectBeat)) return false;
    if (best.telling < T.minTerms && !best.cue) return false;
    if (best.score < T.threshold) return false;
    const onScreen = current === null ? 0 : (recs.has(current) ? recs.get(current).score : 0);
    if (best.score <= onScreen * T.margin) return false;
    return best.fresh;
  }

  // The word as it was said ("cherries"), for the card; falls back to the index form.
  function surface(tok, win) {
    for (let i = win.length - 1; i >= 0; i--) {
      const one = tokenize(win[i].w, index.hears);
      if (one.length === 1 && one[0] === tok) return readable(normalize(win[i].w));
    }
    return readable(tok);
  }

  function cool(pos, until, grade) {
    const c = cools.get(pos);
    if (!c || c.until < until) cools.set(pos, { until, grade, score: Infinity });
  }

  function consider(now) {
    for (const [pos, since] of open) {
      if (now - since >= T.openMs) {
        open.delete(pos);
        cool(pos, since + T.openMs + T.acceptCoolMs, 'unanswered');
      }
    }
    if (now - lastAt < T.gapMs) return [];
    const win = inWindow(now);
    if (!win.length) return [];
    const recs = score(win);
    const all = [...recs.values()].sort((a, b) => b.score - a.score || a.slide.pos - b.slide.pos);
    const best = all.find((r) => r.slide.canShow === true);
    if (!best || !ready(best, now, recs)) return [];
    const pos = best.slide.pos;
    lastAt = now;
    open.set(pos, now);
    scoreAt.set(pos, best.score);
    return [{
      slide: best.slide,
      score: round(best.score),
      terms: best.terms.sort((a, b) => b.weight - a.weight).map((x) => ({ ...x, said: surface(x.said, win) })),
      runnerUps: all.filter((r) => r !== best).slice(0, 3).map((r) => ({ key: r.slide.key, score: round(r.score) })),
    }];
  }

  // text: one piece of recognised speech. An interim piece replaces the previous interim;
  // a final piece closes it.
  function hear(text, isFinal) {
    const now = clock.now();
    let ws = String(text || '').split(/\s+/).filter(Boolean);
    const low = ws.map((w) => normalize(w));
    const prev = lastFinal.words;
    // Some recognizers repeat the piece they just closed at the start of the next one...
    if (prev.length >= 3 && low.length >= prev.length && prev.every((w, i) => w === low[i])) {
      ws = ws.slice(prev.length);
    }
    if (isFinal) {
      const key = low.join(' ');
      // ...and some deliver a closed piece twice.
      const twice = !pending.length && key === lastFinal.key && now - lastFinal.t < T.dupFinalMs;
      if (ws.length && !twice) {
        words.push(...stamp(ws, now));
        lastFinal = { key, words: ws.map((w) => normalize(w)), t: now };
      }
      pending = [];
    } else {
      pending = stamp(ws, now);
    }
    return consider(now);
  }

  function setCurrent(pos) {
    const next = pos === undefined ? null : pos;
    if (current !== null && next !== current) cool(current, clock.now() + T.leftMs, 'left');
    current = next;
  }

  // grade: 'accept' | 'reject'; anything else (an expired or replaced card) cools like an accept.
  function answered(pos, grade) {
    const now = clock.now();
    open.delete(pos);
    if (grade === 'reject') {
      cools.set(pos, { until: now + T.rejectCoolMs, grade, score: scoreAt.has(pos) ? scoreAt.get(pos) : Infinity });
    } else {
      cools.set(pos, { until: now + T.acceptCoolMs, grade: grade || 'unanswered', score: Infinity });
    }
  }

  function windowText() {
    return inWindow(clock.now()).map((x) => x.w).join(' ');
  }

  return { hear, setCurrent, answered, windowText, tuning };
}
