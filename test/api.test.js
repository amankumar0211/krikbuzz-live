import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as webpush from 'web-push';
import { WebSocket } from 'ws';
import { createInstance } from '../server.js';
import { migrate, createPool, createDb } from '../src/db.js';
import { setLlmOverride } from '../src/llm.js';
import { validateCommentary } from '../src/logic.js';

const DB = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/krikbuzz_test';
const REDIS = process.env.REDIS_URL;
const boot = (extra = {}) => createInstance({
  port: 0, tickMs: 3_600_000, databaseUrl: DB, secret: 'test-secret',
  redisChannel: 'krikbuzz:test',
  adminEmails: ['admin@krikbuzz.dev'],
  adminEmail: 'admin@krikbuzz.dev',
  adminPassword: 'test-admin-password',
  log: () => {}, ...extra,
});

let inst;
let base;
let wsBase;
let adminToken;

const uniq = () => `fan-${Math.random().toString(36).slice(2, 10)}@example.com`;

async function j(path, { token, method = 'GET', body, url } = {}) {
  const res = await fetch((url ?? base) + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch { /* non-JSON body (static files) */ }
  return { status: res.status, body: data };
}

const signup = (email, name = 'Tester') =>
  j('/api/auth/signup', { method: 'POST', body: { email, password: 'supersecret1', name } });

const simulate = (count = 1, url) =>
  j('/api/matches/demo/simulate', { method: 'POST', token: adminToken, body: { count }, url });

async function waitFor(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('condition not met in time');
}

function nextMessage(ws, pred, ms = 1500) {
  return new Promise((resolve, reject) => {
    const on = (d) => {
      const m = JSON.parse(d);
      if (pred(m)) {
        clearTimeout(timer);
        ws.off('message', on);
        resolve(m);
      }
    };
    const timer = setTimeout(() => {
      ws.off('message', on);
      reject(new Error('timed out waiting for message'));
    }, ms);
    ws.on('message', on);
  });
}

const open = (url) => new Promise((resolve, reject) => {
  const ws = new WebSocket(url);
  ws.once('open', () => resolve(ws));
  ws.once('error', reject);
});

before(async () => {
  const pool = createPool(DB);
  await migrate(pool);
  await createDb(pool).truncateAll();
  await pool.end();
  inst = await boot();
  base = `http://localhost:${inst.port}`;
  wsBase = `ws://localhost:${inst.port}`;
  const adminLogin = await j('/api/auth/login', { method: 'POST', body: { email: 'admin@krikbuzz.dev', password: 'test-admin-password' } });
  assert.equal(adminLogin.status, 200, 'seeded admin must be able to log in');
  adminToken = adminLogin.body.token;
});

after(async () => {
  setLlmOverride(null);
  await inst.close();
});

test('health endpoint reports ok', async () => {
  const r = await j('/api/health');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { status: 'ok' });
});

test('auth: signup stores a hashed password, duplicate email, login, bad password', async () => {
  const email = uniq();
  const s = await signup(email, 'Ravi');
  assert.equal(s.status, 201);
  assert.ok(s.body.token);
  assert.equal(s.body.user.role, 'fan');
  assert.equal(s.body.user.password_hash, undefined);
  assert.equal((await signup(email)).status, 409);
  assert.equal((await j('/api/auth/login', { method: 'POST', body: { email, password: 'supersecret1' } })).status, 200);
  assert.equal((await j('/api/auth/login', { method: 'POST', body: { email, password: 'wrong-password' } })).status, 401);
});

test('roles: simulate is admin only, enforced on the server', async () => {
  const fan = await signup(uniq());
  assert.equal((await j('/api/matches/demo/simulate', { method: 'POST', token: fan.body.token })).status, 403);
  assert.equal((await j('/api/matches/demo/simulate', { method: 'POST' })).status, 401);
  assert.equal((await simulate(1)).status, 200);
});


test('ball pagination validates limits and returns the requested page', async () => {
  await simulate(3);

  // Invalid limits must return HTTP 400.
  for (const limit of ['abc', '1.5', '0', '-1']) {
    const response = await j(`/api/matches/demo/balls?since=0&limit=${limit}`);

    assert.equal(response.status, 400, `limit=${limit} should be rejected`);
    assert.match(response.body.error, /positive integer/);
  }

  // A valid limit of 2 should return exactly 2 balls.
  const firstPage = await j('/api/matches/demo/balls?since=0&limit=2');

  assert.equal(firstPage.status, 200);
  assert.equal(firstPage.body.balls.length, 2);
  assert.equal(firstPage.body.hasMore, true);

  // nextSince should point to the last ball in this page.
  const lastSeq = firstPage.body.balls.at(-1).seq;
  assert.equal(firstPage.body.nextSince, lastSeq);

  // The next page should contain later balls.
  const secondPage = await j(
    `/api/matches/demo/balls?since=${firstPage.body.nextSince}&limit=2`
  );

  assert.equal(secondPage.status, 200);
  assert.ok(
    secondPage.body.balls.every((ball) => ball.seq > lastSeq),
    'next page must contain only later balls'
  );
});


test('scorecard agrees with the stored balls', async () => {
  await simulate(25);
  const state = (await j('/api/matches/demo')).body;
  const { body } = await j('/api/matches/demo/balls?since=0');
  const cur = body.balls.filter((b) => b.matchNo === state.matchNo && b.innings === state.innings);
  const runs = cur.reduce((sum, b) => sum + b.total, 0);
  const legal = cur.filter((b) => b.legal).length;
  assert.equal(state.runs, runs);
  assert.equal(state.overs, `${Math.floor(legal / 6)}.${legal % 6}`);
});

test('every ball carries a commentary line built from its own data', async () => {
  const { body } = await j('/api/matches/demo/balls?since=0');
  for (const b of body.balls.slice(0, 20)) {
    assert.ok(b.commentary && b.commentary.length > 0);
    assert.ok(b.commentary.includes(b.bowler) || b.commentary.includes('wide') || b.commentary.includes('No ball'));
  }
});

test('websocket: reconnect replays missed balls in order, then live balls within 1s', async () => {
  await simulate(5);
  const { body } = await j('/api/matches/demo/balls?since=0');
  const last = body.balls.at(-1).seq;
  const ws = await open(`${wsBase}/ws?matchId=demo&since=${last - 3}`);
  const got = [];
  ws.on('message', (d) => got.push(JSON.parse(d)));
  await waitFor(() => got.some((m) => m.type === 'ready'));
  const readyAt = got.findIndex((m) => m.type === 'ready');
  const replay = got.slice(0, readyAt);
  assert.deepEqual(replay.map((m) => m.seq), [last - 2, last - 1, last]);
  assert.ok(replay.every((m) => m.type === 'ball'));

  const live = nextMessage(ws, (m) => m.type === 'ball' && m.seq > last);
  const t0 = Date.now();
  await simulate(1);
  const msg = await live;
  assert.equal(msg.seq, last + 1);
  assert.ok(Date.now() - t0 < 1000, 'live ball must arrive within 1 second');
  ws.close();
});

test('predictions: one per over, locked once the over starts, scored after it', async () => {
  const fan = await signup(uniq(), 'Predictor');
  const tok = fan.body.token;
  const st = (await j('/api/matches/demo')).body;
  const { innings, openOver, matchNo } = st;

  const ok = await j('/api/matches/demo/predictions', { method: 'POST', token: tok, body: { innings, over: openOver, bucket: '6-10' } });
  assert.equal(ok.status, 201);
  const dup = await j('/api/matches/demo/predictions', { method: 'POST', token: tok, body: { innings, over: openOver, bucket: '0-5' } });
  assert.equal(dup.status, 409, 'second prediction for the same over is rejected');
  const future = await j('/api/matches/demo/predictions', { method: 'POST', token: tok, body: { innings, over: openOver + 1, bucket: '0-5' } });
  assert.equal(future.status, 409, 'cannot predict an over that is not next');
  const bad = await j('/api/matches/demo/predictions', { method: 'POST', token: tok, body: { innings, over: openOver, bucket: '99' } });
  assert.equal(bad.status, 400);

  let now = st;
  for (let i = 0; i < 200 && now.openOver === openOver && now.innings === innings; i++) {
    await simulate(1);
    now = (await j('/api/matches/demo')).body;
  }
  if (now.innings === innings && now.matchNo === matchNo) {
    const late = await j('/api/matches/demo/predictions', { method: 'POST', token: tok, body: { innings, over: openOver, bucket: '0-5' } });
    assert.equal(late.status, 409, 'prediction is locked once the over has started');
  }

  let row = null;
  for (let i = 0; i < 300 && !(row && (row.settled > 0 || row.void > 0)); i++) {
    const lb = (await j('/api/matches/demo/leaderboard')).body.leaderboard;
    row = lb.find((r) => r.userId === fan.body.user.id) ?? null;
    if (!(row && (row.settled > 0 || row.void > 0))) await simulate(1);
  }
  assert.ok(row, 'prediction should appear on the leaderboard');
  if (row.settled > 0) assert.ok([0, 3, 10].includes(row.points));
});

test('persistence: after a restart the balls, leaderboard and accounts are still there', async () => {
  const ballsBefore = (await j('/api/matches/demo/balls?since=0')).body.balls.map((b) => b.seq);
  const lbBefore = (await j('/api/matches/demo/leaderboard')).body.leaderboard;
  await inst.close();
  inst = await boot();
  base = `http://localhost:${inst.port}`;
  wsBase = `ws://localhost:${inst.port}`;
  const ballsAfter = (await j('/api/matches/demo/balls?since=0')).body.balls.map((b) => b.seq);
  assert.deepEqual(ballsAfter, ballsBefore);
  assert.deepEqual((await j('/api/matches/demo/leaderboard')).body.leaderboard, lbBefore);
  assert.equal((await j('/api/auth/login', { method: 'POST', body: { email: 'admin@krikbuzz.dev', password: 'test-admin-password' } })).status, 200);
});

test('chat: auth required, moderation returns 422, rate limit returns 429', async () => {
  assert.equal((await j('/api/matches/demo/chat', { method: 'POST', body: { text: 'hi' } })).status, 401);
  const modUser = await signup(uniq(), 'Mod');
  const blocked = await j('/api/matches/demo/chat', { method: 'POST', token: modUser.body.token, body: { text: 'you are an idiot' } });
  assert.equal(blocked.status, 422);
  const spam = await signup(uniq(), 'Spammer');
  const t = spam.body.token;
  for (let i = 1; i <= 5; i++) {
    assert.equal((await j('/api/matches/demo/chat', { method: 'POST', token: t, body: { text: `hello ${i}` } })).status, 201);
  }
  assert.equal((await j('/api/matches/demo/chat', { method: 'POST', token: t, body: { text: 'one more' } })).status, 429);
});

test('chat is broadcast in real time to websocket clients', async () => {
  const u = await signup(uniq(), 'Broadcaster');
  const ws = await open(`${wsBase}/ws?matchId=demo&since=999999`);
  await nextMessage(ws, (m) => m.type === 'ready');
  const got = nextMessage(ws, (m) => m.type === 'chat');
  await j('/api/matches/demo/chat', { method: 'POST', token: u.body.token, body: { text: 'Great over!' } });
  const msg = await got;
  assert.equal(msg.message.text, 'Great over!');
  assert.equal(msg.message.user.name, 'Broadcaster');
  ws.close();
});

test('ask the match: answers from data, refuses what the data cannot answer', async () => {
  await simulate(20);
  const token = (await signup(uniq())).body.token;
  const state = (await j('/api/matches/demo')).body;
  const { body } = await j('/api/matches/demo/balls?since=0');
  const mine = body.balls.filter((b) => b.matchNo === state.matchNo);
  const perBatter = {};
  for (const b of mine) perBatter[b.batter] = (perBatter[b.batter] ?? 0) + b.runs;
  const max = Math.max(0, ...Object.values(perBatter));

  const top = await j('/api/matches/demo/ask', { method: 'POST', token, body: { question: 'who is the top scorer?' } });
  assert.equal(top.status, 200);
  assert.ok(top.body.answer.includes(`${max} runs`), `answer should contain ${max} runs: ${top.body.answer}`);
  assert.equal(top.body.source, 'data');

  const off = await j('/api/matches/demo/ask', { method: 'POST', token, body: { question: 'what is the weather in Patna?' } });
  assert.match(off.body.answer, /can't answer/);
  assert.equal(off.body.source, 'refusal');
});

test('LLM guardrail: an LLM answer with an invented number is rejected and the data answer is used', async () => {
  const token = (await signup(uniq())).body.token;
  setLlmOverride(({ system }) => (system.includes('Rewrite the given facts')
    ? 'The top scorer has 999 runs.'
    : '{"intent": "top_scorer"}'));
  try {
    const r = await j('/api/matches/demo/ask', { method: 'POST', token, body: { question: 'who has been the best hitter lately?' } });
    assert.equal(r.body.intent, 'top_scorer');
    assert.equal(r.body.answer.includes('999'), false);
    assert.equal(r.body.source, 'data');
  } finally {
    setLlmOverride(null);
  }
});

test('LLM guardrail: an LLM that classifies a question as unsupported gets a refusal', async () => {
  const token = (await signup(uniq())).body.token;
  setLlmOverride(() => '{"intent": "unsupported"}');
  try {
    const r = await j('/api/matches/demo/ask', { method: 'POST', token, body: { question: 'what will the weather be tomorrow?' } });
    assert.equal(r.body.source, 'refusal');
  } finally {
    setLlmOverride(null);
  }
});

test('LLM moderation: a model verdict blocks a message the blocklist would not catch (422)', async () => {
  const token = (await signup(uniq())).body.token;
  setLlmOverride(({ system, user }) => (system.includes('moderate fan chat')
    ? JSON.stringify({ abusive: user.includes('zzz') })
    : '{}'));
  try {
    assert.equal((await j('/api/matches/demo/chat', { method: 'POST', token, body: { text: 'zzz nonsense' } })).status, 422);
    assert.equal((await j('/api/matches/demo/chat', { method: 'POST', token, body: { text: 'a fine comment' } })).status, 201);
  } finally {
    setLlmOverride(null);
  }
});

test('LLM commentary: grounded JSON is broadcast; invented numbers and player identities are rejected', async () => {
  const ws = await open(`${wsBase}/ws?matchId=demo&since=999999`);
  await nextMessage(ws, (m) => m.type === 'ready');

  const makeResponse = (user, commentary, bowlerOverride) => {
    const facts = JSON.parse(user);
    return JSON.stringify({
      batter: facts.batter,
      bowler: bowlerOverride ?? facts.bowler,
      commentary,
    });
  };

  setLlmOverride(({ system, user }) => system.includes('professional live cricket commentator')
    ? makeResponse(user, 'Tight line and length, and the batter works it away calmly.')
    : '{}');

  const got = nextMessage(ws, (m) => m.type === 'commentary');
  await simulate(1);
  const c = await got;
  assert.equal(c.source, 'llm');
  assert.ok(c.text.startsWith('Tight line'));

  const rejectedCases = [
{
  name: 'invented player identity',
  response: ({ user }) => makeResponse(user, 'A good delivery.', 'Jasprit Bumrah'),
},
{
  name: 'invented player name in commentary',
  response: ({ user }) =>
    makeResponse(user, 'The batter hits four off Jasprit Bumrah.'),
},
      {
      name: 'invented number',
      response: ({ user }) => makeResponse(user, 'Ninety-nine runs scored!'),
    },
    {
      name: 'invented player identity',
      response: ({ user }) => makeResponse(user, 'A good delivery.', 'Jasprit Bumrah'),
    },
  ];

  try {
    for (const item of rejectedCases) {
      let leaked = false;
      const watch = (d) => {
        if (JSON.parse(d).type === 'commentary') leaked = true;
      };
      ws.on('message', watch);

      setLlmOverride((args) => args.system.includes('professional live cricket commentator')
        ? item.response(args)
        : '{}');

      await simulate(1);
      await new Promise((r) => setTimeout(r, 300));
      ws.off('message', watch);

      assert.equal(leaked, false, `${item.name} must not be broadcast`);
    }
  } finally {
    setLlmOverride(null);
    ws.close();
  }
});

test('push: subscriptions are stored; the key endpoint reports whether push is enabled', async () => {
  const keys = webpush.generateVAPIDKeys();
  const pushInst = await boot({ vapidPublic: keys.publicKey, vapidPrivate: keys.privateKey, vapidSubject: 'mailto:test@example.com' });
  const purl = `http://localhost:${pushInst.port}`;
  try {
    const k = await j('/api/push/key', { url: purl });
    assert.equal(k.body.enabled, true);
    const t = (await signup(uniq())).body.token;
    const sub = { endpoint: 'https://push.example.invalid/abc', keys: { p256dh: 'x', auth: 'y' } };
    assert.equal((await j('/api/push/subscribe', { method: 'POST', token: t, body: sub, url: purl })).status, 201);
    assert.equal((await j('/api/push/subscribe', { method: 'POST', token: t, body: { nope: 1 }, url: purl })).status, 400);
  } finally {
    await pushInst.close();
  }
});

test('PWA: the service worker, manifest and offline-capable client are served', async () => {
  for (const p of ['/sw.js', '/manifest.json', '/']) {
    assert.equal((await j(p)).status, 200, p);
  }
});

test('unknown match id returns 404', async () => {
  assert.equal((await j('/api/matches/nope')).status, 404);
});

test('two instances share one match over Redis pub/sub', { skip: !REDIS && 'set REDIS_URL to run' }, async () => {
  const a = await boot({ redisUrl: REDIS, log: (...args) => console.error('[INSTANCE A]', ...args) });
  const b = await boot({ redisUrl: REDIS, log: (...args) => console.error('[INSTANCE B]', ...args) });

  let ws;

  try {
    const aurl = `http://localhost:${a.port}`;
    const bws = `ws://localhost:${b.port}`;

    await simulate(1, aurl);

    const { body } = await j('/api/matches/demo/balls?since=0', { url: aurl });
    const last = body.balls.at(-1).seq;

    ws = new WebSocket(`${bws}/ws?matchId=demo&since=${last}`);

// Register the message listener BEFORE waiting for connection open.
const readyPromise = nextMessage(
  ws,
  (m) => m.type === 'ready',
  5000
);

await new Promise((resolve, reject) => {
  ws.once('open', resolve);
  ws.once('error', reject);
});

console.log('[REDIS TEST] WebSocket connected; waiting for ready');

const ready = await readyPromise;
console.log('[REDIS TEST] Ready received:', ready);
    assert.ok(ready.lastSeq >= last);

    // Verify a ball published by A reaches the WebSocket on B.
    const live = nextMessage(
      ws,
      (m) => m.type === 'ball' && m.seq > last,
      1500
    );

    await simulate(1, aurl);

    console.log('WAITING FOR BALL');
    const ball = await live;
    console.log('WAITING FOR CHAT');
    assert.equal(ball.seq, last + 1);

    // Verify chat published by A reaches the WebSocket on B.
    const chatUser = await signup(uniq(), 'Crosser');

    const chatMsg = nextMessage(
      ws,
      (m) => m.type === 'chat',
      3000
    );

    const chatResponse = await j('/api/matches/demo/chat', {
      method: 'POST',
      token: chatUser.body.token,
      body: { text: 'cross-instance hello' },
      url: aurl,
    });

    assert.equal(chatResponse.status, 201);
    assert.equal((await chatMsg).message.text, 'cross-instance hello');
  } finally {
    if (ws) ws.close();
    await a.close();
    await b.close();
  }
});

test('the sequence advances exactly once per ball when two instances simulate concurrently', { skip: !REDIS && 'set REDIS_URL to run' }, async () => {
  const b = await boot({ redisUrl: REDIS, log: (...args) => console.error('[INSTANCE B]', ...args) });
  try {
    const burl = `http://localhost:${b.port}`;
    const before2 = (await j('/api/matches/demo')).body.lastSeq;
    await Promise.all([simulate(5), simulate(5, burl)]);
    const after2 = (await j('/api/matches/demo')).body.lastSeq;
    assert.equal(after2 - before2, 10);
    const { body } = await j('/api/matches/demo/balls?since=0');
    const seqs = body.balls.map((x) => x.seq);
    seqs.forEach((s, i) => assert.equal(s, seqs[0] + i));
  } finally {
    await b.close();
  }
});

test('AI commentary validator rejects ungrounded output', () => {
  const facts = {
    batter: 'Arjun Mehta',
    bowler: 'Vikram Rao',
    runs: 4,
    extra: null,
    wicket: null,
    score: '45/1',
    overs: '10.2',
    names: ['Arjun Mehta', 'Vikram Rao'],
  };

  const cases = [
  {
    name: 'Valid commentary',
    text: 'The batter finds the gap for four.',
    expected: true,
  },
  {
    name: 'Invented player name',
    text: 'The batter hits four off Jasprit Bumrah.',
    expected: false,
  },
  {
    name: 'Wrong roster player',
    text: 'Arjun Mehta finds the gap for four.',
    expected: false,
  },
  {
    name: 'Invented runs',
    text: 'Arjun Mehta scores ninety-nine runs.',
    expected: false,
  },
  {
    name: 'Wrong roster batter',
    text: 'Rohan Sethi finds the gap for four.',
    expected: false,
  },
  {
    name: 'Wrong roster bowler',
    text: 'Arjun Mehta hits four off Imran Shah.',
    expected: false,
  },
  {
    name: 'Invented player outside roster',
    text: 'Arjun Mehta hits four off Jasprit Bumrah.',
    expected: false,
  },
  {
    name: 'False wicket',
    text: 'Arjun Mehta is bowled by Vikram Rao.',
    expected: false,
  },
  {
    name: 'Empty output',
    text: '',
    expected: false,
  },
];

  for (const item of cases) {
    assert.equal(
      validateCommentary(item.text, facts),
      item.expected,
      item.name
    );
  }
});
