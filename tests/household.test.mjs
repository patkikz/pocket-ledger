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

test('Household workspace: create, invite, join, pool 15th/30th salaries with author attribution, and isolate Personal', async () => {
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

  const patCookie = await registerAndVerify(handler, 'pat@example.com', 'Pat', sentOtps);
  const wifeCookie = await registerAndVerify(handler, 'wife@example.com', 'Ana', sentOtps);
  const outsiderCookie = await registerAndVerify(handler, 'outsider@example.com', 'Outsider', sentOtps);

  // Solo user has no household
  const soloMe = await invokeHandler(handler, { method: 'GET', url: '/api/household', headers: { cookie: patCookie } });
  assert.equal(soloMe.json().household, null);

  // Pat creates personal account (private)
  const patPersonalAcc = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/accounts',
    headers: { 'content-type': 'application/json', cookie: patCookie },
    body: { name: 'Pat Personal Wallet', type: 'CASH_CHECKING', initialBalanceMinor: 100000 },
  });
  assert.equal(patPersonalAcc.status, 201);

  // Pat creates Household and generates invite code
  const createHh = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/household',
    headers: { 'content-type': 'application/json', cookie: patCookie },
    body: { name: 'Home Budget' },
  });
  assert.equal(createHh.status, 201);
  assert.equal(createHh.json().household.name, 'Home Budget');

  const invRes = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/household/invite',
    headers: { 'content-type': 'application/json', cookie: patCookie },
    body: {},
  });
  assert.equal(invRes.status, 201);
  const code = invRes.json().invite.code;
  assert.equal(code.length, 6);

  // Wife joins with invite code
  const joinRes = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/household/join',
    headers: { 'content-type': 'application/json', cookie: wifeCookie },
    body: { code },
  });
  assert.equal(joinRes.status, 200);
  assert.equal(joinRes.json().household.members.length, 2);

  // Reusing the same invite code fails
  const reuseRes = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/household/join',
    headers: { 'content-type': 'application/json', cookie: outsiderCookie },
    body: { code },
  });
  assert.equal(reuseRes.status, 404);

  // Outsider cannot access household dashboard
  const outsiderDash = await invokeHandler(handler, {
    method: 'GET',
    url: '/api/dashboard?scope=household',
    headers: { cookie: outsiderCookie },
  });
  assert.equal(outsiderDash.status, 403);

  // Update household to SEMI_MONTHLY cycle
  const patchHh = await invokeHandler(handler, {
    method: 'PATCH',
    url: '/api/household',
    headers: { 'content-type': 'application/json', cookie: wifeCookie },
    body: { budgetCycleFrequency: 'SEMI_MONTHLY', currencyCode: 'PHP' },
  });
  assert.equal(patchHh.status, 200);
  assert.equal(patchHh.json().household.budgetCycleFrequency, 'SEMI_MONTHLY');

  // Create shared household pool account & log both salaries on 15th
  const hhAccRes = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/accounts?scope=household',
    headers: { 'content-type': 'application/json', cookie: patCookie },
    body: { name: 'Joint Pool', type: 'CASH_CHECKING', initialBalanceMinor: 0 },
  });
  assert.equal(hhAccRes.status, 201);
  const hhAccId = hhAccRes.json().account.id;

  const hhDashInit = await invokeHandler(handler, {
    method: 'GET',
    url: '/api/dashboard?scope=household&date=2026-11-15',
    headers: { cookie: wifeCookie },
  });
  assert.equal(hhDashInit.status, 200);
  assert.equal(hhDashInit.json().cycleStart, '2026-11-01');
  assert.equal(hhDashInit.json().cycleEnd, '2026-11-15');
  const incomeCat = hhDashInit.json().categories.find((c) => c.kind === 'INCOME');
  const groceriesCat = hhDashInit.json().categories.find((c) => c.name === 'Groceries');

  // Pat deposits 25,000.00 on Nov 15
  await invokeHandler(handler, {
    method: 'POST',
    url: '/api/transactions?scope=household',
    headers: { 'content-type': 'application/json', cookie: patCookie },
    body: { type: 'INCOME', amountMinor: 2500000, accountId: hhAccId, categoryId: incomeCat.id, occurredOn: '2026-11-15', note: 'Pat 15th Salary' },
  });

  // Ana deposits 20,000.00 on Nov 15 and logs 3,500.00 groceries
  await invokeHandler(handler, {
    method: 'POST',
    url: '/api/transactions?scope=household',
    headers: { 'content-type': 'application/json', cookie: wifeCookie },
    body: { type: 'INCOME', amountMinor: 2000000, accountId: hhAccId, categoryId: incomeCat.id, occurredOn: '2026-11-15', note: 'Ana 15th Salary' },
  });
  await invokeHandler(handler, {
    method: 'POST',
    url: '/api/transactions?scope=household',
    headers: { 'content-type': 'application/json', cookie: wifeCookie },
    body: { type: 'EXPENSE', amountMinor: 350000, accountId: hhAccId, categoryId: groceriesCat.id, occurredOn: '2026-11-15', note: 'Market' },
  });

  // Both see pooled Safe-to-Spend = 45,000 - 3,500 = 41,500.00 (4150000 minor) + author attribution
  const hhDashAfter = await invokeHandler(handler, {
    method: 'GET',
    url: '/api/dashboard?scope=household&date=2026-11-15',
    headers: { cookie: patCookie },
  });
  assert.equal(hhDashAfter.json().totalIncomeMinor, 4500000);
  assert.equal(hhDashAfter.json().totalSpentMinor, 350000);
  assert.equal(hhDashAfter.json().safeToSpendMinor, 4150000);
  const marketTx = hhDashAfter.json().recentTransactions.find((t) => t.note === 'Market');
  assert.equal(marketTx.authorDisplayName, 'Ana');

  // Household Partner Split summary shows both members' contributions, share %, and spending
  const summaryAfter = hhDashAfter.json().householdSummary;
  assert.ok(summaryAfter, 'householdSummary should be returned in household scope');
  assert.equal(summaryAfter.totalContributedMinor, 4500000);
  assert.equal(summaryAfter.totalSpentMinor, 350000);
  assert.equal(summaryAfter.members.length, 2);
  const patSummary = summaryAfter.members.find((m) => m.email === 'pat@example.com');
  const anaSummary = summaryAfter.members.find((m) => m.email === 'wife@example.com');
  assert.equal(patSummary.contributedMinor, 2500000);
  assert.equal(patSummary.spentMinor, 0);
  assert.equal(patSummary.contributionSharePct, 56);
  assert.equal(anaSummary.contributedMinor, 2000000);
  assert.equal(anaSummary.spentMinor, 350000);
  assert.equal(anaSummary.contributionSharePct, 44);

  // Personal ledgers remain strictly isolated
  const wifePersonal = await invokeHandler(handler, {
    method: 'GET',
    url: '/api/dashboard?scope=personal',
    headers: { cookie: wifeCookie },
  });
  assert.equal(wifePersonal.json().accounts.length, 0);
  assert.equal(wifePersonal.json().safeToSpendMinor, 0);
  assert.equal(wifePersonal.json().householdSummary, null, 'Personal dashboard must omit householdSummary');

  // Pat contributes 250.00 (25000 minor) from Personal Wallet -> Joint Pool
  const patPersonalId = patPersonalAcc.json().account.id;
  const contribRes = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/household/contribute',
    headers: { 'content-type': 'application/json', cookie: patCookie },
    body: {
      personalAccountId: patPersonalId,
      householdAccountId: hhAccId,
      amountMinor: 25000,
      occurredOn: '2026-11-15',
      note: '15th Share',
    },
  });
  assert.equal(contribRes.status, 201);
  assert.equal(contribRes.json().personalTransaction.type, 'EXPENSE');
  assert.equal(contribRes.json().householdTransaction.type, 'INCOME');

  const patPersonalAfter = await invokeHandler(handler, {
    method: 'GET',
    url: '/api/dashboard?scope=personal&date=2026-11-15',
    headers: { cookie: patCookie },
  });
  assert.equal(patPersonalAfter.json().safeToSpendMinor, 75000);
  assert.ok(patPersonalAfter.json().integrityAudits.every((a) => a.isValid && a.driftMinor === 0));

  const hhAfterContrib = await invokeHandler(handler, {
    method: 'GET',
    url: '/api/dashboard?scope=household&date=2026-11-15',
    headers: { cookie: wifeCookie },
  });
  assert.equal(hhAfterContrib.json().safeToSpendMinor, 4175000);
  assert.ok(hhAfterContrib.json().integrityAudits.every((a) => a.isValid && a.driftMinor === 0));

  // Voiding the Personal side of the contribution reverses BOTH Personal and Household balances
  const personalTxId = contribRes.json().personalTransaction.id;
  const voidContribRes = await invokeHandler(handler, {
    method: 'POST',
    url: `/api/transactions/${personalTxId}/void?scope=personal`,
    headers: { cookie: patCookie },
  });
  assert.equal(voidContribRes.status, 200);

  const patPersonalReverted = await invokeHandler(handler, {
    method: 'GET',
    url: '/api/dashboard?scope=personal&date=2026-11-15',
    headers: { cookie: patCookie },
  });
  assert.equal(patPersonalReverted.json().safeToSpendMinor, 100000);
  assert.ok(patPersonalReverted.json().integrityAudits.every((a) => a.isValid && a.driftMinor === 0));

  const hhReverted = await invokeHandler(handler, {
    method: 'GET',
    url: '/api/dashboard?scope=household&date=2026-11-15',
    headers: { cookie: wifeCookie },
  });
  assert.equal(hhReverted.json().safeToSpendMinor, 4150000);
  assert.ok(hhReverted.json().integrityAudits.every((a) => a.isValid && a.driftMinor === 0));

  // Outsider cannot contribute to Pat's household
  const outsiderContrib = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/household/contribute',
    headers: { 'content-type': 'application/json', cookie: outsiderCookie },
    body: { personalAccountId: patPersonalId, householdAccountId: hhAccId, amountMinor: 1000 },
  });
  assert.equal(outsiderContrib.status, 403);

  // Leave household
  const leaveRes = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/household/leave',
    headers: { cookie: wifeCookie },
  });
  assert.equal(leaveRes.status, 200);

  const wifeAfterLeave = await invokeHandler(handler, {
    method: 'GET',
    url: '/api/dashboard?scope=household',
    headers: { cookie: wifeCookie },
  });
  assert.equal(wifeAfterLeave.status, 403);
});
