// KrikBuzz Live - WebSocket load test with RTT diagnostics
// Example:
// node scripts/loadtest.js --urls https://krikbuzz-live-e52w.onrender.com --clients 50 --seconds 60

import { WebSocket } from 'ws';
import { performance } from 'node:perf_hooks';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};

const urls = arg('urls', 'http://localhost:3000')
  .split(',')
  .map((u) => u.trim());

const clientCount = Number(arg('clients', 50));
const seconds = Number(arg('seconds', 30));

const pct = (arr, p) => {
  if (!arr.length) return null;

  const sorted = [...arr].sort((a, b) => a - b);

  return sorted[
    Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  ];
};

const max = (arr) => arr.length ? Math.max(...arr) : null;

async function main() {
  const startResponse = await fetch(`${urls[0]}/api/matches/demo`);

if (!startResponse.ok) {
  throw new Error(`Initial match request failed: HTTP ${startResponse.status}`);
}

const start = await startResponse.json();

if (!Number.isFinite(Number(start.lastSeq))) {
  throw new Error('Initial match response has an invalid lastSeq');
}

  const since = Number(start.lastSeq);

  console.log(
    `Starting ${clientCount} clients over ${urls.length} instance(s) from seq ${since} for ${seconds}s`
  );

  const clients = [];

  for (let i = 0; i < clientCount; i++) {
    const base = urls[i % urls.length].replace(/^http/, 'ws');

    const ws = new WebSocket(
      `${base}/ws?matchId=demo&since=${since}`
    );

    const rec = {
      ws,
      seqs: new Set(),
      latencies: [],
      rtt: [],
      pingStarted: new Map(),
      pingTimer: null,
      pingCounter: 0,
      outOfOrder: 0,
      duplicates: 0,
      last: since,
      ready: false,
      error: null,
    };

    ws.on('message', (data) => {
  let m;

  try {
    m = JSON.parse(data);
  } catch {
    rec.error = 'Invalid JSON received from WebSocket';
    return;
  }

      if (m.type === 'ready') {
        rec.ready = true;

        if (!rec.pingTimer) {
          rec.pingTimer = setInterval(() => {
            if (ws.readyState !== WebSocket.OPEN) return;

            const id = `${i}-${++rec.pingCounter}`;

            rec.pingStarted.set(id, performance.now());

            ws.ping(id);
          }, 5000);
        }

        return;
      }

      if (m.type !== 'ball') return;

      const seq = Number(m.seq);

      if (rec.seqs.has(seq)) {
        rec.duplicates++;
      } else {
        if (seq <= rec.last) {
          rec.outOfOrder++;
        } else {
          rec.last = seq;
        }

        rec.seqs.add(seq);
      }

      // This metric depends on client/server wall-clock synchronization.
      rec.latencies.push(Date.now() - Number(m.ts));
    });

    ws.on('pong', (data) => {
      const id = data.toString();
      const started = rec.pingStarted.get(id);

      if (started !== undefined) {
        rec.rtt.push(performance.now() - started);
        rec.pingStarted.delete(id);
      }
    });

    ws.on('error', (e) => {
      rec.error = e.message;
    });

    clients.push(rec);
  }

  await new Promise((resolve) => setTimeout(resolve, 1500));

  console.log(
    `Connected: ${clients.filter((c) => c.ready).length}/${clientCount} ready`
  );

  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));

  // Allow in-flight balls to arrive.
  await new Promise((resolve) => setTimeout(resolve, 1200));

  const endResponse = await fetch(`${urls[0]}/api/matches/demo`);

if (!endResponse.ok) {
  throw new Error(`Final match request failed: HTTP ${endResponse.status}`);
}

const end = await endResponse.json();

if (!Number.isFinite(Number(end.lastSeq))) {
  throw new Error('Final match response has an invalid lastSeq');
}

  for (const c of clients) {
    clearInterval(c.pingTimer);
    c.ws.close();
  }

  await new Promise((resolve) => setTimeout(resolve, 200));

  const highestReceived = Math.max(
    since,
    ...clients.flatMap((c) => [...c.seqs])
  );

  const produced = Math.max(
    Number(end.lastSeq),
    highestReceived
  ) - since;

  const latencies = clients.flatMap((c) => c.latencies);
  const rtt = clients.flatMap((c) => c.rtt);

  const perClientMissing = clients.map(
    (c) => Math.max(0, produced - c.seqs.size)
  );

  const report = {
    clients: clientCount,
    readyClients: clients.filter((c) => c.ready).length,
    instances: urls.length,

    ballsProduced: produced,
    deliveriesReceived: latencies.length,
    expectedDeliveries: produced * clientCount,

    missingDeliveries: perClientMissing.reduce((a, b) => a + b, 0),

    duplicateDeliveries: clients.reduce(
      (a, c) => a + c.duplicates, 0
    ),

    outOfOrderDeliveries: clients.reduce(
      (a, c) => a + c.outOfOrder, 0
    ),

    clockDependentServerTimestampMs: {
      p50: pct(latencies, 50),
      p95: pct(latencies, 95),
      p99: pct(latencies, 99),
      max: max(latencies),
    },

    webSocketRttMs: {
      samples: rtt.length,
      p50: pct(rtt, 50),
      p95: pct(rtt, 95),
      p99: pct(rtt, 99),
      max: max(rtt),
    },

    clientErrors: clients.filter((c) => c.error).length,
  };

  console.log('\nLOAD TEST REPORT');
  console.log(JSON.stringify(report, null, 2));

  const pass =
    report.readyClients === clientCount &&
    report.missingDeliveries === 0 &&
    report.duplicateDeliveries === 0 &&
    report.outOfOrderDeliveries === 0 &&
    report.clientErrors === 0;

  console.log(
    pass
      ? '\nPASS: delivery completeness and ordering checks passed. RTT is reported separately.'
      : '\nFAIL: delivery or connection checks failed. See report above.'
  );

  process.exit(pass ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
