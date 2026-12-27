import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import {
  MATCH_ID, MATCH_NAME, BUCKETS, openOverFor, scoreOf, blocklistHit,
} from './logic.js';
import { createPool, migrate, createDb, lockState } from './db.js';
import { createBus } from './bus.js';
import { createHub } from './hub.js';
import { createSimulator } from './simulator.js';
import { createPush } from './push.js';
import { answerQuestion } from './ask.js';
import * as llm from './llm.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, '..', 'public');
const RATE = { max: 5, windowMs: 10_000 };

const h = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res, next)).catch(next);

// ---------- auth helpers ----------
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

function makeTokens(secret) {
  const sign = (body) => crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return {
    issue(userId) {
      const body = Buffer.from(JSON.stringify({ sub: userId, exp: Date.now() + 12 * 3600e3 })).toString('base64url');
      return `${body}.${sign(body)}`;
    },
    verify(tok) {
      const i = tok.lastIndexOf('.');
      if (i < 0) return null;
      const body = tok.slice(0, i);
      const sig = tok.slice(i + 1);
      const expected = sign(body);
      if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
      const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
      return claims.exp > Date.now() ? claims : null;
    },
  };
}

const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role });

function buildApp({ db, bus, sim, push, tokens, cfg }) {
  const app = express();
  app.use(express.json({ limit: '4kb' }));
  app.use(express.static(PUBLIC_DIR));

  const auth = h(async (req, res, next) => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    const claims = m ? tokens.verify(m[1]) : null;
    const user = claims ? await db.userById(claims.sub) : null;
    if (!user) return res.status(401).json({ error: 'unauthorized' });
    req.user = { id: user.id, email: user.email, name: user.name, role: user.role };
    next();
  });
  const requireRole = (role) => (req, res, next) =>
    req.user.role === role ? next() : res.status(403).json({ error: 'forbidden' });
  const matchGuard = (req, res, next) =>
    req.params.id === MATCH_ID ? next() : res.status(404).json({ error: 'match not found' });

  app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

  app.post('/api/auth/signup', h(async (req, res) => {
    const { email, password, name } = req.body ?? {};
    if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'valid email required' });
    if (typeof password !== 'string' || password.length < 8) return res.status(400).json({ error: 'password must be at least 8 characters' });
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 40) return res.status(400).json({ error: 'name is required (max 40 characters)' });
    const key = email.toLowerCase();
    const user = {
      id: crypto.randomUUID(), email: key, name: name.trim(),
      role: 'fan', passwordHash: hashPassword(password),
    };
    try {
      await db.createUser(user);
    } catch (e) {
      if (e.code === '23505') return res.status(409).json({ error: 'email already registered' });
      throw e;
    }
    res.status(201).json({ token: tokens.issue(user.id), user: publicUser(user) });
  }));

  app.post('/api/auth/login', h(async (req, res) => {
    const { email, password } = req.body ?? {};
    const user = typeof email === 'string' ? await db.userByEmail(email.toLowerCase()) : null;
    if (!user || typeof password !== 'string' || !checkPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'invalid email or password' });
    }
    res.json({ token: tokens.issue(user.id), user: { id: user.id, email: user.email, name: user.name, role: user.role } });
  }));

  const matchView = (st, lastSeq) => ({
    id: MATCH_ID, name: MATCH_NAME, matchNo: st.matchNo, status: 'live', ...scoreOf(st),
    innings: st.innings, openOver: openOverFor(st.legal), lastSeq,
  });

  app.get('/api/matches', h(async (req, res) => {
    const st = await db.getState();
    res.json({ matches: [matchView(st, st.lastSeq)] });
  }));

  app.get('/api/matches/:id', matchGuard, h(async (req, res) => {
    const st = await db.getState();
    res.json(matchView(st, st.lastSeq));
  }));

  app.get('/api/matches/:id/scoreboard', matchGuard, h(async (req, res) => {
    const st = await db.getState();
    const scoreboard = matchView(st, st.lastSeq);
    res.json({ ...scoreboard, scoreboard });
  }));

  app.get('/api/matches/:id/balls', matchGuard, h(async (req, res) => {
    const since = Number(req.query.since ?? 0);

    if (!Number.isInteger(since) || since < 0) {
      return res.status(400).json({
        error: 'since must be a non-negative integer'
      });
    }

    const requestedLimit = req.query.limit === undefined
      ? 100000
      : Number(req.query.limit);

    if (!Number.isInteger(requestedLimit) || requestedLimit < 1) {
      return res.status(400).json({
        error: 'limit must be a positive integer'
      });
    }

    const limit = Math.min(100000, requestedLimit);
    const state = await db.getState();
    const rows = await db.ballsForMatchNoAfter(state.matchNo, since, limit + 1);
    const balls = rows.slice(0, limit);

    res.json({
      balls,
      hasMore: rows.length > limit,
      nextSince: balls.length ? balls[balls.length - 1].seq : since,
    });
  }));

  app.get('/api/matches/:id/summaries', matchGuard, h(async (req, res) => res.json({ summaries: await db.summaries() })));

  app.get('/api/matches/:id/leaderboard', matchGuard, h(async (req, res) => {
    const st = await db.getState();
    res.json({ leaderboard: await db.leaderboard(st.matchNo) });
  }));

  app.post('/api/matches/:id/predictions', matchGuard, auth, h(async (req, res) => {
    const { innings, over, bucket } = req.body ?? {};
    if (!Number.isInteger(innings) || !Number.isInteger(over) || over < 0 || !BUCKETS.includes(bucket)) {
      return res.status(400).json({ error: 'innings and over must be integers, bucket must be 0-5, 6-10 or 11+' });
    }
    const out = await db.tx(async (c) => {
      // FOR SHARE blocks the simulator's FOR UPDATE, so the over cannot start mid-check.
      const st = await lockState(c, 'share');
      if (innings !== st.innings || over !== openOverFor(st.legal)) {
        return { status: 409, body: { error: 'locked', message: `Over ${over + 1} is not open for predictions.`, innings: st.innings, openOver: openOverFor(st.legal) } };
      }
      const ins = await c.query(
        `insert into predictions (match_id, match_no, innings, over_no, user_id, bucket)
         values ($1,$2,$3,$4,$5,$6) on conflict do nothing`,
        [MATCH_ID, st.matchNo, innings, over, req.user.id, bucket]
      );
      if (!ins.rowCount) return { status: 409, body: { error: 'already predicted this over' } };
      return { status: 201, body: { prediction: { userId: req.user.id, matchNo: st.matchNo, innings, over, bucket, status: 'open' } } };
    });
    res.status(out.status).json(out.body);
  }));

app.get('/api/matches/:id/chat', matchGuard, h(async (req, res) => res.json({ messages: await db.recentChat(50) })));


app.post('/api/matches/:id/chat', matchGuard, auth, h(async (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';

  if (!text || text.length > 280) {
    return res.status(400).json({ error: 'text must be 1-280 characters' });
  }

  const now = Date.now();

  // Atomically check and record attempts for this user.
  const allowed = await db.tx(async (c) => {
    await c.query(
      'select pg_advisory_xact_lock(hashtext($1))',
      [`chat:${req.user.id}`]
    );

    const result = await c.query(
      'select count(*)::int as n from chat_attempts where user_id=$1 and ts > $2',
      [req.user.id, now - RATE.windowMs]
    );

    await c.query(
      'insert into chat_attempts (user_id, ts) values ($1,$2)',
      [req.user.id, now]
    );

    return result.rows[0].n < RATE.max;
  });

  if (!allowed) {
    res.setHeader('Retry-After', Math.ceil(RATE.windowMs / 1000));

    return res.status(429).json({
      error: 'rate_limited',
      message: '5 messages per 10 seconds'
    });
  }

  // Moderation: LLM verdict when available, and the blocklist always applies.
  const verdict = await llm.moderate(text);

  if (verdict === true || blocklistHit(text)) {
    return res.status(422).json({
      error: 'blocked',
      message: 'Message blocked by moderation.'
    });
  }

  const message = {
    id: crypto.randomUUID(),
    user: { id: req.user.id, name: req.user.name },
    text,
    ts: now
  };

  await db.insertChat(message);
  await bus.publish({ type: 'chat', message });

  res.status(201).json({ message });
}));


  app.post('/api/matches/:id/ask', matchGuard, auth, h(async (req, res) => {
    const question = typeof req.body?.question === 'string' ? req.body.question.trim().slice(0, 300) : '';
    if (!question) return res.status(400).json({ error: 'question is required' });
    const state = await db.getState();
    const out = await answerQuestion({ db, state, question });
    res.json({ answer: out.answer, source: out.source, intent: out.intent });
  }));

  // Admin only. Each call runs one transactional step, safe from any instance.
  app.post('/api/matches/:id/simulate', matchGuard, auth, requireRole('admin'), h(async (req, res) => {
    const count = Math.min(500, Math.max(1, Number(req.body?.count) || 1));
    let last = null;
    for (let i = 0; i < count; i++) last = await sim.step();
    res.json({ delivered: count, lastSeq: last?.seq ?? (await db.getState()).lastSeq });
  }));

  app.get('/api/push/key', (req, res) => res.json({ enabled: push.enabled, publicKey: push.publicKey }));

  app.post('/api/push/subscribe', auth, h(async (req, res) => {
    const sub = req.body;
    if (!sub || typeof sub.endpoint !== 'string' || !sub.keys) return res.status(400).json({ error: 'a push subscription is required' });
    await push.subscribe(req.user.id, sub);
    res.status(201).json({ subscribed: true });
  }));

  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON' });
    cfg.log('request error', err.message);
    res.status(500).json({ error: 'server error' });
  });

  return app;
}

// ---------- instance ----------
export async function createInstance(input) {
  const cfg = {
    port: 3000,
    tickMs: 3000,
    adminEmails: ['admin@krikbuzz.dev'],
    secret: crypto.randomBytes(32).toString('hex'),
    log: console.error,
    ...input,
  };
  const pool = createPool(cfg.databaseUrl);
  await migrate(pool);
  const db = createDb(pool);

  if (cfg.adminEmail && cfg.adminPassword) {
    if (cfg.adminPassword.length < 8) {
      throw new Error('ADMIN_PASSWORD must be at least 8 characters');
    }
    const email = cfg.adminEmail.toLowerCase();
    await db.ensureAdmin({
      id: crypto.randomUUID(),
      email,
      name: 'Krikbuzz Admin',
      passwordHash: hashPassword(cfg.adminPassword),
    });
  }

  const hub = createHub({ db, log: cfg.log });
  const bus = await createBus({ url: cfg.redisUrl, channel: cfg.redisChannel, onMessage: (m) => hub.deliver(m) });
  const push = createPush({ db, cfg, log: cfg.log });
  const sim = createSimulator({ pool, db, bus, push, log: cfg.log, rnd: cfg.rnd });
  const tokens = makeTokens(cfg.secret);
  const app = buildApp({ db, bus, sim, push, tokens, cfg });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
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
    wss.handleUpgrade(req, socket, head, (ws) => hub.attach(ws, since));
  });

  const heartbeat = setInterval(() => hub.heartbeat(), 30_000);
  sim.start(cfg.tickMs);
  await new Promise((resolve) => server.listen(cfg.port, resolve));

  return {
    server,
    port: server.address().port,
    push,
    get isLeader() { return sim.isLeader; },
    async close() {
      clearInterval(heartbeat);
      await sim.stop();
      hub.closeAll();
      wss.close();
      await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
      await bus.close();
      await pool.end();
    },
  };
}
