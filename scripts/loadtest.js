// Load test for the brief's realtime check: N fans on the live link, every ball to every fan within 1 s.
//   node scripts/loadtest.js --urls http://localhost:3000,http://localhost:3001 --clients 50 --seconds 40
// Clients are spread round-robin across the listed instances. Each client records every ball's
// arrival latency (server ts to client receipt) and checks for gaps, duplicates and ordering.
import { WebSocket } from 'ws';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const urls = arg('urls', 'http://localhost:3000').split(',').map((u) => u.trim());
const clientCount = Number(arg('clients', 50));
const seconds = Number(arg('seconds', 30));
const SLO_MS = 1000;

const pct = (arr, p) => {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

async function main() {
  const start = await (await fetch(`${urls[0]}/api/matches/demo`)).json();
  const since = start.lastSeq;
  console.log(`starting ${clientCount} clients over ${urls.length} instance(s) from seq ${since} for ${seconds}s`);

  const clients = [];
  for (let i = 0; i < clientCount; i++) {
    const base = urls[i % urls.length].replace(/^http/, 'ws');
    const ws = new WebSocket(`${base}/ws?matchId=demo&since=${since}`);
    const rec = { ws, seqs: [], latencies: [], outOfOrder: 0, duplicates: 0, last: since, ready: false, error: null };
    ws.on('message', (d) => {
      const m = JSON.parse(d);
      if (m.type === 'ready') { rec.ready = true; return; }
      if (m.type !== 'ball') return;
      const now = Date.now();
      if (rec.seqs.includes(m.seq)) rec.duplicates++;
      else if (m.seq <= rec.last) rec.outOfOrder++;
      else rec.last = m.seq;
      rec.seqs.push(m.seq);
      rec.latencies.push(now - m.ts);
    });
    ws.on('error', (e) => { rec.error = e.message; });
    clients.push(rec);
  }
  await new Promise((r) => setTimeout(r, 1500));
  console.log(`connected: ${clients.filter((c) => c.ready).length}/${clientCount} ready`);

  await new Promise((r) => setTimeout(r, seconds * 1000));
  // Drain for one tick so in-flight balls land, then snapshot the sequence before closing.
  await new Promise((r) => setTimeout(r, 1200));
  const end = await (await fetch(`${urls[0]}/api/matches/demo`)).json();
  clients.forEach((c) => c.ws.close());
  await new Promise((r) => setTimeout(r, 200));

  const highestReceived = Math.max(since, ...clients.flatMap((c) => c.seqs));
  const produced = Math.max(end.lastSeq, highestReceived) - since;
  const latencies = clients.flatMap((c) => c.latencies);
  const perClientMissing = clients.map((c) => produced - c.seqs.length);
  const totalMissing = perClientMissing.reduce((a, b) => a + Math.max(0, b), 0);
  const within = latencies.filter((l) => l <= SLO_MS).length;
  const report = {
    clients: clientCount,
    instances: urls.length,
    ballsProduced: produced,
    deliveriesReceived: latencies.length,
    expectedDeliveries: produced * clientCount,
    missingDeliveries: totalMissing,
    duplicateDeliveries: clients.reduce((a, c) => a + c.duplicates, 0),
    outOfOrderDeliveries: clients.reduce((a, c) => a + c.outOfOrder, 0),
    latencyMs: { p50: pct(latencies, 50), p95: pct(latencies, 95), p99: pct(latencies, 99), max: Math.max(...latencies) },
    shareWithin1s: latencies.length ? +(within / latencies.length).toFixed(4) : null,
    clientErrors: clients.filter((c) => c.error).length,
  };
  console.log(JSON.stringify(report, null, 2));
  const pass = totalMissing === 0 && report.duplicateDeliveries === 0 && report.outOfOrderDeliveries === 0 && report.shareWithin1s === 1;
  console.log(pass ? 'PASS: every ball reached every client, in order, within 1 s' : 'FAIL: see report above');
  process.exit(pass ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
