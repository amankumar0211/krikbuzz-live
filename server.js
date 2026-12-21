// Krikbuzz Live backend: auth, matches, predictions, chat, grounded "ask",
// a ball simulator that loops forever, and a WebSocket hub with replay.
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MATCH_ID = 'demo';
const MATCH_NAME = 'Krikbuzz XI vs Demo XI';
const OVERS = 20;
const BUCKETS = ['0-5', '6-10', '11+'];
const RATE = { max: 5, windowMs: 10_000 };
const SECRET = process.env.TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS || 'admin@krikbuzz.dev').split(',').map((e) => e.trim().toLowerCase())
);
// Placeholder fallback moderation. In production, call an LLM classifier first and use this list only when it fails.
const BLOCKLIST = [/\bidiot\b/i, /\bmoron\b/i, /\bkill yourself\b/i];
const BATTERS = [
  'Arjun Mehta', 'Rohan Sethi', 'Kabir Das', 'Ishan Verma', 'Vivek Nair', 'Aman Tiwari',
  'Dhruv Kapoor', 'Sahil Joshi', 'Nikhil Rao', 'Tanmay Bose', 'Yash Pillai',
];
const BOWLERS = ['Vikram Rao', 'Imran Shah', 'Dev Malhotra', 'Nitin Joshi', 'Sameer Khan'];
const DISMISSALS = ['bowled', 'caught', 'lbw', 'run out', 'stumped'];
const RUN_TABLE = [[0, 36], [1, 30], [2, 10], [3, 2], [4, 15], [6, 7]]; // weights sum to 100

// ---------- storage (in memory; these maps are the seam for Postgres) ----------
const users = new Map();          // id -> user
const userByEmail = new Map();    // email -> id
const predictions = new Map();    // `${matchNo}:${innings}:${over}:${userId}` -> prediction
const chatLog = [];
const chatHits = new Map();       // userId -> [timestamps]
const balls = [];                 // balls[i].seq === i + 1
const summaries = [];
const clients = new Set();        // open WebSocket clients
let seq = 0;
let matchNo = 1;
let inn = newInnings(1, null);
let tickTimer = null;
let heartbeat = null;
let wss = null;

function newInnings(number, target) {
  return { innings: number, target, legal: 0, runs: 0, wickets: 0, crease: [0, 1], nextBatter: 2, overRuns: 0 };
}

// ---------- scoring helpers ----------
const overLabel = (legal) => `${Math.floor(legal / 6)}.${legal % 6}`;
const openOver = () => Math.ceil(inn.legal / 6); // the over that will be bowled next
function scoreOf(i) {
  return {
    runs: i.runs,
    wickets: i.wickets,
    overs: overLabel(i.legal),
    runRate: i.legal ? +((i.runs * 6) / i.legal).toFixed(2) : 0,
    target: i.target,
  };
}
const bucketFor = (runs) => (runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+');
function pointsFor(predicted, actual) {
  const gap = Math.abs(BUCKETS.indexOf(predicted) - BUCKETS.indexOf(actual));
  return gap === 0 ? 10 : gap === 1 ? 3 : 0;
}

function battingStats(list) {
  const out = {};
  for (const b of list) {
    const s = (out[b.batter] ??= { name: b.batter, runs: 0, balls: 0 });
    s.runs += b.runs;
    if (b.legal) s.balls += 1;
  }
  return out;
}
function bowlingStats(list) {
  const out = {};
  for (const b of list) {
    const s = (out[b.bowler] ??= { name: b.bowler, runs: 0, balls: 0, wickets: 0 });
    s.runs += b.total;
    if (b.legal) s.balls += 1;
    if (b.wicket && b.wicket.kind !== 'run out') s.wickets += 1;
  }
  return out;
}
// Returns every player tied for the highest positive value of `key`.
function leaders(stats, key) {
  const rows = Object.values(stats).filter((s) => s[key] > 0);
  if (!rows.length) return [];
  const max = Math.max(...rows.map((r) => r[key]));
  return rows.filter((r) => r[key] === max);
}

// ---------- ball simulator ----------
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
function batRuns() {
  let r = Math.random() * 100;
  for (const [runs, w] of RUN_TABLE) {
    if (r < w) return runs;
    r -= w;
  }
  return 0;
}
function deliver() {
  const r = Math.random();
  if (r < 0.03) return { extra: 'wide' };
  if (r < 0.045) return { extra: 'noball', runs: batRuns() };
  if (r < 0.105) return { wicket: true };
  return { runs: batRuns() };
}
function swapCrease() {
  inn.crease.reverse();
}

// Produces one delivery, stores it, and fans it out. Called by the timer and by admin simulate.
export function tick() {
  const d = deliver();
  const over = Math.floor(inn.legal / 6);
  const bowler = BOWLERS[over % BOWLERS.length];
  const batter = BATTERS[inn.crease[0]];
  const legal = !d.extra;
  const batRunsVal = d.runs ?? 0;
  const total = batRunsVal + (d.extra ? 1 : 0);
  const wicket = d.wicket ? { batter, kind: pick(DISMISSALS) } : null;

  inn.runs += total;
  inn.overRuns += total;
  if (legal) inn.legal += 1;
  if (wicket) {
    inn.wickets += 1;
    inn.crease[0] = inn.nextBatter;
    inn.nextBatter += 1;
  }
  if (batRunsVal % 2 === 1) swapCrease();

  const ball = {
    seq: ++seq,
    matchNo,
    innings: inn.innings,
    over,
    legal,
    ballNo: legal ? ((inn.legal - 1) % 6) + 1 : null,
    batter,
    bowler,
    runs: batRunsVal,
    extra: d.extra ?? null,
    total,
    wicket,
    ts: Date.now(),
  };
  ball.score = scoreOf(inn);
  ball.openOver = openOver();
  ball.commentary = commentary(ball, ball.score);
  balls.push(ball);
  broadcast({ type: 'ball', ...ball });

  if (legal && inn.legal % 6 === 0) {
    settleOver(over, inn.overRuns);
    inn.overRuns = 0;
    swapCrease();
  }
  if (inn.wickets >= 10 || inn.legal >= OVERS * 6 || (inn.target !== null && inn.runs >= inn.target)) {
    endInnings();
  }
  return ball;
}

// Commentary is built only from the ball's own fields, so it cannot invent facts.
function commentary(b, s) {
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

function settleOver(over, runs) {
  const actual = bucketFor(runs);
  let changed = false;
  for (const p of predictions.values()) {
    if (p.matchNo === matchNo && p.innings === inn.innings && p.over === over && p.status === 'open') {
      p.actual = actual;
      p.runs = runs;
      p.points = pointsFor(p.bucket, actual);
      p.status = 'scored';
      changed = true;
    }
  }
  if (changed) broadcast({ type: 'leaderboard', leaderboard: leaderboard() });
}

function endInnings() {
  const done = inn;
  for (const p of predictions.values()) {
    if (p.matchNo === matchNo && p.innings === done.innings && p.status === 'open') p.status = 'void';
  }
  const summary = summarize(done);
  summaries.push(summary);
  broadcast({ type: 'innings_end', summary });
  if (done.innings === 1) {
    inn = newInnings(2, done.runs + 1);
  } else {
    const finished = matchNo;
    matchNo += 1;
    inn = newInnings(1, null);
    broadcast({ type: 'match_end', matchNo: finished });
  }
}

// Three highlights computed from stored balls only.
function summarize(done) {
  const mine = balls.filter((b) => b.matchNo === matchNo && b.innings === done.innings);
  const topBat = leaders(battingStats(mine), 'runs')[0];
  const topBowl = leaders(bowlingStats(mine), 'wickets')[0];
  const boundaries = mine.filter((b) => b.runs === 4 || b.runs === 6).length;
  return {
    matchNo,
    innings: done.innings,
    highlights: [
      `Innings ${done.innings}: ${done.runs}/${done.wickets} in ${overLabel(done.legal)} overs, ${boundaries} boundaries.`,
      topBat ? `Top scorer: ${topBat.name}, ${topBat.runs} off ${topBat.balls} balls.` : 'No batter scored in this innings.',
      topBowl ? `Best bowling: ${topBowl.name}, ${topBowl.wickets} wicket${topBowl.wickets > 1 ? 's' : ''}.` : 'No wickets taken by bowlers in this innings.',
    ],
  };
}

function leaderboard() {
  const rows = new Map();
  for (const p of predictions.values()) {
    if (p.matchNo !== matchNo) continue;
    const row = rows.get(p.userId) ?? {
      userId: p.userId, name: users.get(p.userId)?.name ?? 'Fan', points: 0, predictions: 0, settled: 0, void: 0, exact: 0,
    };
    row.predictions += 1;
    if (p.status === 'scored') {
      row.settled += 1;
      row.points += p.points;
      if (p.points === 10) row.exact += 1;
    }
    if (p.status === 'void') row.void += 1;
    rows.set(p.userId, row);
  }
  return [...rows.values()].sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));
}

// ---------- grounded "Ask the match" ----------
// Every number comes from computed stats over stored balls. Anything else is refused.
export function answer(question) {
  const q = question.toLowerCase();
  const mine = balls.filter((b) => b.matchNo === matchNo);
  if (mine.length === 0) return 'No deliveries have been bowled yet, so I have nothing to report.';
  const sc = scoreOf(inn);

  if (/top scor|highest scor|most runs|top bat|top run|leading (run|scor)/.test(q)) {
    const top = leaders(battingStats(mine), 'runs');
    if (!top.length) return 'No batter has scored a run yet.';
    return `${top.map((p) => p.name).join(' and ')}: ${top[0].runs} runs off ${top[0].balls} balls, the top scorer so far in this match.`;
  }
  if (/most wickets|top bowl|best bowl|leading wicket|top wicket/.test(q)) {
    const top = leaders(bowlingStats(mine), 'wickets');
    if (!top.length) return 'No bowler has taken a wicket yet.';
    return `${top.map((p) => p.name).join(' and ')}: ${top[0].wickets} wicket${top[0].wickets > 1 ? 's' : ''} so far.`;
  }
  if (/run rate|\brr\b/.test(q)) {
    return `Innings ${inn.innings} run rate is ${sc.runRate.toFixed(2)}: ${sc.runs} runs in ${sc.overs} overs.`;
  }
  if (/six|boundar|four/.test(q)) {
    const sixes = mine.filter((b) => b.runs === 6).length;
    const fours = mine.filter((b) => b.runs === 4).length;
    return `So far in this match there have been ${fours} fours and ${sixes} sixes.`;
  }
  if (/leaderboard|predict/.test(q)) {
    const lb = leaderboard();
    if (!lb.length) return 'Nobody has placed a prediction in this match yet.';
    return `${lb[0].name} leads the prediction board with ${lb[0].points} points.`;
  }
  if (/score|how many|status|scoreboard|wickets/.test(q)) {
    return `Innings ${inn.innings}: ${sc.runs}/${sc.wickets} after ${sc.overs} overs${inn.target ? `, target ${inn.target}` : ''}.`;
  }
  return "I can't answer that from this match's data. I can tell you the score, run rate, top scorer, top bowler, boundary count and the prediction leader.";
}

// ---------- auth ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `${salt.toString('hex')}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
}
function checkPassword(pw, stored) {
  const [saltHex, hashHex] = stored.split(':');
  const test = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64);
  const want = Buffer.from(hashHex, 'hex');
  return want.length === test.length && crypto.timingSafeEqual(test, want);
}
const sign = (body) => crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
function issueToken(user) {
  const body = Buffer.from(JSON.stringify({ sub: user.id, exp: Date.now() + 12 * 3600e3 })).toString('base64url');
  return `${body}.${sign(body)}`;
}
function verifyToken(tok) {
  const i = tok.lastIndexOf('.');
  if (i < 0) return null;
  const body = tok.slice(0, i);
  const sig = tok.slice(i + 1);
  const expected = sign(body);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
  return claims.exp > Date.now() ? claims : null;
}
const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role });

function auth(req, res, next) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
  const claims = m ? verifyToken(m[1]) : null;
  const user = claims ? users.get(claims.sub) : null;
  if (!user) return res.status(401).json({ error: 'unauthorized' });
  req.user = user; // role comes from the server-side record, never from the client
  next();
}
const requireRole = (role) => (req, res, next) =>
  req.user.role === role ? next() : res.status(403).json({ error: 'forbidden' });
const matchGuard = (req, res, next) =>
  req.params.id === MATCH_ID ? next() : res.status(404).json({ error: 'match not found' });

// ---------- HTTP API ----------
const app = express();
app.use(express.json({ limit: '4kb' }));
app.use(express.static(path.join(HERE, 'public')));

app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

app.post('/api/auth/signup', (req, res) => {
  const { email, password, name } = req.body ?? {};
  if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'valid email required' });
  if (typeof password !== 'string' || password.length < 8) return res.status(400).json({ error: 'password must be at least 8 characters' });
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 40) return res.status(400).json({ error: 'name is required (max 40 characters)' });
  const key = email.toLowerCase();
  if (userByEmail.has(key)) return res.status(409).json({ error: 'email already registered' });
  const user = {
    id: crypto.randomUUID(), email: key, name: name.trim(),
    role: ADMIN_EMAILS.has(key) ? 'admin' : 'fan', passwordHash: hashPassword(password),
  };
  users.set(user.id, user);
  userByEmail.set(key, user.id);
  res.status(201).json({ token: issueToken(user), user: publicUser(user) });
});

app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body ?? {};
  const user = typeof email === 'string' ? users.get(userByEmail.get(email.toLowerCase())) : null;
  if (!user || typeof password !== 'string' || !checkPassword(password, user.passwordHash)) {
    return res.status(401).json({ error: 'invalid email or password' });
  }
  res.json({ token: issueToken(user), user: publicUser(user) });
});

function matchState() {
  return { id: MATCH_ID, name: MATCH_NAME, matchNo, status: 'live', ...scoreOf(inn), innings: inn.innings, openOver: openOver(), lastSeq: seq };
}
app.get('/api/matches', (req, res) => res.json({ matches: [matchState()] }));
app.get('/api/matches/:id', matchGuard, (req, res) => res.json(matchState()));

app.get('/api/matches/:id/balls', matchGuard, (req, res) => {
  const since = Number(req.query.since ?? 0);
  if (!Number.isInteger(since) || since < 0) return res.status(400).json({ error: 'since must be a non-negative integer' });
  res.json({ balls: balls.filter((b) => b.seq > since) });
});

app.get('/api/matches/:id/summaries', matchGuard, (req, res) => res.json({ summaries }));

app.get('/api/matches/:id/leaderboard', matchGuard, (req, res) => res.json({ leaderboard: leaderboard() }));

app.post('/api/matches/:id/predictions', matchGuard, auth, (req, res) => {
  const { innings, over, bucket } = req.body ?? {};
  if (!Number.isInteger(innings) || !Number.isInteger(over) || over < 0 || !BUCKETS.includes(bucket)) {
    return res.status(400).json({ error: 'innings and over must be integers, bucket must be 0-5, 6-10 or 11+' });
  }
  if (innings !== inn.innings || over !== openOver()) {
    return res.status(409).json({ error: 'locked', message: `Over ${over + 1} is not open for predictions.`, innings: inn.innings, openOver: openOver() });
  }
  const key = `${matchNo}:${innings}:${over}:${req.user.id}`;
  if (predictions.has(key)) return res.status(409).json({ error: 'already predicted this over' });
  const prediction = { userId: req.user.id, matchNo, innings, over, bucket, status: 'open', points: null, actual: null, runs: null };
  predictions.set(key, prediction);
  res.status(201).json({ prediction });
});

app.get('/api/matches/:id/chat', matchGuard, (req, res) => res.json({ messages: chatLog.slice(-50) }));

app.post('/api/matches/:id/chat', matchGuard, auth, (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text || text.length > 280) return res.status(400).json({ error: 'text must be 1-280 characters' });
  const now = Date.now();
  const hits = (chatHits.get(req.user.id) ?? []).filter((t) => now - t < RATE.windowMs);
  if (hits.length >= RATE.max) {
    res.setHeader('Retry-After', Math.ceil((RATE.windowMs - (now - hits[0])) / 1000));
    chatHits.set(req.user.id, hits);
    return res.status(429).json({ error: 'rate_limited', message: '5 messages per 10 seconds' });
  }
  hits.push(now); // blocked messages count too, so spamming abuse also hits the limit
  chatHits.set(req.user.id, hits);
  if (BLOCKLIST.some((re) => re.test(text))) {
    return res.status(422).json({ error: 'blocked', message: 'Message blocked by moderation.' });
  }
  const message = { id: crypto.randomUUID(), user: { id: req.user.id, name: req.user.name }, text, ts: now };
  chatLog.push(message);
  if (chatLog.length > 500) chatLog.shift();
  broadcast({ type: 'chat', message });
  res.status(201).json({ message });
});

app.post('/api/matches/:id/ask', matchGuard, auth, (req, res) => {
  const question = typeof req.body?.question === 'string' ? req.body.question.trim().slice(0, 300) : '';
  if (!question) return res.status(400).json({ error: 'question is required' });
  res.json({ answer: answer(question), source: 'match-data' });
});

// Admin only: advance the simulator by `count` deliveries immediately.
app.post('/api/matches/:id/simulate', matchGuard, auth, requireRole('admin'), (req, res) => {
  const count = Math.min(500, Math.max(1, Number(req.body?.count) || 1));
  for (let i = 0; i < count; i++) tick();
  res.json({ delivered: count, lastSeq: seq });
});

app.use((err, req, res, next) => {
  res.status(err.status || 500).json({ error: err.type === 'entity.parse.failed' ? 'invalid JSON' : 'server error' });
});

// ---------- WebSocket hub ----------
function broadcast(msg) {
  const data = JSON.stringify(msg); // serialise once, send to everyone
  for (const c of clients) {
    if (c.readyState !== 1) continue;
    if (c.bufferedAmount > 1_000_000) c.terminate(); // drop a client that cannot keep up
    else c.send(data);
  }
}

function onConnect(ws, since) {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('error', () => clients.delete(ws));
  // Replay every missed ball in order. Node is single-threaded and this loop is synchronous,
  // so no live ball can slip in between the replay and the client joining the room.
  for (const b of balls) {
    if (b.seq > since) ws.send(JSON.stringify({ type: 'ball', ...b }));
  }
  ws.send(JSON.stringify({ type: 'ready', lastSeq: seq }));
  clients.add(ws);
  ws.on('close', () => clients.delete(ws));
}

export function start({ port = 3000, tickMs = 3000 } = {}) {
  const server = http.createServer(app);
  wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/ws' || url.searchParams.get('matchId') !== MATCH_ID) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      return socket.destroy();
    }
    const since = Number(url.searchParams.get('since') ?? 0);
    if (!Number.isInteger(since) || since < 0) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnect(ws, since));
  });
  tickTimer = setInterval(tick, tickMs); // the demo match is always live
  heartbeat = setInterval(() => {
    for (const c of clients) {
      if (!c.isAlive) { c.terminate(); continue; }
      c.isAlive = false;
      c.ping();
    }
  }, 30_000);
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}

export function stop(server) {
  clearInterval(tickTimer);
  clearInterval(heartbeat);
  for (const c of clients) c.terminate();
  clients.clear();
  wss?.close();
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT) || 3000;
  const tickMs = Number(process.env.TICK_MS) || 3000;
  start({ port, tickMs }).then(() => console.log(`Krikbuzz Live running on http://localhost:${port}`));
}
