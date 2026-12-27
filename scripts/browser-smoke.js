// Browser smoke test. Drives the real page in headless Chrome against a live instance.
//   CHROME_PATH=/path/to/chrome DATABASE_URL=... node scripts/browser-smoke.js
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createInstance } from '../server.js';
import { migrate, createPool, createDb } from '../src/db.js';

const DB = process.env.TEST_DATABASE_URL;

if (!DB) {
  throw new Error('TEST_DATABASE_URL is required. Refusing to run browser tests against another database.');
}
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const pool = createPool(DB);
await migrate(pool);
await createDb(pool).truncateAll();
await pool.end();

const inst = await createInstance({
  port: 0, tickMs: 1000, databaseUrl: DB, secret: 'browser-test', adminEmails: ['admin@krikbuzz.dev'], log: () => {},
});
const base = `http://localhost:${inst.port}`;
const checks = [];
const check = (name, fn) => checks.push({ name, fn });

const api = async (path, body, token) => {
  const res = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json();
};

const email = `browser-${Date.now()}@example.com`;
const signup = await api('/api/auth/signup', { email, password: 'supersecret1', name: 'Browser Fan' });
const admin = await api('/api/auth/signup', { email: 'admin@krikbuzz.dev', password: 'supersecret1', name: 'Admin' });
await api('/api/matches/demo/simulate', { count: 12 }, admin.token);

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
await context.addInitScript(({ token, user }) => {
  localStorage.setItem('kb_token', token);
  localStorage.setItem('kb_user', JSON.stringify(user));
}, { token: signup.token, user: signup.user });

const page = await context.newPage();
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_INTERNET_DISCONNECTED/.test(m.text())) pageErrors.push(m.text()); });

await page.goto(base, { waitUntil: 'domcontentloaded' });

check('live connection shows Live', async () => {
  await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Live', null, { timeout: 8000 });
});

check('scoreboard and feed render from the server', async () => {
  await page.waitForFunction(() => document.querySelectorAll('#feed li[data-seq]').length >= 5, null, { timeout: 8000 });
  const score = await page.textContent('#score');
  assert.match(score, /^\d+\/\d+$/);
  const firstLine = await page.textContent('#feed li[data-seq] span:last-child');
  assert.ok(firstLine.length > 5, 'commentary text present');
});

check('a live ball arrives without a reload', async () => {
  const before = await page.$$eval('#feed li[data-seq]', (els) => els.length);
  await page.waitForFunction((n) => document.querySelectorAll('#feed li[data-seq]').length > n, before, { timeout: 5000 });
});

check('prediction buttons enable and a prediction locks in', async () => {
  await page.waitForFunction(() => !document.querySelector('#buckets button').disabled, null, { timeout: 5000 });
  await page.click('#buckets button[data-bucket="6-10"]');
  await page.waitForFunction(() => document.querySelector('#predStatus').textContent.includes('Locked in'), null, { timeout: 5000 });
});

check('leaderboard shows the table once there are predictions', async () => {
  await page.waitForFunction(() => document.querySelector('#lb table') !== null, null, { timeout: 5000 });
});

check('chat message posts and appears in the list', async () => {
  await page.fill('#chatInput', 'Great knock!');
  await page.click('#chatForm button[type="submit"]');
  await page.waitForFunction(() => [...document.querySelectorAll('#chat li')].some((li) => li.textContent.includes('Great knock!')), null, { timeout: 5000 });
});

check('ask the match returns a grounded answer', async () => {
  await page.fill('#askInput', 'who is the top scorer?');
  await page.click('#askForm button[type="submit"]');
  await page.waitForFunction(() => /runs/.test(document.querySelector('#answer').textContent), null, { timeout: 5000 });
});

check('service worker registers and controls the page', async () => {
  await page.waitForFunction(async () => {
    const reg = await navigator.serviceWorker.ready;
    return !!reg.active;
  }, null, { timeout: 8000 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 8000 });
});

check('offline reload shows the last scorecard and an offline banner', async () => {
  await page.waitForFunction(() => document.querySelectorAll('#feed li[data-seq]').length >= 3, null, { timeout: 5000 });
  const cacheKeys = await page.evaluate(async () => { const out = {}; for (const n of await caches.keys()) out[n] = (await (await caches.open(n)).keys()).map((r) => new URL(r.url).pathname + new URL(r.url).search); return out; });
  console.log('      cache before offline:', JSON.stringify(cacheKeys));
  await context.setOffline(true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  try {
    await page.waitForFunction(() => /\d+\/\d+/.test(document.querySelector('#score').textContent), null, { timeout: 8000 });
  } catch (e) {
    const snap = await page.evaluate(() => ({ score: document.querySelector('#score').textContent, banner: document.querySelector('#banner').hidden, bannerText: document.querySelector('#bannerText').textContent, conn: document.querySelector('#conn').textContent, url: location.href, sw: !!navigator.serviceWorker.controller }));
    throw new Error('offline state: ' + JSON.stringify(snap));
  }
  await page.waitForFunction(() => !document.querySelector('#banner').hidden, null, { timeout: 8000 });
  const banner = await page.textContent('#bannerText');
  assert.match(banner, /Offline/);
  await context.setOffline(false);
});

check('mobile layout has no horizontal overflow at 390px', async () => {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 0, `page is ${overflow}px wider than the viewport`);
});

check('primary controls are labelled for assistive tech', async () => {
  const names = await page.$$eval('input, #micBtn, #alertsBtn', (els) => els.filter((e) => !e.hidden).map((e) => e.getAttribute('aria-label') || e.labels?.[0]?.textContent || e.placeholder || e.textContent));
  assert.ok(names.every((n) => n && n.trim().length > 0), `unlabelled control among: ${JSON.stringify(names)}`);
});

let failed = 0;
for (const c of checks) {
  try {
    await c.fn();
    console.log(`PASS  ${c.name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${c.name}\n      ${e.message.split('\n')[0]}`);
  }
}
console.log(pageErrors.length ? `page errors: ${pageErrors.join(' | ')}` : 'no page errors');

await browser.close();
await inst.close();
await new Promise((r) => setTimeout(r, 200));
process.exit(failed || pageErrors.length ? 1 : 0);
