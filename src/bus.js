// Every instance subscribes to the same channel, so a ball published by one instance reaches
// the WebSocket clients connected to every other instance.
import Redis from 'ioredis';

const CHANNEL = 'krikbuzz:match';

export async function createBus({ url, onMessage }) {
  if (!url) {
    return {
      mode: 'local',
      publish(msg) { onMessage(msg); },
      async close() {},
    };
  }
  const pub = new Redis(url, { lazyConnect: false, maxRetriesPerRequest: 3 });
  const sub = new Redis(url, { lazyConnect: false, maxRetriesPerRequest: 3 });
  await sub.subscribe(CHANNEL);
  sub.on('message', (_chan, data) => {
    try { onMessage(JSON.parse(data)); } catch { /* ignore malformed */ }
  });
  return {
    mode: 'redis',
    publish(msg) { pub.publish(CHANNEL, JSON.stringify(msg)).catch(() => {}); },
    async close() { sub.disconnect(); pub.disconnect(); },
  };
}
