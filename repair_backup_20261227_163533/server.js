import { fileURLToPath } from 'node:url';
import { createInstance } from './src/app.js';

export { createInstance };

export function configFromEnv(env = process.env) {
  return {
    port: Number(env.PORT) || 3000,
    tickMs: Number(env.TICK_MS) || 3000,
    databaseUrl: env.DATABASE_URL,
    redisUrl: env.REDIS_URL || undefined,
    redisChannel: env.REDIS_CHANNEL || 'krikbuzz:match',
    secret: env.TOKEN_SECRET,
    adminEmails: (env.ADMIN_EMAILS || 'admin@krikbuzz.dev').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean),
    adminEmail: env.ADMIN_EMAIL || undefined,
    adminPassword: env.ADMIN_PASSWORD || undefined,
    vapidPublic: env.VAPID_PUBLIC_KEY,
    vapidPrivate: env.VAPID_PRIVATE_KEY,
    vapidSubject: env.VAPID_SUBJECT || 'mailto:admin@krikbuzz.dev',
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cfg = configFromEnv();
  if (!cfg.databaseUrl) {
    console.error('DATABASE_URL is required (Postgres connection string)');
    process.exit(1);
  }
  const instance = await createInstance(cfg);
  console.log(`Krikbuzz Live on http://localhost:${instance.port} (redis: ${cfg.redisUrl ? 'on' : 'off'})`);
  const shutdown = async () => { await instance.close(); process.exit(0); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
