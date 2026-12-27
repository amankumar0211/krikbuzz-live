import Redis from 'ioredis';

const DEFAULT_CHANNEL = 'krikbuzz:match';

export async function createBus({ url, channel = DEFAULT_CHANNEL, onMessage }) {
  if (!url) {
    return {
      mode: 'local',
      async publish(msg) {
        onMessage(msg);
      },
      async close() {},
    };
  }

  const pub = new Redis(url, {
    lazyConnect: false,
    maxRetriesPerRequest: 3,
  });

  const sub = new Redis(url, {
    lazyConnect: false,
    maxRetriesPerRequest: 3,
  });

  sub.on('message', (receivedChannel, data) => {
    if (receivedChannel !== channel) return;

    try {
      onMessage(JSON.parse(data));
    } catch (err) {
      console.error('Redis message handling error:', err.message);
    }
  });

  try {
    await sub.subscribe(channel);
    await pub.ping();
  } catch (err) {
    sub.disconnect();
    pub.disconnect();
    throw err;
  }

  return {
    mode: 'redis',

    async publish(msg) {
      return pub.publish(channel, JSON.stringify(msg));
    },

    async close() {
      await Promise.all([
        sub.quit(),
        pub.quit(),
      ]);
    },
  };
}