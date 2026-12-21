import * as webpush from 'web-push';

export function createPush({ db, cfg, log = console.error }) {
  const enabled = !!(cfg.vapidPublic && cfg.vapidPrivate);
  if (enabled) webpush.setVapidDetails(cfg.vapidSubject, cfg.vapidPublic, cfg.vapidPrivate);

  return {
    enabled,
    publicKey: cfg.vapidPublic || null,

    async subscribe(userId, sub) {
      await db.saveSubscription(userId, sub);
    },

    // Sends one notification per subscriber. Expired subscriptions (404/410) are removed.
    async notifyWicket(ball) {
      if (!enabled) return 0;
      const subs = await db.allSubscriptions();
      const payload = JSON.stringify({
        title: 'Wicket!',
        body: `${ball.batter} is out, ${ball.wicket.kind}. ${ball.commentary}`,
      });
      let sent = 0;
      await Promise.all(subs.map(async (s) => {
        try {
          await webpush.sendNotification(s.subscription, payload, { TTL: 60 });
          sent += 1;
        } catch (e) {
          if (e.statusCode === 404 || e.statusCode === 410) await db.deleteSubscription(s.endpoint);
          else log('push failed', e.statusCode ?? e.message);
        }
      }));
      return sent;
    },
  };
}
