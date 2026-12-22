// Web Push send path, end to end against a local fake push service: a wicket sends a VAPID-signed,
// encrypted request to the subscription endpoint; a 410 from that endpoint removes the subscription.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import * as webpush from 'web-push';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { createInstance } from '../server.js';
import { migrate, createPool, createDb } from '../src/db.js';

const DB = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/krikbuzz_test';

async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out');
}

test('a wicket sends a signed, encrypted Web Push; a 410 removes the subscription', async () => {
  const pool = createPool(DB);
  await migrate(pool);
  await createDb(pool).truncateAll();

  const received = [];
  let responseStatus = 201;
  // web-push always uses TLS, so the fake push service is HTTPS with a throwaway self-signed certificate.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kbpush-'));
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  const toWslPath = (file) => execFileSync('wsl.exe', ['-d', 'Ubuntu-24.04', '--', 'wslpath', '-u', file.replaceAll('\\', '/')], { encoding: 'utf8' }).trim();
  const opensslArgs = ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', process.platform === 'win32' ? toWslPath(keyFile) : keyFile, '-out', process.platform === 'win32' ? toWslPath(certFile) : certFile];
  if (process.platform === 'win32') {
    execFileSync('wsl.exe', ['-d', 'Ubuntu-24.04', '--', 'openssl', ...opensslArgs], { stdio: 'ignore' });
  } else {
    execFileSync('openssl', opensslArgs, { stdio: 'ignore' });
  }
  const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const fake = https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ url: req.url, headers: req.headers, bytes: Buffer.concat(chunks).length });
      res.writeHead(responseStatus);
      res.end();
    });
  });
  await new Promise((r) => fake.listen(0, r));
  const endpoint = `https://localhost:${fake.address().port}/push/1`;

  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const sub = {
    endpoint,
    keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') },
  };
  const vapid = webpush.generateVAPIDKeys();
  const errors = [];
  // rnd fixed at 0.06 makes every delivery a wicket, so a single simulated ball triggers a push.
  const inst = await createInstance({
    port: 0, tickMs: 3_600_000, databaseUrl: DB, secret: 'push-test', adminEmails: ['admin@krikbuzz.dev'],
    vapidPublic: vapid.publicKey, vapidPrivate: vapid.privateKey, vapidSubject: 'mailto:test@example.com',
    rnd: () => 0.06, log: (...a) => errors.push(a.join(' ')),
  });
  const base = `http://localhost:${inst.port}`;
  const post = (path, body, token) => fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

  try {
    const fan = await (await post('/api/auth/signup', { email: 'wicket-fan@example.com', password: 'supersecret1', name: 'Fan' })).json();
    const admin = await (await post('/api/auth/signup', { email: 'admin@krikbuzz.dev', password: 'supersecret1', name: 'Admin' })).json();
    assert.equal((await post('/api/push/subscribe', sub, fan.token)).status, 201);

    assert.equal((await post('/api/matches/demo/simulate', { count: 1 }, admin.token)).status, 200);
    await waitFor(() => received.length >= 1).catch((e) => { throw new Error(e.message + ' | logged: ' + JSON.stringify(errors)); });
    const req = received[0];
    assert.equal(req.url, '/push/1');
    assert.match(req.headers.authorization || '', /^vapid /i, 'request is signed with VAPID');
    assert.equal(req.headers['content-encoding'], 'aes128gcm', 'payload is encrypted');
    assert.ok(req.bytes > 0, 'encrypted body is present');

    // The endpoint now reports the subscription as gone. The server must delete it.
    responseStatus = 410;
    await post('/api/matches/demo/simulate', { count: 1 }, admin.token);
    await waitFor(() => received.length >= 2);
    await waitFor(async () => {
      const n = (await pool.query('select count(*)::int as n from push_subscriptions where endpoint=$1', [endpoint])).rows[0].n;
      return n === 0;
    }).catch(() => {});
    const rows = (await pool.query('select count(*)::int as n from push_subscriptions where endpoint=$1', [endpoint])).rows[0].n;
    assert.equal(rows, 0, 'expired subscription is removed after 410');
    assert.deepEqual(errors.filter((e) => /push failed/.test(e)), [], 'no unexpected push failures');
  } finally {
    await inst.close();
    await pool.end();
    await new Promise((r) => fake.close(r));
    if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
