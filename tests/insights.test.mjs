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

test('GET /api/insights computes monthly & semi-monthly cycles, category breakdown, refund netting, and excludes transfers', async () => {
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

  // Auth gate check
  const unauthRes = await invokeHandler(handler, { method: 'GET', url: '/api/insights' });
  assert.equal(unauthRes.status, 401);

  // SPA route fallback for /insights serves index.html with Insights tab markup
  const spaRes = await invokeHandler(handler, { method: 'GET', url: '/insights' });
  assert.equal(spaRes.status, 200);
  assert.match(spaRes.headers['content-type'], /text\/html/i);
  assert.match(spaRes.text, /id="view-insights"/);

  const cookieA = await registerAndVerify(handler, 'insightsA@example.com', sentOtps);
  const dashRes = await invokeHandler(handler, { method: 'GET', url: '/api/dashboard', headers: { cookie: cookieA } });
  const userIdA = dashRes.json().user.id;
  const groceries = dashRes.json().categories.find((c) => c.name === 'Groceries');
  const dining = dashRes.json().categories.find((c) => c.name === 'Dining & Coffee');
  const incomeCat = dashRes.json().categories.find((c) => c.kind === 'INCOME');

  const acc1 = ledger.createAccount(userIdA, { name: 'Checking', type: 'CASH_CHECKING', initialBalanceMinor: 500000, occurredOn: '2026-09-01' });
  const acc2 = ledger.createAccount(userIdA, { name: 'Savings', type: 'SAVINGS', initialBalanceMinor: 100000, occurredOn: '2026-09-01' });

  // October cycle: Income 1000.00, Groceries 300.00
  ledger.recordTransaction(userIdA, { type: 'INCOME', amountMinor: 100000, accountId: acc1.id, categoryId: incomeCat.id, occurredOn: '2026-10-05' });
  ledger.recordTransaction(userIdA, { type: 'EXPENSE', amountMinor: 30000, accountId: acc1.id, categoryId: groceries.id, occurredOn: '2026-10-12' });

  // November cycle: Income 2000.00, Groceries 500.00 - 100.00 refund = 400.00, Dining 100.00, Transfer 250.00 (excluded)
  ledger.recordTransaction(userIdA, { type: 'INCOME', amountMinor: 200000, accountId: acc1.id, categoryId: incomeCat.id, occurredOn: '2026-11-02' });
  ledger.recordTransaction(userIdA, { type: 'EXPENSE', amountMinor: 50000, accountId: acc1.id, categoryId: groceries.id, occurredOn: '2026-11-10' });
  ledger.recordTransaction(userIdA, { type: 'REFUND', amountMinor: 10000, accountId: acc1.id, categoryId: groceries.id, occurredOn: '2026-11-14' });
  ledger.recordTransaction(userIdA, { type: 'EXPENSE', amountMinor: 10000, accountId: acc1.id, categoryId: dining.id, occurredOn: '2026-11-18' });
  ledger.recordTransaction(userIdA, { type: 'TRANSFER', amountMinor: 25000, accountId: acc1.id, transferDestinationAccountId: acc2.id, occurredOn: '2026-11-20' });

  const insightsRes = await invokeHandler(handler, {
    method: 'GET',
    url: '/api/insights?date=2026-11-25&cycles=4',
    headers: { cookie: cookieA },
  });
  assert.equal(insightsRes.status, 200);
  const insights = insightsRes.json();

  assert.equal(insights.scope, 'personal');
  assert.equal(insights.cycles.length, 4);
  const oct = insights.cycles[2];
  const nov = insights.cycles[3];
  assert.equal(oct.spentMinor, 30000);
  assert.equal(oct.incomeMinor, 100000);
  assert.equal(nov.incomeMinor, 200000);
  assert.equal(nov.spentMinor, 50000); // 400.00 groceries + 100.00 dining, transfer excluded
  assert.equal(nov.netMinor, 150000);
  assert.equal(nov.savingsRatePct, 75);

  assert.equal(insights.summary.totalSpentMinor, 50000);
  assert.equal(insights.summary.avgSpentMinor, 40000); // (30000 + 50000) / 2 active cycles
  assert.equal(insights.summary.topCategory.name, 'Groceries');

  assert.equal(insights.categoryBreakdown.length, 2);
  assert.equal(insights.categoryBreakdown[0].name, 'Groceries');
  assert.equal(insights.categoryBreakdown[0].netSpentMinor, 40000);
  assert.equal(insights.categoryBreakdown[0].sharePct, 80);
  assert.equal(insights.categoryBreakdown[0].previousNetSpentMinor, 30000);
  assert.equal(insights.categoryBreakdown[0].deltaMinor, 10000);
  assert.equal(insights.categoryBreakdown[1].name, 'Dining & Coffee');
  assert.equal(insights.categoryBreakdown[1].sharePct, 20);

  // Phase 2: pace, topExpenses, and walletBreakdown
  assert.equal(insights.pace.totalDays, 30);
  assert.equal(insights.pace.elapsedDays, 25);
  assert.equal(insights.pace.remainingDays, 5);
  assert.equal(insights.pace.dailyBurnMinor, 2000); // 50000 / 25
  assert.equal(insights.pace.projectedSpentMinor, 60000); // 2000 * 30

  assert.equal(insights.topExpenses.length, 2);
  assert.equal(insights.topExpenses[0].amountMinor, 50000);
  assert.equal(insights.topExpenses[0].categoryName, 'Groceries');
  assert.equal(insights.topExpenses[0].accountName, 'Checking');
  assert.equal(insights.topExpenses[1].amountMinor, 10000);

  assert.equal(insights.walletBreakdown.length, 1);
  assert.equal(insights.walletBreakdown[0].name, 'Checking');
  assert.equal(insights.walletBreakdown[0].netSpentMinor, 50000); // 500 + 100 - 100 refund, transfer excluded
  assert.equal(insights.walletBreakdown[0].sharePct, 100);

  // Switch user to SEMI_MONTHLY and verify 1st-15th / 16th-End bucketing
  ledger.updateUserProfile(userIdA, { budgetCycleFrequency: 'SEMI_MONTHLY' });
  const semiRes = await invokeHandler(handler, {
    method: 'GET',
    url: '/api/insights?date=2026-11-20&cycles=3',
    headers: { cookie: cookieA },
  });
  assert.equal(semiRes.status, 200);
  const semi = semiRes.json();
  assert.equal(semi.cycleFrequency, 'SEMI_MONTHLY');
  assert.equal(semi.cycles.length, 3);
  assert.equal(semi.cycles[1].cycleStart, '2026-11-01');
  assert.equal(semi.cycles[1].cycleEnd, '2026-11-15');
  assert.equal(semi.cycles[1].spentMinor, 40000); // 500 - 100 refund
  assert.equal(semi.cycles[2].cycleStart, '2026-11-16');
  assert.equal(semi.cycles[2].spentMinor, 10000); // Nov 18 dining
});

test('GET /api/insights isolates tenants and aggregates Household scope separately from Personal', async () => {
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

  const patCookie = await registerAndVerify(handler, 'pat.ins@example.com', sentOtps);
  const outsiderCookie = await registerAndVerify(handler, 'out.ins@example.com', sentOtps);

  // Pat creates Household
  const createHh = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/household',
    headers: { 'content-type': 'application/json', cookie: patCookie },
    body: { name: 'Shared Home' },
  });
  assert.equal(createHh.status, 201);

  const hhDash = await invokeHandler(handler, {
    method: 'GET',
    url: '/api/dashboard?scope=household&date=2026-11-15',
    headers: { cookie: patCookie },
  });
  const patId = hhDash.json().user.id;
  const hhGroceries = hhDash.json().categories.find((c) => c.name === 'Groceries');
  const hhAcc = ledger.createAccount(patId, { name: 'Joint Pool', type: 'CASH_CHECKING', initialBalanceMinor: 200000, occurredOn: '2026-11-01' }, 'household');
  ledger.recordTransaction(patId, {
    type: 'EXPENSE',
    amountMinor: 45000,
    accountId: hhAcc.id,
    categoryId: hhGroceries.id,
    occurredOn: '2026-11-12',
  }, 'household');

  // Household insights show 450.00 spend, while Pat's personal insights remain 0
  const hhInsights = await invokeHandler(handler, {
    method: 'GET',
    url: '/api/insights?scope=household&date=2026-11-15&cycles=2',
    headers: { cookie: patCookie },
  });
  assert.equal(hhInsights.status, 200);
  assert.equal(hhInsights.json().scope, 'household');
  assert.equal(hhInsights.json().summary.totalSpentMinor, 45000);

  const personalInsights = await invokeHandler(handler, {
    method: 'GET',
    url: '/api/insights?scope=personal&date=2026-11-15&cycles=2',
    headers: { cookie: patCookie },
  });
  assert.equal(personalInsights.json().summary.totalSpentMinor, 0);

  // Non-member cannot read household insights
  const outsiderHh = await invokeHandler(handler, {
    method: 'GET',
    url: '/api/insights?scope=household&date=2026-11-15',
    headers: { cookie: outsiderCookie },
  });
  assert.equal(outsiderHh.status, 403);
});
