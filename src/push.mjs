import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const webpush = require('web-push');

export function createPushService({
  publicKey = process.env.VAPID_PUBLIC_KEY || '',
  privateKey = process.env.VAPID_PRIVATE_KEY || '',
  subject = process.env.VAPID_SUBJECT || 'mailto:support@pocketledger.app',
  webpushImpl = webpush,
} = {}) {
  let vapidPublicKey = publicKey.trim();
  let vapidPrivateKey = privateKey.trim();

  if (!vapidPublicKey || !vapidPrivateKey) {
    const generated = webpushImpl.generateVAPIDKeys();
    vapidPublicKey = generated.publicKey;
    vapidPrivateKey = generated.privateKey;
    if (process.env.NODE_ENV !== 'test') {
      console.log('[PocketLedger] Generated ephemeral VAPID keys. Set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY for persistent mobile push.');
    }
  }

  webpushImpl.setVapidDetails(subject, vapidPublicKey, vapidPrivateKey);

  function getPublicKey() {
    return vapidPublicKey;
  }

  async function sendToUser(ledger, userId, payload) {
    const subs = await ledger.listPushSubscriptions(userId);
    if (!subs || subs.length === 0) return { sent: 0, removed: 0 };

    const body = JSON.stringify({
      title: payload.title || 'PocketLedger',
      body: payload.body || '',
      url: payload.url || '/',
      tag: payload.tag || 'pocketledger-alert',
    });

    let sent = 0;
    let removed = 0;
    for (const sub of subs) {
      try {
        await webpushImpl.sendNotification(
          { endpoint: sub.endpoint, keys: sub.keys },
          body
        );
        sent += 1;
      } catch (err) {
        if (err?.statusCode === 404 || err?.statusCode === 410) {
          await ledger.deletePushSubscriptionByEndpoint(sub.endpoint);
          removed += 1;
        }
      }
    }
    return { sent, removed };
  }

  return {
    getPublicKey,
    sendToUser,
  };
}
