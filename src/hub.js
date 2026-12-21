// WebSocket hub. Replay-then-live ordering per client:
//   1. the client is registered immediately, but live balls are queued while it is replaying
//   2. missed balls are read from Postgres in order and sent
//   3. queued live balls with a higher seq are flushed
//   4. "ready" is sent, and live balls go straight out from then on
// A ball is never sent twice, never skipped, and never sent out of order.
const MAX_BUFFERED = 1_000_000;

export function createHub({ db, log = console.error }) {
  const clients = new Set();

  function deliver(msg) {
    const data = JSON.stringify(msg); // serialise once for everyone
    for (const c of clients) {
      if (c.ws.readyState !== 1) continue;
      if (msg.type === 'ball') {
        if (c.replaying) { c.queue.push(msg); continue; }
        if (msg.seq <= c.lastSent) continue;
        c.lastSent = msg.seq;
      }
      if (c.ws.bufferedAmount > MAX_BUFFERED) { c.ws.terminate(); continue; } // drop a client that cannot keep up
      c.ws.send(data);
    }
  }

  async function attach(ws, since) {
    const c = { ws, lastSent: since, replaying: true, queue: [], isAlive: true };
    clients.add(c);
    ws.on('pong', () => { c.isAlive = true; });
    const drop = () => clients.delete(c);
    ws.on('close', drop);
    ws.on('error', drop);
    try {
      let cursor = since;
      for (;;) {
        const rows = await db.ballsAfter(cursor, 500);
        for (const b of rows) {
          if (ws.readyState !== 1) return;
          ws.send(JSON.stringify({ type: 'ball', ...b }));
          c.lastSent = b.seq;
          cursor = b.seq;
        }
        if (rows.length < 500) break;
      }
      c.replaying = false;
      for (const m of c.queue) {
        if (m.seq > c.lastSent) { ws.send(JSON.stringify(m)); c.lastSent = m.seq; }
      }
      c.queue = [];
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ready', lastSeq: c.lastSent }));
    } catch (e) {
      log('replay failed', e);
      ws.close(1011, 'replay failed');
    }
  }

  return {
    deliver,
    attach,
    get size() { return clients.size; },
    heartbeat() {
      for (const c of clients) {
        if (!c.isAlive) { c.ws.terminate(); clients.delete(c); continue; }
        c.isAlive = false;
        c.ws.ping();
      }
    },
    closeAll() {
      for (const c of clients) c.ws.terminate();
      clients.clear();
    },
  };
}
