import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createAppHandler } from '../src/server.mjs';
import { createPushService } from '../src/push.mjs';

async function invokeHandler(handler, { method = 'GET', url = '/', headers = {}, body = null } = {}) {
  const rawBody = body !== null && body !== undefined
    ? (typeof body === 'string' ? body : JSON.stringify(body))
    : null;
  const req = Readable.from(rawBody ? [Buffer.from(rawBody)] : []);
  req.method = method;
  req.url = url;
  req.headers = { host: 'localhost:3000', ...headers };

  let status = 200;
  const resHeaders = {};
  const chunks = [];
  const res = {
    writeHead(code, hdrs = {}) {
      status = code;
      for (const [k, v] of Object.entries(hdrs)) {
        resHeaders[k.toLowerCase()] = v;
      }
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    },
  };

  await handler(req, res);
  const text = Buffer.concat(chunks).toString('utf8');
  return {
    status,
    headers: resHeaders,
    text,
    json() {
      return text ? JSON.parse(text) : null;
    },
  };
}

function extractCookiePair(res) {
  const setCookie = res.headers['set-cookie'];
  const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  return String(first || '').split(';')[0];
}

async function registerAndVerify(handler, email, displayName, sentOtps) {
  const reg = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/auth/register',
    headers: { 'content-type': 'application/json' },
    body: { email, password: 'password123' },
  });
  assert.equal(reg.status, 201);
  const otp = sentOtps.find((m) => m.to === email);
  const ver = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/auth/verify-email',
    headers: { 'content-type': 'application/json' },
    body: { email, code: otp.code },
  });
  assert.equal(ver.status, 200);
  const cookie = extractCookiePair(ver);
  await invokeHandler(handler, {
    method: 'PATCH',
    url: '/api/profile',
    headers: { 'content-type': 'application/json', cookie },
    body: { displayName },
  });
  return cookie;
}

test('In-app notifications: partner activity, budget cap deduplication, due bills, and read/read-all', async () => {
  const sentOtps = [];
  const { handler } = createAppHandler({
    dbPath: ':memory:',
    mailer: {
      async sendEmailVerificationCode(payload) {
        sentOtps.push(payload);
        return { delivered: true, mode: 'mock' };
      },
    },
  });

  const patCookie = await registerAndVerify(handler, 'pat-notif@example.com', 'Pat', sentOtps);
  const anaCookie = await registerAndVerify(handler, 'ana-notif@example.com', 'Ana', sentOtps);

  // Create household + invite + join
  await invokeHandler(handler, {
    method: 'POST',
    url: '/api/household',
    headers: { 'content-type': 'application/json', cookie: patCookie },
    body: { name: 'Almario Residence' },
  });
  const inv = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/household/invite',
    headers: { 'content-type': 'application/json', cookie: patCookie },
    body: {},
  });
  await invokeHandler(handler, {
    method: 'POST',
    url: '/api/household/join',
    headers: { 'content-type': 'application/json', cookie: anaCookie },
    body: { code: inv.json().invite.code },
  });

  // Pat receives a join notification; Ana does not
  const patNotifs1 = await invokeHandler(handler, { method: 'GET', url: '/api/notifications', headers: { cookie: patCookie } });
  assert.equal(patNotifs1.status, 200);
  assert.ok(patNotifs1.json().items.some((n) => n.kind === 'PARTNER_ACTIVITY' && n.title.includes('Ana joined')));

  const anaNotifs1 = await invokeHandler(handler, { method: 'GET', url: '/api/notifications', headers: { cookie: anaCookie } });
  assert.equal(anaNotifs1.json().items.length, 0);

  // Create Household account and log an expense hitting >80% of Groceries cap (500.00 -> 420.00)
  const accRes = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/accounts?scope=household',
    headers: { 'content-type': 'application/json', cookie: patCookie },
    body: { name: 'Joint Pool', type: 'CASH_CHECKING', initialBalanceMinor: 100000 },
  });
  const hhAccId = accRes.json().account.id;
  const today = new Date().toISOString().slice(0, 10);
  const dash = await invokeHandler(handler, {
    method: 'GET',
    url: `/api/dashboard?scope=household&date=${today}`,
    headers: { cookie: anaCookie },
  });
  const groceries = dash.json().categories.find((c) => c.name === 'Groceries');

  // Ana logs 420.00 (84% of 500.00 cap)
  await invokeHandler(handler, {
    method: 'POST',
    url: '/api/transactions?scope=household',
    headers: { 'content-type': 'application/json', cookie: anaCookie },
    body: { type: 'EXPENSE', amountMinor: 42000, accountId: hhAccId, categoryId: groceries.id, occurredOn: today, note: 'Market' },
  });

  // Ana logs another 10.00 (86% -> same 80% threshold should deduplicate!)
  await invokeHandler(handler, {
    method: 'POST',
    url: '/api/transactions?scope=household',
    headers: { 'content-type': 'application/json', cookie: anaCookie },
    body: { type: 'EXPENSE', amountMinor: 1000, accountId: hhAccId, categoryId: groceries.id, occurredOn: today, note: 'Extra' },
  });

  // Add a recurring bill due today
  await invokeHandler(handler, {
    method: 'POST',
    url: '/api/recurring?scope=household',
    headers: { 'content-type': 'application/json', cookie: patCookie },
    body: { title: 'Electricity', type: 'EXPENSE', defaultAmountMinor: 296401, accountId: hhAccId, categoryId: groceries.id, frequency: 'MONTHLY', nextDueDate: today },
  });

  const patNotifs2 = await invokeHandler(handler, { method: 'GET', url: '/api/notifications', headers: { cookie: patCookie } });
  const items = patNotifs2.json().items;
  assert.ok(items.some((n) => n.kind === 'PARTNER_ACTIVITY' && n.title.includes('Ana logged')));
  assert.equal(items.filter((n) => n.kind === 'BUDGET_ALERT').length, 1);
  assert.equal(items.filter((n) => n.kind === 'DUE_BILL' && n.title.includes('Electricity')).length, 1);

  // Calling GET /api/notifications again does not duplicate the due bill alert
  const patNotifs3 = await invokeHandler(handler, { method: 'GET', url: '/api/notifications', headers: { cookie: patCookie } });
  assert.equal(patNotifs3.json().items.filter((n) => n.kind === 'DUE_BILL' && n.title.includes('Electricity')).length, 1);

  // Mark one read, then mark all read
  const firstId = items[0].id;
  const readOne = await invokeHandler(handler, { method: 'POST', url: `/api/notifications/${firstId}/read`, headers: { cookie: patCookie } });
  assert.equal(readOne.status, 200);
  assert.equal(readOne.json().unreadCount, items.length - 1);

  const readAll = await invokeHandler(handler, { method: 'POST', url: '/api/notifications/read-all', headers: { cookie: patCookie } });
  assert.equal(readAll.status, 200);
  assert.equal(readAll.json().unreadCount, 0);

  // Disable notifyPartner preference for Pat -> future partner activity is suppressed
  await invokeHandler(handler, {
    method: 'PATCH',
    url: '/api/profile',
    headers: { 'content-type': 'application/json', cookie: patCookie },
    body: { notifyPartner: false },
  });
  await invokeHandler(handler, {
    method: 'POST',
    url: '/api/transactions?scope=household',
    headers: { 'content-type': 'application/json', cookie: anaCookie },
    body: { type: 'EXPENSE', amountMinor: 500, accountId: hhAccId, categoryId: groceries.id, occurredOn: today, note: 'Bread' },
  });
  const patNotifs4 = await invokeHandler(handler, { method: 'GET', url: '/api/notifications', headers: { cookie: patCookie } });
  assert.equal(patNotifs4.json().unreadCount, 0);
});

test('Web Push: subscribe, send test push, auto-clean 410 Gone endpoints, and unsubscribe', async () => {
  const sentOtps = [];
  const pushedPayloads = [];
  let shouldThrowGone = false;

  const mockPushService = createPushService({
    publicKey: 'BMockPublicKeyForTesting1234567890abcdef',
    privateKey: 'MockPrivateKeyForTesting123456',
    webpushImpl: {
      setVapidDetails() {},
      generateVAPIDKeys() {
        return { publicKey: 'pub', privateKey: 'priv' };
      },
      async sendNotification(sub, body) {
        if (shouldThrowGone) {
          const err = new Error('Gone');
          err.statusCode = 410;
          throw err;
        }
        pushedPayloads.push({ endpoint: sub.endpoint, payload: JSON.parse(body) });
      },
    },
  });

  const { handler, ledger } = createAppHandler({
    dbPath: ':memory:',
    pushService: mockPushService,
    mailer: {
      async sendEmailVerificationCode(payload) {
        sentOtps.push(payload);
        return { delivered: true, mode: 'mock' };
      },
    },
  });

  const cookie = await registerAndVerify(handler, 'push@example.com', 'PushUser', sentOtps);

  const keyRes = await invokeHandler(handler, { method: 'GET', url: '/api/push/vapid-public-key', headers: { cookie } });
  assert.equal(keyRes.status, 200);
  assert.equal(keyRes.json().publicKey, 'BMockPublicKeyForTesting1234567890abcdef');

  const subRes = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/push/subscribe',
    headers: { 'content-type': 'application/json', cookie },
    body: {
      endpoint: 'https://push.example.com/sub/1',
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    },
  });
  assert.equal(subRes.status, 201);

  const testRes = await invokeHandler(handler, { method: 'POST', url: '/api/push/test', headers: { cookie } });
  assert.equal(testRes.status, 200);
  assert.equal(testRes.json().sent, 1);
  assert.equal(pushedPayloads.length, 1);
  assert.equal(pushedPayloads[0].payload.title, 'PocketLedger');

  // Simulate 410 Gone -> subscription is automatically pruned
  shouldThrowGone = true;
  const goneRes = await invokeHandler(handler, { method: 'POST', url: '/api/push/test', headers: { cookie } });
  assert.equal(goneRes.status, 200);
  assert.equal(goneRes.json().removed, 1);

  const meRes = await invokeHandler(handler, { method: 'GET', url: '/api/auth/me', headers: { cookie } });
  assert.equal(ledger.listPushSubscriptions(meRes.json().user.id).length, 0);

  // Re-subscribe and delete explicitly
  shouldThrowGone = false;
  await invokeHandler(handler, {
    method: 'POST',
    url: '/api/push/subscribe',
    headers: { 'content-type': 'application/json', cookie },
    body: {
      endpoint: 'https://push.example.com/sub/2',
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    },
  });
  const delRes = await invokeHandler(handler, {
    method: 'DELETE',
    url: '/api/push/subscribe',
    headers: { 'content-type': 'application/json', cookie },
    body: { endpoint: 'https://push.example.com/sub/2' },
  });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.json().deleted, true);
});
