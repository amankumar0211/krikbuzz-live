// Web Push end-to-end test against a local HTTPS push service.
// Verifies VAPID signing, encrypted payload delivery, and removal of expired subscriptions.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as webpush from 'web-push';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';

import { createInstance } from '../server.js';
import { migrate, createPool, createDb } from '../src/db.js';

const DB = process.env.TEST_DATABASE_URL;

if (!DB) {
  throw new Error(
    'TEST_DATABASE_URL is required. Refusing to run push tests against another database.'
  );
}

async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;

  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  throw new Error('Timed out waiting for expected condition');
}

test('a wicket sends a signed, encrypted Web Push; a 410 removes the subscription', async () => {
  const pool = createPool(DB);

  let fake;
  let inst;
  let testAgent;
  const previousGlobalAgent = https.globalAgent;
  const received = [];
  const errors = [];

  let responseStatus = 201;
  let dir;

  try {
    await migrate(pool);
    await createDb(pool).truncateAll();

    // Generate a temporary self-signed certificate for localhost.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kbpush-'));

    const keyFile = path.join(dir, 'key.pem');
    const certFile = path.join(dir, 'cert.pem');

    const toWslPath = (file) =>
      execFileSync(
        'wsl.exe',
        [
          '-d',
          'Ubuntu-24.04',
          '--',
          'wslpath',
          '-u',
          file.replaceAll('\\', '/'),
        ],
        { encoding: 'utf8' }
      ).trim();

    const keyPath =
      process.platform === 'win32' ? toWslPath(keyFile) : keyFile;

    const certPath =
      process.platform === 'win32' ? toWslPath(certFile) : certFile;

    const opensslArgs = [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost',
      '-keyout',
      keyPath,
      '-out',
      certPath,
    ];

    if (process.platform === 'win32') {
      execFileSync(
        'wsl.exe',
        ['-d', 'Ubuntu-24.04', '--', 'openssl', ...opensslArgs],
        { stdio: 'ignore' }
      );
    } else {
      execFileSync('openssl', opensslArgs, { stdio: 'ignore' });
    }

    const certificate = fs.readFileSync(certFile);
    const privateKey = fs.readFileSync(keyFile);

    // Trust only this test certificate. Normal TLS verification remains enabled.
    testAgent = new https.Agent({
      ca: certificate,
      rejectUnauthorized: true,
    });

    // web-push uses https.request without a custom agent.
    // Temporarily make its default agent trust our test certificate.
    https.globalAgent = testAgent;

    fake = https.createServer(
      { key: privateKey, cert: certificate },
      (req, res) => {
        const chunks = [];

        req.on('data', (chunk) => chunks.push(chunk));

        req.on('end', () => {
          received.push({
            url: req.url,
            headers: req.headers,
            bytes: Buffer.concat(chunks).length,
          });

          res.writeHead(responseStatus);
          res.end();
        });
      }
    );

    await new Promise((resolve, reject) => {
      fake.once('error', reject);
      fake.listen(0, '127.0.0.1', resolve);
    });

    const endpoint = `https://localhost:${fake.address().port}/push/1`;

    // Create a valid Web Push subscription.
    const ua = crypto.createECDH('prime256v1');
    ua.generateKeys();

    const subscription = {
      endpoint,
      keys: {
        p256dh: ua.getPublicKey().toString('base64url'),
        auth: crypto.randomBytes(16).toString('base64url'),
      },
    };

    const vapid = webpush.generateVAPIDKeys();

    // Every simulated delivery is a wicket.
    inst = await createInstance({
      port: 0,
      tickMs: 3_600_000,
      databaseUrl: DB,
      secret: 'push-test',
      adminEmails: ['admin@krikbuzz.dev'],
      adminEmail: 'admin@krikbuzz.dev',
      adminPassword: 'supersecret1',
      vapidPublic: vapid.publicKey,
      vapidPrivate: vapid.privateKey,
      vapidSubject: 'mailto:test@example.com',
      rnd: () => 0.06,
      log: (...args) => errors.push(args.join(' ')),
    });

    const base = `http://localhost:${inst.port}`;

    const post = (route, body, token) =>
      fetch(base + route, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      });

    // Register a fan and an administrator.
    const fanResponse = await post('/api/auth/signup', {
      email: 'wicket-fan@example.com',
      password: 'supersecret1',
      name: 'Fan',
    });

    assert.equal(fanResponse.status, 201);
    const fan = await fanResponse.json();

    const adminResponse = await post('/api/auth/login', {
      email: 'admin@krikbuzz.dev',
      password: 'supersecret1',
    });

    assert.equal(adminResponse.status, 200);
    const admin = await adminResponse.json();

    // Save the fan's push subscription.
    const subscribeResponse = await post(
      '/api/push/subscribe',
      subscription,
      fan.token
    );

    assert.equal(subscribeResponse.status, 201);

    // Simulate a wicket and wait for the push request.
    const firstSimulation = await post(
      '/api/matches/demo/simulate',
      { count: 1 },
      admin.token
    );

    assert.equal(firstSimulation.status, 200);

    await waitFor(() => received.length >= 1).catch((error) => {
      throw new Error(
        `${error.message} | Server logs: ${JSON.stringify(errors)}`
      );
    });

    const firstRequest = received[0];

    assert.equal(firstRequest.url, '/push/1');

    assert.match(
      firstRequest.headers.authorization || '',
      /^vapid /i,
      'request must contain a VAPID signature'
    );

    assert.equal(
      firstRequest.headers['content-encoding'],
      'aes128gcm',
      'push payload must use aes128gcm encryption'
    );

    assert.ok(
      firstRequest.bytes > 0,
      'encrypted push payload must not be empty'
    );

    // Simulate an expired subscription response.
    responseStatus = 410;

    const secondSimulation = await post(
      '/api/matches/demo/simulate',
      { count: 1 },
      admin.token
    );

    assert.equal(secondSimulation.status, 200);

    await waitFor(() => received.length >= 2);

    // The server should remove the subscription after receiving HTTP 410.
    await waitFor(async () => {
      const result = await pool.query(
        'SELECT COUNT(*)::int AS n FROM push_subscriptions WHERE endpoint = $1',
        [endpoint]
      );

      return result.rows[0].n === 0;
    });

    const remaining = await pool.query(
      'SELECT COUNT(*)::int AS n FROM push_subscriptions WHERE endpoint = $1',
      [endpoint]
    );

    assert.equal(
      remaining.rows[0].n,
      0,
      'expired subscription must be removed after HTTP 410'
    );

    assert.deepEqual(
      errors.filter((entry) => /push failed/i.test(entry)),
      [],
      'there must be no unexpected push failures'
    );
  } finally {
    // Restore Node's normal HTTPS agent before cleaning up.
    https.globalAgent = previousGlobalAgent;

    if (inst) {
      await inst.close();
    }

    if (fake) {
      await new Promise((resolve) => fake.close(resolve));
    }

    if (testAgent) {
      testAgent.destroy();
    }

    await pool.end();

    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});
