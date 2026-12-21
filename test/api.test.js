import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { start, stop } from '../server.js';

let server;
let base;
let wsBase;
let adminToken;

const uniq = () => `fan-${Math.random().toString(36).slice(2, 10)}@example.com`;

async function j(path, { token, method = 'GET', body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

const signup = (email, name = 'Tester') =>
  j('/api/auth/signup', { method: 'POST', body: { email, password: 'supersecret1', name } });

const simulate = (count = 1) =>
  j('/api/matches/demo/simulate', { method: 'POST', token: adminToken, body: { count } });

async function waitFor(fn, ms = 1500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('condition not met in time');
}

function nextMessage(ws, pred, ms = 1000) {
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

before(async () => {
  // The simulator timer is set to an hour so tests drive the match deterministically with /simulate.
  server = await start({ port: 0, tickMs: 3_600_000 });
  const { port } = server.address();
  base = `http://localhost:${port}`;
  wsBase = `ws://localhost:${port}`;
  const admin = await signup('admin@krikbuzz.dev', 'Admin');
  adminToken = admin.body.token;
});

after(() => stop(server));

test('health endpoint reports ok', async () => {
  const r = await j('/api/health');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { status: 'ok' });
});

test('auth: signup, duplicate email, login, bad password', async () => {
  const email = uniq();
  const s = await signup(email, 'Ravi');
  assert.equal(s.status, 201);
  assert.ok(s.body.token);
  assert.equal(s.body.user.role, 'fan');
  assert.equal(s.body.user.passwordHash, undefined);

  assert.equal((await signup(email)).status, 409);

  const ok = await j('/api/auth/login', { method: 'POST', body: { email, password: 'supersecret1' } });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token);

  const bad = await j('/api/auth/login', { method: 'POST', body: { email, password: 'wrong-password' } });
  assert.equal(bad.status, 401);
});

test('roles: simulate is admin only, enforced on the server', async () => {
  const fan = await signup(uniq());
  assert.equal((await j('/api/matches/demo/simulate', { method: 'POST', token: fan.body.token })).status, 403);
  assert.equal((await j('/api/matches/demo/simulate', { method: 'POST' })).status, 401);
  assert.equal((await simulate(1)).status, 200);
});

test('ball feed is sequenced and since= returns only later balls', async () => {
  await simulate(30);
  const { body } = await j('/api/matches/demo/balls?since=0');
  const seqs = body.balls.map((b) => b.seq);
  assert.ok(seqs.length >= 30);
  seqs.forEach((s, i) => assert.equal(s, seqs[0] + i, 'seq must be contiguous and increasing'));

  const last = seqs.at(-1);
  const tail = await j(`/api/matches/demo/balls?since=${last - 5}`);
  assert.deepEqual(tail.body.balls.map((b) => b.seq), [last - 4, last - 3, last - 2, last - 1, last]);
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

test('websocket: reconnect replays missed balls in order, then live balls within 1s', async () => {
  await simulate(5);
  const { body } = await j('/api/matches/demo/balls?since=0');
  const last = body.balls.at(-1).seq;

  const ws = new WebSocket(`${wsBase}/ws?matchId=demo&since=${last - 3}`);
  const got = [];
  ws.on('message', (d) => got.push(JSON.parse(d)));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  await waitFor(() => got.some((m) => m.type === 'ready'));

  const readyAt = got.findIndex((m) => m.type === 'ready');
  const replay = got.slice(0, readyAt);
  assert.deepEqual(replay.map((m) => m.seq), [last - 2, last - 1, last]);
  assert.ok(replay.every((m) => m.type === 'ball'));

  const live = nextMessage(ws, (m) => m.type === 'ball');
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

  // Bowl until the predicted over starts (first legal ball), then the prediction must be locked.
  let now = st;
  for (let i = 0; i < 200 && now.openOver === openOver && now.innings === innings; i++) {
    await simulate(1);
    now = (await j('/api/matches/demo')).body;
  }
  if (now.innings === innings && now.matchNo === matchNo) {
    const late = await j('/api/matches/demo/predictions', { method: 'POST', token: tok, body: { innings, over: openOver, bucket: '0-5' } });
    assert.equal(late.status, 409, 'prediction is locked once the over has started');
  }

  // Keep bowling until the over is scored (or voided by innings end).
  let outcome = null;
  for (let i = 0; i < 300 && !outcome; i++) {
    const lb = (await j('/api/matches/demo/leaderboard')).body.leaderboard;
    const row = lb.find((r) => r.userId === fan.body.user.id);
    if (row && row.settled > 0) outcome = { scored: true, points: row.points };
    else if (row && row.void > 0) outcome = { scored: false };
    else await simulate(1);
  }
  assert.ok(outcome, 'prediction should settle or void');
  if (outcome.scored) assert.ok([0, 3, 10].includes(outcome.points));
});

test('chat: auth required, moderation returns 422, rate limit returns 429', async () => {
  assert.equal((await j('/api/matches/demo/chat', { method: 'POST', body: { text: 'hi' } })).status, 401);

  const modUser = await signup(uniq(), 'Mod');
  const blocked = await j('/api/matches/demo/chat', { method: 'POST', token: modUser.body.token, body: { text: 'you are an idiot' } });
  assert.equal(blocked.status, 422);

  const spam = await signup(uniq(), 'Spammer');
  const t = spam.body.token;
  for (let i = 1; i <= 5; i++) {
    const ok = await j('/api/matches/demo/chat', { method: 'POST', token: t, body: { text: `hello ${i}` } });
    assert.equal(ok.status, 201);
  }
  const limited = await j('/api/matches/demo/chat', { method: 'POST', token: t, body: { text: 'one more' } });
  assert.equal(limited.status, 429);
});

test('chat is broadcast to websocket clients in real time', async () => {
  const u = await signup(uniq(), 'Broadcaster');
  const ws = new WebSocket(`${wsBase}/ws?matchId=demo&since=999999`);
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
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

  const off = await j('/api/matches/demo/ask', { method: 'POST', token, body: { question: 'what is the weather in Patna?' } });
  assert.match(off.body.answer, /can't answer/);
});

test('unknown match id returns 404', async () => {
  assert.equal((await j('/api/matches/nope')).status, 404);
});
