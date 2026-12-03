// matcher.js — turns "computer, show the land Gini table" into a slide.
//
// Nothing here calls a model or the network. The language work happens earlier,
// when the deck is indexed (captions, the ways someone might ask for a slide,
// likely mishearings). In class the matcher only has to be instant and predictable,
// and to know when it has no good answer, because that becomes a gap-log entry.

const STOP = new Set(`a an the of on in at to for from by with about into over and or but is are was were be
  this that these those it its we i you our my your they them he she his her me us do does did has have had
  slide slides one ones page deck please thing stuff again now just so then there here which what when
  who how why show showing shows shown look see says say talk talked talking called has got get go going
  can could would should will lets let s t d ll re ve m not no yes okay ok uh um like kind sort really
  each every all any some both`
  .split(/\s+/));

const NUMBER_WORDS = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50 };
const ORDINALS = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8,
  ninth: 9, tenth: 10, eleventh: 11, twelfth: 12, thirteenth: 13, fourteenth: 14, fifteenth: 15,
  sixteenth: 16, seventeenth: 17, eighteenth: 18, nineteenth: 19, twentieth: 20, thirtieth: 30 };

// "chart", "graph" and "map" mostly say what kind of slide is wanted, not what it is about.
const KIND_WORDS = { table: 'table', figure: 'figure', chart: 'figure', graph: 'figure', plot: 'figure',
  diagram: 'figure', map: 'figure', picture: 'figure', image: 'figure', photo: 'figure', regression: 'table' };

// "where were the missions" is a request for a map.
const QUERY_ALIAS = { where: 'map', locat: 'map', location: 'map' };

// Words about the form of a slide rather than its subject. They count, lightly.
const GENERIC = new Set(`comparison compare question example data number quote list clip video exercise
  discussion result stat statistic summary overview side versu vs part section point story case
  explanation definition reason argument`.split(/\s+/));

// cues: things people say when a slide is relevant, written when the deck is ranked.
const FIELD_WEIGHT = { learned: 4, label: 3.5, title: 3, asks: 3, cues: 3, caption: 2, syn: 1.5, text: 1, deck: 0.6 };
const PHRASE_FIELDS = ['learned', 'title', 'asks', 'cues', 'caption', 'text'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// Share of the request (weighted by how rare each word is) that a slide must account for.
// On the ECON 124 test requests, right answers scored 0.77 or more and requests for
// things the library lacks scored 0.63 or less.
export const JUMP_COVERAGE = 0.7;

export function normalize(s) {
  return String(s || '')
    // "US" must not collapse into the pronoun "us"
    .replace(/\bU\.S\.(?:A\.)?|\bUSA?\b/g, ' unitedstates ')
    .replace(/\bunited states( of america)?\b/gi, ' unitedstates ')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[’']s\b/g, '')
    .replace(/(\d),(\d{3})/g, '$1$2')
    .replace(/[^a-z0-9.\s]/g, ' ')
    .replace(/\.(?!\d)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stem(w) {
  if (w.length <= 3 || /\d/.test(w)) return w;
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y';
  if (w.endsWith('sses')) return w.slice(0, -2);
  if (w.endsWith('s') && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1);
  if (w.endsWith('ing') && w.length > 5) return w.slice(0, -3);
  if (w.endsWith('ed') && w.length > 4) return w.slice(0, -2);
  return w;
}

// Speech recognition writes "table two", "I S I" and "twenty twenty"; the index has "table 2" and "ISI".
function spokenForms(text) {
  let s = ' ' + text + ' ';
  s = s.replace(/ ((?:[a-z] ){1,5}[a-z]) /g, (m, run) => ' ' + run.replace(/ /g, '') + ' ');
  s = s.replace(/ (twenty|thirty|forty|fifty) (one|two|three|four|five|six|seven|eight|nine)(?= )/g,
    (m, a, b) => ` ${NUMBER_WORDS[a] + NUMBER_WORDS[b]}`);
  s = s.replace(/ ([a-z]+)(?= )/g, (m, w) => (w in NUMBER_WORDS && w !== 'one' ? ` ${NUMBER_WORDS[w]}` : m));
  s = s.replace(/ (table|figure|slide|page|panel) one(?= )/g, ' $1 1');
  s = s.replace(/ (\d+) point (\d+)(?= )/g, ' $1.$2');
  return s.trim();
}

function applyHears(text, hears) {
  let s = ' ' + text + ' ';
  for (const [right, wrongs] of Object.entries(hears || {})) {
    for (const wrong of wrongs) {
      const w = normalize(wrong);
      if (w) s = s.split(` ${w} `).join(` ${right} `);
    }
  }
  return s.trim();
}

export function tokenize(text, hears) {
  const s = applyHears(spokenForms(normalize(text)), hears);
  return s.split(' ').filter((w) => w && !STOP.has(w)).map(stem).filter((w) => w.length > 1 || /\d/.test(w));
}

function queryTokens(text, hears) {
  return [...new Set(tokenize(text, hears).map((t) => QUERY_ALIAS[t] || t))];
}

function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

const labelKey = (s) => normalize(s).replace(/\bpoint\b/g, '').replace(/[^a-z0-9]/g, '').replace(/^fig(ure)?/, 'figure');

// ---------------------------------------------------------------- index

export function buildIndex(course, learned = {}) {
  const hears = course.hears || {};
  const slides = [];
  course.decks.forEach((deck, deckIdx) => {
    deck.slides.forEach((s) => {
      const key = `${deck.id}/${s.n}`;
      const raw = {
        learned: (learned[key] || []).join(' . '),
        label: s.label || '',
        title: s.title || '',
        asks: (s.asks || []).join(' . '),
        caption: s.caption || '',
        syn: s.syn || '',
        text: s.text || '',
        deck: `${deck.label} ${deck.title || ''}`,
        // last, so the fields every older deck has keep their order
        cues: (s.cues || []).join(' . '),
      };
      const fields = {};
      const seq = {};
      for (const [name, value] of Object.entries(raw)) {
        const toks = tokenize(value, hears);
        const tf = new Map();
        for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
        fields[name] = tf;
        if (PHRASE_FIELDS.includes(name)) seq[name] = ' ' + toks.join(' ') + ' ';
      }
      slides.push({
        key, deckIdx, deckId: deck.id, deckLabel: deck.label, date: deck.date || '', n: s.n, img: s.img,
        title: s.title || (s.caption || '').split(/[.:]/)[0] || `Slide ${s.n}`,
        kind: s.kind || 'text', label: s.label || '', labelKey: s.label ? labelKey(s.label) : '',
        partial: !!s.partial, skip: !!s.skip, caption: s.caption || '', fields, seq, pos: slides.length,
        len: [...fields.text.values()].reduce((a, b) => a + b, 0),
      });
    });
  });

  const df = new Map();
  for (const s of slides) {
    if (s.skip) continue;
    const seen = new Set();
    for (const tf of Object.values(s.fields)) for (const t of tf.keys()) seen.add(t);
    for (const t of seen) df.set(t, (df.get(t) || 0) + 1);
  }
  const N = slides.filter((s) => !s.skip).length;
  const idf = (t) => Math.log(1 + (N - (df.get(t) || 0) + 0.5) / ((df.get(t) || 0) + 0.5));
  const idfMax = Math.log(1 + (N + 0.5) / 0.5);
  const avgLen = slides.reduce((a, s) => a + s.len, 0) / Math.max(1, slides.length);
  return { course, slides, df, idf, idfMax, avgLen, hears, vocab: [...df.keys()] };
}

// A request word the deck has never seen: is it a near-miss of one it has?
export function resolveTerm(index, t) {
  if (index.df.has(t)) return { term: t, weight: 1 };
  if (/\d/.test(t) || t.length < 4) return null;
  const max = t.length >= 7 ? 2 : 1;
  let best = null;
  for (const v of index.vocab) {
    if (/\d/.test(v) || v.length < 4 || v[0] !== t[0]) continue;
    const d = editDistance(t, v, max);
    if (d <= max && (!best || d < best.d || (d === best.d && index.df.get(v) > index.df.get(best.term)))) {
      best = { term: v, d };
    }
  }
  return best ? { term: best.term, weight: best.d === 1 ? 0.85 : 0.7, heardAs: t } : null;
}

// ---------------------------------------------------------------- search

export function search(index, request, ctx = {}) {
  const current = ctx.current ?? null; // slide the room is looking at
  const norm = applyHears(spokenForms(normalize(request)), index.hears);
  const live = index.slides.filter((s) => !s.skip);

  // "Table 2.3", "figure 1 point 7": a slide's own label is an exact address.
  const lab = norm.match(/\b(table|figure|fig|chart|map|panel) ((?:[a-h] ?)?\d{1,2}(?:\.\d{1,2})?|[a-h])\b/);
  if (lab) {
    const want = labelKey(lab[1] + lab[2]);
    const hits = live.filter((s) => s.labelKey === want);
    if (hits.length) {
      hits.sort((a, b) => (b.deckIdx === current?.deckIdx) - (a.deckIdx === current?.deckIdx) || a.pos - b.pos);
      return verdict(request, hits.map((s) => ({ slide: s, score: 99, coverage: 1, matched: [s.label], missing: [] })));
    }
  }

  // "the September 24 lecture", "October first": open that day's deck.
  const day = norm.match(new RegExp(`\\b(${MONTHS.join('|')})[a-z]* (\\d{1,2}|[a-z]+)(?:st|nd|rd|th)?\\b`));
  if (day) {
    const d = /^\d/.test(day[2]) ? parseInt(day[2], 10) : ORDINALS[day[2]];
    const mm = String(MONTHS.indexOf(day[1]) + 1).padStart(2, '0');
    const first = d && live.find((s) => s.date.slice(5) === `${mm}-${String(d).padStart(2, '0')}` && s.n === 1);
    const rest = tokenize(norm.replace(day[0], ' '), index.hears).filter((t) => !['lecture', 'class', 'session', 'day'].includes(t));
    if (first && rest.length === 0) {
      return verdict(request, [{ slide: first, score: 99, coverage: 1, matched: [first.deckLabel], missing: [] }]);
    }
  }

  const qTokens = queryTokens(norm, index.hears);
  const terms = qTokens.map((t) => {
    const kind = KIND_WORDS[t] || null;
    const r = resolveTerm(index, t);
    // A word the whole library has never seen is the strongest sign the slide does not exist.
    const base = r ? index.idf(r.term) : index.idfMax * 1.5;
    return { said: t, term: r?.term || null, fuzzy: r?.weight ?? 0, kind,
      // kind words and form words are cheap to say and match many slides: count them, but lightly
      weight: kind || GENERIC.has(t) ? Math.min(base, 1.2) : base };
  });
  const total = terms.reduce((a, t) => a + t.weight, 0);
  if (!terms.length || total === 0) return verdict(request, [], terms);

  const results = [];
  for (const s of live) {
    let score = 0, got = 0;
    const matched = [], missing = [];
    for (const t of terms) {
      let best = 0, sum = 0;
      if (t.term) {
        for (const [name, tf] of Object.entries(s.fields)) {
          const f = tf.get(t.term);
          if (!f) continue;
          // Body text gets less credit per word on a dense page, so a reference sheet
          // that mentions everything does not answer every request.
          const sat = name === 'text'
            ? Math.min(1, (1.1 * f) / (f + 0.6 + s.len / index.avgLen))
            : 1 - Math.pow(0.5, f);
          const v = FIELD_WEIGHT[name] * sat * t.fuzzy;
          sum += v;
          if (v > best) best = v;
        }
      }
      const kindHit = t.kind && s.kind === t.kind;
      if (best > 0 || kindHit) {
        score += t.weight * (best + 0.3 * (sum - best) + (kindHit ? 0.8 : 0));
        got += t.weight * (best > 0 ? Math.max(t.fuzzy, 0.7) : 1);
        matched.push(t.said);
      } else {
        missing.push(t.said);
      }
    }
    if (!matched.length) continue;
    // Words that sit next to each other in the request and on the slide are worth more than the same words scattered.
    for (let i = 0; i + 1 < terms.length; i++) {
      const a = terms[i].term, b = terms[i + 1].term;
      if (!a || !b) continue;
      const pair = ` ${a} ${b} `;
      for (const name of PHRASE_FIELDS) {
        if (s.seq[name].includes(pair)) {
          score += 0.35 * FIELD_WEIGHT[name] * (terms[i].weight + terms[i + 1].weight);
          break;
        }
      }
    }
    const coverage = got / total;
    let rank = score * coverage * coverage;
    if (s.partial) rank *= 0.8;
    if (current && s.deckIdx === current.deckIdx) rank *= 1.08;
    results.push({ slide: s, score: rank, coverage, matched, missing });
  }
  results.sort((a, b) => b.score - a.score || a.slide.pos - b.slide.pos);
  return verdict(request, results.slice(0, ctx.limit || 8), terms);
}

function verdict(request, results, terms = []) {
  const best = results[0] || null;
  const ok = !!best && best.coverage >= JUMP_COVERAGE;
  return {
    request,
    found: ok,
    best: ok ? best : null,
    // close runners-up, offered as "the other one"
    others: ok ? results.slice(1).filter((r) => r.coverage >= JUMP_COVERAGE && r.score >= best.score * 0.45).slice(0, 4) : [],
    nearest: results.slice(0, 3),
    ranked: results,
    unknown: terms.filter((t) => !t.term && !t.kind).map((t) => t.said),
  };
}

// ---------------------------------------------------------------- commands

const LEAD_IN = /^(?:(?:please|now|ok|okay|so|and|then|hey|uh|um|can you|could you|would you|will you|lets|let us|i want to|i want|i would like to|we need to|we should)\s+)+/;
const FIND_VERB = /^(?:show me|show us|show|jump back to|jump to|jump|go back to|go to|go|back to|pull up|bring up|put up|bring back|open up|open|find me|find|display|take me to|take us to|see|look at|switch to|give me|give us|where is|what about|search for|search)\s+/;
const FIND_FILLER = /^(?:the |that |a |an |my |our |me |us )?(?:(?:slide|slides|one|page|part|thing) )?(?:on |about |with |for |where |that shows |showing |of |called |titled )?(?:the )?/;

const NOT_A_REQUEST = /^(is|are|was|were|shows|showed|says|said|can|could|will|would|has|had|does|did|science|scientist|model|program|screen|lab|here|there|and|or|but|that|which|in|at)\b/;

// The words that follow the wake word, or null when it was not said.
export function afterWake(raw, wake = 'computer') {
  const s = normalize(raw);
  const w = normalize(wake);
  if (!s || !w) return null;
  const at = s.lastIndexOf(w);
  if (at === -1 || (at > 0 && s[at - 1] !== ' ')) return null;
  const after = s.slice(at + w.length);
  if (after !== '' && !/^s?( |$)/.test(after)) return null;
  return after.replace(/^s?\s*/, '');
}

// Returns null when the words are not addressed to the clicker.
export function parseCommand(raw, opts = {}) {
  const { wake = 'computer', needWake = true } = opts;
  let s = normalize(raw);
  if (!s) return null;
  const rest = afterWake(raw, wake);
  if (rest !== null) s = rest;
  else if (needWake) return null;
  s = spokenForms(s.replace(LEAD_IN, ''));
  if (!s) return null;
  // Someone talking *about* computers runs on; a command is short.
  if (needWake && s.split(' ').length > 16) return null;
  // A request abandoned halfway: "show the land… never mind".
  if (/(^| )(never ?mind|cancel( that)?|scratch that|forget (it|that))$/.test(s)) return { type: 'cancel' };

  if (/^(next|next slide|next one|forward|go forward|advance|keep going|continue)$/.test(s)) return { type: 'next' };
  if (/^(previous|previous slide|previous one|back|back one|go back one|back a slide|go back a slide|back up)$/.test(s)) return { type: 'prev' };
  if (/^(return|go back|take me back|take us back|back to where (i|we) (was|were)|(go )?back to (my|the|our) (slides|lecture|deck|place)|where (was i|were we)|resume)$/.test(s)) return { type: 'return' };
  if (/^((go to |jump to )?(the )?(first slide|start|beginning|top))$/.test(s)) return { type: 'first' };
  if (/^((go to |jump to )?(the )?(last slide|final slide|end))$/.test(s)) return { type: 'last' };
  let m = s.match(/^(?:go to |jump to |show |open |show me )?(?:slide|page)(?: number)? (\d{1,3})$/);
  if (m) return { type: 'goto', n: parseInt(m[1], 10) };
  if (/^(no )?(not that one|(the )?other one|another one|next match|next result|wrong one|wrong slide|try again|(the )?next one like that)$/.test(s)) return { type: 'other' };
  if (/^(overview|show all slides|all slides|show everything|grid|thumbnails)$/.test(s)) return { type: 'overview' };
  if (/^(stop listening|mic off|microphone off|mute|go to sleep)$/.test(s)) return { type: 'mute' };
  m = s.match(/^(?:note|make a note|flag|log|remember|remind me|i need|we need|missing|add)(?: that| this| to)?(?: i need| we need)?\s+(.+)$/);
  if (m) return { type: 'note', text: readable(m[1]) };

  if (!needWake && /^\d{1,3}$/.test(s)) return { type: 'goto', n: parseInt(s, 10) };
  const verb = s.match(FIND_VERB);
  // "the computer shows us that..." is a sentence, not a request
  if (needWake && !verb && (s.split(' ').length > 10 || NOT_A_REQUEST.test(s))) return null;
  let q = verb ? s.slice(verb[0].length) : s;
  q = q.replace(FIND_FILLER, '').trim();
  if (!q) return null;
  return { type: 'find', query: readable(q), explicit: !!verb };
}

// Undo the one internal spelling before the words are shown or stored.
const readable = (s) => s.replace(/\bunitedstates\b/g, 'US');
