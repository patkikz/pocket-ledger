import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createAppHandler } from '../src/server.mjs';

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

async function registerAndVerify(handler, email, sentOtps) {
  const reg = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/auth/register',
    headers: { 'content-type': 'application/json' },
    body: { email, password: 'password123' },
  });
  assert.equal(reg.status, 201);
  const otp = sentOtps.find((m) => m.to === email.toLowerCase());
  const ver = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/auth/verify-email',
    headers: { 'content-type': 'application/json' },
    body: { email, code: otp.code },
  });
  assert.equal(ver.status, 200);
  return extractCookiePair(ver);
}

test('Savings Goals CRUD, linked transfer contribution with 0-cent drift, and soft-archive', async () => {
  const sentOtps = [];
  const { handler, ledger } = createAppHandler({
    dbPath: ':memory:',
    mailer: {
      async sendEmailVerificationCode(payload) {
        sentOtps.push(payload);
        return { delivered: true, mode: 'mock' };
      },
    },
  });

  const unauthRes = await invokeHandler(handler, { method: 'GET', url: '/api/goals' });
  assert.equal(unauthRes.status, 401);

  const patCookie = await registerAndVerify(handler, 'goals@example.com', sentOtps);
  const outsiderCookie = await registerAndVerify(handler, 'stranger.goals@example.com', sentOtps);

  const dashInit = await invokeHandler(handler, { method: 'GET', url: '/api/dashboard', headers: { cookie: patCookie } });
  const patId = dashInit.json().user.id;
  const checking = ledger.createAccount(patId, { name: 'Checking', type: 'CASH_CHECKING', initialBalanceMinor: 100000, occurredOn: '2026-11-01' });
  const savings = ledger.createAccount(patId, { name: 'Emergency Savings', type: 'SAVINGS', initialBalanceMinor: 50000, occurredOn: '2026-11-01' });

  // Create linked Savings Goal
  const createRes = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/goals',
    headers: { 'content-type': 'application/json', cookie: patCookie },
    body: {
      name: 'Emergency Fund',
      targetAmountMinor: 100000,
      savedAmountMinor: 50000,
      linkedAccountId: savings.id,
      targetDate: '2027-06-01',
      color: '#10b981',
    },
  });
  assert.equal(createRes.status, 201);
  const goalId = createRes.json().goal.id;
  assert.equal(createRes.json().goal.percentComplete, 50);
  assert.equal(createRes.json().goal.remainingMinor, 50000);
  assert.equal(createRes.json().goal.linkedAccountName, 'Emergency Savings');

  // Contribute 250.00 via real TRANSFER from Checking -> Emergency Savings
  const contribTransfer = await invokeHandler(handler, {
    method: 'POST',
    url: `/api/goals/${goalId}/contribute`,
    headers: { 'content-type': 'application/json', cookie: patCookie },
    body: {
      amountMinor: 25000,
      sourceAccountId: checking.id,
      occurredOn: '2026-11-15',
      note: 'Nov contribution',
    },
  });
  assert.equal(contribTransfer.status, 200);
  assert.equal(contribTransfer.json().goal.savedAmountMinor, 75000);
  assert.equal(contribTransfer.json().goal.percentComplete, 75);
  assert.equal(contribTransfer.json().transaction.type, 'TRANSFER');
  assert.equal(contribTransfer.json().transaction.transferDestinationAccountId, savings.id);

  // Balances and dashboard integrity audits reconcile with 0-cent drift
  assert.equal(ledger.getAccount(patId, checking.id).cachedBalanceMinor, 75000);
  assert.equal(ledger.getAccount(patId, savings.id).cachedBalanceMinor, 75000);

  // Contribute 250.00 manual progress (no transfer) -> completes 100%, balances unchanged
  const contribManual = await invokeHandler(handler, {
    method: 'POST',
    url: `/api/goals/${goalId}/contribute`,
    headers: { 'content-type': 'application/json', cookie: patCookie },
    body: { amountMinor: 25000, occurredOn: '2026-11-20' },
  });
  assert.equal(contribManual.status, 200);
  assert.equal(contribManual.json().transaction, null);
  assert.equal(contribManual.json().goal.savedAmountMinor, 100000);
  assert.equal(contribManual.json().goal.percentComplete, 100);
  assert.equal(contribManual.json().goal.isCompleted, true);
  assert.equal(ledger.getAccount(patId, checking.id).cachedBalanceMinor, 75000);

  // Dashboard includes savingsGoals + 0-cent integrity
  const dashAfter = await invokeHandler(handler, { method: 'GET', url: '/api/dashboard', headers: { cookie: patCookie } });
  assert.equal(dashAfter.json().savingsGoals.length, 1);
  assert.equal(dashAfter.json().savingsGoals[0].isCompleted, true);
  assert.ok(dashAfter.json().integrityAudits.every((a) => a.isValid && a.driftMinor === 0));

  // Update target amount
  const patchRes = await invokeHandler(handler, {
    method: 'PATCH',
    url: `/api/goals/${goalId}`,
    headers: { 'content-type': 'application/json', cookie: patCookie },
    body: { name: '6-Month Fund', targetAmountMinor: 200000 },
  });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.json().goal.name, '6-Month Fund');
  assert.equal(patchRes.json().goal.percentComplete, 50);

  // Cross-tenant isolation: stranger cannot read, update, contribute, or delete Pat's goal
  const outsiderGet = await invokeHandler(handler, { method: 'GET', url: '/api/goals', headers: { cookie: outsiderCookie } });
  assert.equal(outsiderGet.json().goals.length, 0);
  const outsiderPatch = await invokeHandler(handler, {
    method: 'PATCH',
    url: `/api/goals/${goalId}`,
    headers: { 'content-type': 'application/json', cookie: outsiderCookie },
    body: { name: 'Hacked' },
  });
  assert.equal(outsiderPatch.status, 403);
  const outsiderContrib = await invokeHandler(handler, {
    method: 'POST',
    url: `/api/goals/${goalId}/contribute`,
    headers: { 'content-type': 'application/json', cookie: outsiderCookie },
    body: { amountMinor: 1000 },
  });
  assert.equal(outsiderContrib.status, 403);

  // Soft-archive DELETE removes goal from active lists
  const delRes = await invokeHandler(handler, { method: 'DELETE', url: `/api/goals/${goalId}`, headers: { cookie: patCookie } });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.json().goal.isArchived, true);
  const listAfterDel = await invokeHandler(handler, { method: 'GET', url: '/api/goals', headers: { cookie: patCookie } });
  assert.equal(listAfterDel.json().goals.length, 0);
});

test('Savings Goals isolate Personal and Household scopes', async () => {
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

  const patCookie = await registerAndVerify(handler, 'hh.goals@example.com', sentOtps);
  await invokeHandler(handler, {
    method: 'POST',
    url: '/api/household',
    headers: { 'content-type': 'application/json', cookie: patCookie },
    body: { name: 'Family' },
  });

  const createHhGoal = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/goals?scope=household',
    headers: { 'content-type': 'application/json', cookie: patCookie },
    body: { name: 'Family Vacation', targetAmountMinor: 300000, savedAmountMinor: 50000 },
  });
  assert.equal(createHhGoal.status, 201);

  const hhGoals = await invokeHandler(handler, { method: 'GET', url: '/api/goals?scope=household', headers: { cookie: patCookie } });
  assert.equal(hhGoals.json().goals.length, 1);
  assert.equal(hhGoals.json().goals[0].name, 'Family Vacation');

  const personalGoals = await invokeHandler(handler, { method: 'GET', url: '/api/goals?scope=personal', headers: { cookie: patCookie } });
  assert.equal(personalGoals.json().goals.length, 0);
});
