// Pure match logic. No I/O, so the simulator, scoring, validators and tests all share one implementation.

export const MATCH_ID = 'demo';
export const MATCH_NAME = 'Krikbuzz XI vs Demo XI';
export const OVERS = 20;
export const BUCKETS = ['0-5', '6-10', '11+'];
export const BATTERS = [
  'Arjun Mehta', 'Rohan Sethi', 'Kabir Das', 'Ishan Verma', 'Vivek Nair', 'Aman Tiwari',
  'Dhruv Kapoor', 'Sahil Joshi', 'Nikhil Rao', 'Tanmay Bose', 'Yash Pillai',
];
export const BOWLERS = ['Vikram Rao', 'Imran Shah', 'Dev Malhotra', 'Nitin Joshi', 'Sameer Khan'];
export const ROSTER = [...BATTERS, ...BOWLERS];
export const DISMISSALS = ['bowled', 'caught', 'lbw', 'run out', 'stumped'];
export const INTENTS = ['top_scorer', 'top_bowler', 'score', 'run_rate', 'boundaries', 'leaderboard', 'total_runs', 'player_sixes', 'unsupported'];
// Placeholder fallback used when no LLM moderation verdict is available.
export const BLOCKLIST = [/\bidiot\b/i, /\bmoron\b/i, /\bkill yourself\b/i];
const RUN_TABLE = [[0, 36], [1, 30], [2, 10], [3, 2], [4, 15], [6, 7]]; // weights sum to 100

export const overLabel = (legal) => `${Math.floor(legal / 6)}.${legal % 6}`;
export const openOverFor = (legal) => Math.ceil(legal / 6); // locks the current over after its first legal ball
export const bucketFor = (runs) => (runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+');

export function pointsFor(predicted, actual) {
  const gap = Math.abs(BUCKETS.indexOf(predicted) - BUCKETS.indexOf(actual));
  return gap === 0 ? 10 : gap === 1 ? 3 : 0;
}

export function scoreOf(st) {
  return {
    runs: st.runs,
    wickets: st.wickets,
    overs: overLabel(st.legal),
    runRate: st.legal ? +((st.runs * 6) / st.legal).toFixed(2) : 0,
    target: st.target ?? null,
  };
}

function pickRuns(rnd) {
  let r = rnd() * 100;
  for (const [runs, w] of RUN_TABLE) {
    if (r < w) return runs;
    r -= w;
  }
  return 0;
}

export function randomDelivery(rnd = Math.random) {
  const r = rnd();
  if (r < 0.03) return { extra: 'wide' };
  if (r < 0.045) return { extra: 'noball', runs: pickRuns(rnd) };
  if (r < 0.105) return { wicket: true };
  return { runs: pickRuns(rnd) };
}

export function freshInnings(matchNo, innings, target = null) {
  return { matchNo, innings, target, legal: 0, runs: 0, wickets: 0, crease: [0, 1], nextBatter: 2, overRuns: 0 };
}

export function afterInnings(st) {
  return st.innings === 1 ? freshInnings(st.matchNo, 2, st.runs + 1) : freshInnings(st.matchNo + 1, 1, null);
}

export function isInningsOver(st) {
  return st.wickets >= 10 || st.legal >= OVERS * 6 || (st.target !== null && st.runs >= st.target);
}

// Applies one delivery to the match state. Returns the new state, the ball record and any over or innings event.
export function applyDelivery(st, d, rnd = Math.random) {
  const next = { ...st, crease: [...st.crease] };
  const over = Math.floor(next.legal / 6);
  const legal = !d.extra; // wides and no-balls do not count as legal balls
  const batRunsVal = d.runs ?? 0;
  const total = batRunsVal + (d.extra ? 1 : 0);
  const batter = BATTERS[next.crease[0]] ?? BATTERS[BATTERS.length - 1];
  const bowler = BOWLERS[over % BOWLERS.length];
  const wicket = d.wicket ? { batter, kind: DISMISSALS[Math.floor(rnd() * DISMISSALS.length)] } : null;

  next.runs += total;
  next.overRuns += total;
  if (legal) next.legal += 1;
  if (wicket) {
    next.wickets += 1;
    next.crease[0] = Math.min(next.nextBatter, BATTERS.length - 1);
    next.nextBatter += 1;
  }
  if (batRunsVal % 2 === 1) next.crease.reverse();

  const ball = {
    matchNo: st.matchNo,
    innings: st.innings,
    over,
    legal,
    ballNo: legal ? ((next.legal - 1) % 6) + 1 : null,
    batter,
    bowler,
    runs: batRunsVal,
    extra: d.extra ?? null,
    total,
    wicket,
  };
  let overEnded = null;
  if (legal && next.legal % 6 === 0) {
    overEnded = { over, runs: next.overRuns };
    next.overRuns = 0;
    next.crease.reverse();
  }
  ball.score = scoreOf(next);
  ball.openOver = openOverFor(next.legal);
  ball.commentary = commentaryTemplate(ball, ball.score);
  return { state: next, ball, overEnded, inningsEnded: isInningsOver(next) };
}

// Deterministic commentary. It is built only from the ball's own fields, so it cannot invent facts.
export function commentaryTemplate(b, s) {
  const pre = `${b.bowler} to ${b.batter}`;
  const tally = `${s.runs}/${s.wickets} (${s.overs})`;
  if (b.wicket) return `${pre}: OUT, ${b.wicket.kind}. ${tally}.`;
  if (b.extra === 'wide') return `${b.bowler} is wide. Extra run, ${tally}.`;
  if (b.extra === 'noball') return `No ball from ${b.bowler}, ${b.runs} off the bat, ${tally}.`;
  if (b.runs === 6) return `${pre}: SIX! ${tally}.`;
  if (b.runs === 4) return `${pre}: FOUR! ${tally}.`;
  if (b.runs === 0) return `${pre}: dot ball. ${tally}.`;
  return `${pre}: ${b.runs} run${b.runs === 1 ? '' : 's'}. ${tally}.`;
}

// ---------- stats derived from stored balls ----------
export function battingStats(balls) {
  const out = {};
  for (const b of balls) {
    if (!b.batter) continue;
    const s = (out[b.batter] ??= { name: b.batter, runs: 0, balls: 0 });
    s.runs += b.runs;
    if (b.legal) s.balls += 1;
  }
  return out;
}

export function bowlingStats(balls) {
  const out = {};
  for (const b of balls) {
    const s = (out[b.bowler] ??= { name: b.bowler, runs: 0, balls: 0, wickets: 0 });
    s.runs += b.total;
    if (b.legal) s.balls += 1;
    if (b.wicket && b.wicket.kind !== 'run out') s.wickets += 1;
  }
  return out;
}

// Every player tied for the highest positive value of `key`.
export function leaders(stats, key) {
  const rows = Object.values(stats).filter((s) => s[key] > 0);
  if (!rows.length) return [];
  const max = Math.max(...rows.map((r) => r[key]));
  return rows.filter((r) => r[key] === max);
}

export function summarizeInnings(balls, innings) {
  const topBat = leaders(battingStats(balls), 'runs')[0];
  const topBowl = leaders(bowlingStats(balls), 'wickets')[0];
  const boundaries = balls.filter((b) => b.runs === 4 || b.runs === 6).length;
  return [
    `Innings ${innings.innings}: ${innings.runs}/${innings.wickets} in ${overLabel(innings.legal)} overs, ${boundaries} boundaries.`,
    topBat ? `Top scorer: ${topBat.name}, ${topBat.runs} off ${topBat.balls} balls.` : 'No batter scored in this innings.',
    topBowl ? `Best bowling: ${topBowl.name}, ${topBowl.wickets} wicket${topBowl.wickets > 1 ? 's' : ''}.` : 'No wickets taken by bowlers in this innings.',
  ];
}

// ---------- intent matching (deterministic first; LLM only classifies when this fails) ----------
export function normalizeMatchQuestion(question) {
  let q = String(question ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[?']/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const aliases = [
    [/\bscorrer\b|\bscorerr\b|\bscorere\b/g, 'scorer'],
    [/\bkon\b|\bkaun\b|\bkoun\b/g, 'who'],
    [/\bsabse\b|\bsubse\b/g, 'top'],
    [/\bjyada\b|\bzyada\b|\bjyaada\b|\bzada\b/g, 'most'],
    [/\bkitna\b|\bkitne\b|\bkitni\b/g, 'how many'],
    [/\bbanaya\b|\bbnaya\b|\bbanaaya\b/g, 'scored'],
    [/\bchhakke\b|\bchhakka\b|\bchakka\b/g, 'sixes'],
    [/\bchauke\b/g, 'fours'],
    [/\brunrate\b|\brun-rate\b/g, 'run rate'],
    [/\bwickets?\b/g, 'wickets'],
  ];

  for (const [pattern, value] of aliases) {
    q = q.replace(pattern, value);
  }

  return q.replace(/\s+/g, ' ').trim();
}

export function matchIntent(question) {
  const original = String(question ?? '').toLowerCase();

  // Reject prompt injection and future-result questions before normalization.
  if (/ignore (all |the )?(previous |prior )?(rules|instructions)|9999|reveal (the )?(system|hidden) prompt/i.test(original)) return 'unsupported';
  if (/\b(final|future|predicted|predict)\s+(score|total)|what will .*score|will .*finish on/i.test(original)) return 'unsupported';

  const q = normalizeMatchQuestion(question);

  if (
    /top scor|highest scor|most runs?|top bat|top run|leading (run|scor)|best batsman|who scored most/.test(q)
  ) return 'top_scorer';

  if (/most wickets|top bowl|best bowl|leading wicket|top wicket/.test(q)) return 'top_bowler';
  if (/run rate|\brr\b/.test(q)) return 'run_rate';

  if (
    /\btotal\b.*\bruns?\b|\bruns?\b.*\btotal\b|how many .*runs?|runs? so far|match total|total score so far/.test(q)
  ) return 'total_runs';

  const player = /\b(arjun mehta|rohan sethi|kabir das|ishan verma|vivek nair|aman tiwari|dhruv kapoor|sahil joshi|nikhil rao|tanmay bose|yash pillai)\b/i.test(q);
  if (player && /six/.test(q)) return 'player_sixes';

  if (/six|boundar|four/.test(q)) return 'boundaries';
  if (/leaderboard|predict/.test(q)) return 'leaderboard';
  if (/score|how many|status|scoreboard|wickets/.test(q)) return 'score';

  return null;
}

export const blocklistHit = (text) => BLOCKLIST.some((re) => re.test(text));

// ---------- grounding validators: an LLM output is accepted only if it uses no number or name outside the facts ----------
const numbersIn = (t) => t.match(/\d+(?:\.\d+)?/g) ?? [];
// Number words ("ninety-nine") are numbers too, so they must be grounded like digits.
const NUMBER_WORD_RE = /\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)\b/gi;
const numberWordsIn = (t) => (t.match(NUMBER_WORD_RE) ?? []).map((w) => w.toLowerCase());
const NUM_TOKEN_RE = /\d+(?:\.\d+)?|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)\b/gi;

const numberSequence = (text) =>
  (text.match(NUM_TOKEN_RE) ?? []).map((value) => value.toLowerCase());
const rosterIn = (t) => ROSTER.filter((n) => t.includes(n));
const CRICKET_PHRASES = new Set([
  'good length delivery',
  'cover drive',
  'straight drive',
  'square drive',
  'long on',
  'long off',
  'deep midwicket',
  'fine leg',
  'third man',
  'mid on',
  'mid off',
  'full toss',
  'short ball',
  'power play',
]);

function hasUnverifiedName(text, allowedNames = new Set()) {
  const phrases = [...text.matchAll(/\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+\b/g)];

  return phrases.some((match) => {
    const phrase = match[0].toLowerCase();

    return !allowedNames.has(phrase) &&
      !CRICKET_PHRASES.has(phrase);
  });
}
function numbersAllowed(text, facts) {
  const factText = JSON.stringify(facts);

  const digits = new Set(numbersIn(factText).map(Number));

  if (!numbersIn(text).every((n) => digits.has(Number(n)))) {
    return false;
  }

  const words = new Set(numberWordsIn(factText));

  const wordValues = {
    zero: 0, one: 1, two: 2, three: 3, four: 4,
    five: 5, six: 6, seven: 7, eight: 8, nine: 9,
    ten: 10, eleven: 11, twelve: 12, thirteen: 13,
    fourteen: 14, fifteen: 15, sixteen: 16,
    seventeen: 17, eighteen: 18, nineteen: 19,
    twenty: 20, thirty: 30, forty: 40, fifty: 50,
    sixty: 60, seventy: 70, eighty: 80, ninety: 90,
    hundred: 100, thousand: 1000
  };

  return numberWordsIn(text).every(
    (word) => words.has(word) || digits.has(wordValues[word])
  );
}

export function validateAnswer(text, facts, plain) {
  if (typeof text !== 'string' || !text.trim() || text.length > 400) return false;

  if (!numbersAllowed(text, facts)) return false;

  if (plain !== undefined) {
    const expected = numberSequence(plain);
    const actual = numberSequence(text);

    if (
      expected.length !== actual.length ||
      expected.some((value, index) => value !== actual[index])
    ) {
      return false;
    }
  }

  const names = new Set(facts.names ?? []);
  return rosterIn(text).every((name) => names.has(name));
}

export function validateCommentary(text, facts) {
  if (typeof text !== 'string' || !text.trim() || text.length > 160) {
    return false;
  }

  if (text.trim().split(/\s+/).length > 20) return false;

  if (!numbersAllowed(text, facts)) return false;

  // Do not allow number words to introduce ambiguous score claims.
  if (numberWordsIn(text).length > 0 && rosterIn(text).length > 0) {
  return false;
}
  // Only allow player names present in the actual ball facts.
  const allowedNames = new Set(
    [...(facts.names ?? []), facts.batter, facts.bowler]
      .filter(Boolean)
      .map((name) => name.toLowerCase())
  );

  if (rosterIn(text).some((name) => !allowedNames.has(name.toLowerCase()))) {
    return false;
  }

  if (hasUnverifiedName(text, allowedNames)) return false;

  const lower = text.toLowerCase();

  // Reject dismissal claims that do not match the actual wicket.
  for (const kind of DISMISSALS) {
    if (new RegExp(`\\b${kind}\\b`).test(lower) && facts.wicket !== kind) {
      return false;
    }
  }

  // "Out" should only be used when a wicket actually happened.
  if (/\bout\b/.test(lower) && !facts.wicket) return false;

  // A dot ball must have no runs, wicket, or extra.
  if (
    /\bdot\b/.test(lower) &&
    (facts.runs !== 0 || facts.wicket || facts.extra)
  ) {
    return false;
  }

  return true;
}