
// WebSocket hub with ordered replay and PostgreSQL gap recovery.
//
// Guarantees:
// 1. Clients are registered before replay starts.
// 2. Live balls are queued while replay is running.
// 3. Missing sequence numbers are recovered from PostgreSQL.
// 4. Each client processes ball delivery serially.
// 5. Duplicate and already-delivered balls are ignored.

const MAX_BUFFERED = 1_000_000;
const BATCH_SIZE = 500;

export function createHub({ db, log = console.error }) {
  const clients = new Set();

  function removeClient(c) {
    clients.delete(c);
    c.queue = [];
  }

  function send(c, msg) {
    if (c.ws.readyState !== 1) return false;

    if (c.ws.bufferedAmount > MAX_BUFFERED) {
      c.ws.terminate();
      removeClient(c);
      return false;
    }

    c.ws.send(JSON.stringify(msg));
    return true;
  }

  async function recoverTo(c, targetSeq) {
    while (
      c.ws.readyState === 1 &&
      c.lastSent < targetSeq
    ) {
      const rows = await db.ballsAfter(
        c.lastSent,
        BATCH_SIZE
      );

      if (!rows.length) {
        throw new Error(
          `Cannot recover sequence ${c.lastSent + 1}`
        );
      }

      for (const ball of rows) {
        if (c.ws.readyState !== 1) return;

        if (ball.seq <= c.lastSent) continue;

        if (ball.seq !== c.lastSent + 1) {
          throw new Error(
            `Sequence gap in database: expected ${c.lastSent + 1}, received ${ball.seq}`
          );
        }

        if (!send(c, { type: 'ball', ...ball })) return;

        c.lastSent = ball.seq;

        if (c.lastSent >= targetSeq) return;
      }
    }
  }

  async function processQueue(c) {
    if (c.processing || c.replaying) return;

    c.processing = true;

    try {
      while (c.ws.readyState === 1 && c.queue.length) {
        c.queue.sort((a, b) => a.seq - b.seq);

        const msg = c.queue.shift();

        if (msg.seq <= c.lastSent) continue;

        if (msg.seq > c.lastSent + 1) {
          // Recover the missing range, including this event,
          // from the persistent database.
          await recoverTo(c, msg.seq);

          // Any duplicate queued event will be ignored
          // on the next iteration.
          continue;
        }

        if (!send(c, msg)) return;

        c.lastSent = msg.seq;
      }
    } catch (error) {
      log('live recovery failed', error);

      if (c.ws.readyState === 1) {
        c.ws.close(1011, 'live recovery failed');
      }

      removeClient(c);
    } finally {
      c.processing = false;

      // An event may have arrived while recovery was awaiting
      // PostgreSQL. Process it after the current operation.
      if (
        c.ws.readyState === 1 &&
        !c.replaying &&
        c.queue.length
      ) {
        void processQueue(c);
      }
    }
  }

  function deliver(msg) {
    const data = JSON.stringify(msg);

    for (const c of clients) {
      if (c.ws.readyState !== 1) continue;

      if (msg.type === 'ball') {
        if (c.replaying || c.processing) {
          c.queue.push(msg);
          continue;
        }

        if (msg.seq <= c.lastSent) continue;

        if (msg.seq > c.lastSent + 1) {
          c.queue.push(msg);
          void processQueue(c);
          continue;
        }

        if (c.ws.bufferedAmount > MAX_BUFFERED) {
          c.ws.terminate();
          removeClient(c);
          continue;
        }

        c.lastSent = msg.seq;
        c.ws.send(data);
        continue;
      }

      if (c.ws.bufferedAmount > MAX_BUFFERED) {
        c.ws.terminate();
        removeClient(c);
        continue;
      }

      c.ws.send(data);
    }
  }

  async function attach(ws, since) {
    const c = {
      ws,
      lastSent: since,
      replaying: true,
      processing: false,
      queue: [],
      isAlive: true,
    };

    clients.add(c);

    ws.on('pong', () => {
      c.isAlive = true;
    });

    const drop = () => removeClient(c);

    ws.on('close', drop);
    ws.on('error', drop);

    try {
      // Initial replay.
      for (;;) {
        const rows = await db.ballsAfter(
          c.lastSent,
          BATCH_SIZE
        );

        if (ws.readyState !== 1) {
          removeClient(c);
          return;
        }

        for (const ball of rows) {
          if (ball.seq <= c.lastSent) continue;

          if (ball.seq !== c.lastSent + 1) {
            throw new Error(
              `Replay sequence gap: expected ${c.lastSent + 1}, received ${ball.seq}`
            );
          }

          if (!send(c, { type: 'ball', ...ball })) return;

          c.lastSent = ball.seq;
        }

        if (rows.length < BATCH_SIZE) break;
      }

      // Switch to queued live delivery.
      c.replaying = false;

      await processQueue(c);

      if (ws.readyState === 1) {
        send(c, {
          type: 'ready',
          lastSeq: c.lastSent,
        });
      }
    } catch (error) {
      log('replay failed', error);

      if (ws.readyState === 1) {
        ws.close(1011, 'replay failed');
      }

      removeClient(c);
    }
  }

  return {
    deliver,
    attach,

    get size() {
      return clients.size;
    },

    heartbeat() {
      for (const c of clients) {
        if (!c.isAlive) {
          c.ws.terminate();
          removeClient(c);
          continue;
        }

        c.isAlive = false;
        c.ws.ping();
      }
    },

    closeAll() {
      for (const c of clients) {
        c.ws.terminate();
      }

      clients.clear();
    },
  };
}
