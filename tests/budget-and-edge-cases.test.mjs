import test from 'node:test';
import assert from 'node:assert/strict';
import { createLedgerDb } from '../src/ledger.mjs';

test('Criterion #2: Transfers between Checking, Savings, and Credit Card update balances with $0.00 impact on Income, Total Spent, or Category Budgets', () => {
  const ledger = createLedgerDb(':memory:');
  const user = ledger.createUser({ email: 'transfer@example.com', homeCurrencyCode: 'USD', budgetCycleStartDay: 1 });

  const checking = ledger.createAccount(user.id, { name: 'Checking', type: 'CASH_CHECKING', initialBalanceMinor: 300000, occurredOn: '2026-11-01' }); // $3,000
  const savings = ledger.createAccount(user.id, { name: 'Savings', type: 'SAVINGS', initialBalanceMinor: 500000, occurredOn: '2026-11-01' }); // $5,000
  const creditCard = ledger.createAccount(user.id, { name: 'Visa Card', type: 'CREDIT_CARD', initialBalanceMinor: -50000, occurredOn: '2026-11-01' }); // -$500 debt

  const dining = ledger.createCategory(user.id, { name: 'Dining', kind: 'EXPENSE', monthlyCapMinor: 40000 }); // $400 cap

  // 1. Spend $40.00 on Credit Card
  ledger.recordTransaction(user.id, {
    type: 'EXPENSE',
    amountMinor: 4000,
    accountId: creditCard.id,
    categoryId: dining.id,
    occurredOn: '2026-11-05',
    note: 'Dinner',
  });

  // 2. Transfer $1,000.00 from Checking to Savings
  ledger.recordTransaction(user.id, {
    type: 'TRANSFER',
    amountMinor: 100000,
    accountId: checking.id,
    transferDestinationAccountId: savings.id,
    occurredOn: '2026-11-06',
    note: 'Monthly savings move',
  });

  // 3. Pay $500.00 Credit Card bill from Checking
  ledger.recordTransaction(user.id, {
    type: 'TRANSFER',
    amountMinor: 50000,
    accountId: checking.id,
    transferDestinationAccountId: creditCard.id,
    occurredOn: '2026-11-07',
    note: 'Credit card payment',
  });

  const dashboard = ledger.getCycleDashboard(user.id, '2026-11-15');

  // Account balances updated accurately
  assert.equal(ledger.getAccount(user.id, checking.id).cachedBalanceMinor, 150000); // $3,000 - $1,000 - $500 = $1,500
  assert.equal(ledger.getAccount(user.id, savings.id).cachedBalanceMinor, 600000); // $5,000 + $1,000 = $6,000
  assert.equal(ledger.getAccount(user.id, creditCard.id).cachedBalanceMinor, -4000); // -$500 - $40 + $500 = -$40

  // Transfers have 0 impact on income or spending
  assert.equal(dashboard.totalIncomeMinor, 0);
  assert.equal(dashboard.totalSpentMinor, 4000);

  const diningSummary = dashboard.categories.find((c) => c.id === dining.id);
  assert.equal(diningSummary.netSpentMinor, 4000);
  assert.equal(diningSummary.remainingCapMinor, 36000);
});

test('Criterion #4: Refunds reduce net category spending without inflating income, and custom budgetCycleStartDay isolates month boundaries', () => {
  const ledger = createLedgerDb(':memory:');
  // User gets paid on the 15th -> custom budget cycle start day = 15
  const user = ledger.createUser({ email: 'refund@example.com', homeCurrencyCode: 'USD', budgetCycleStartDay: 15 });
  const checking = ledger.createAccount(user.id, { name: 'Checking', type: 'CASH_CHECKING', initialBalanceMinor: 200000, occurredOn: '2026-10-15' });
  const clothing = ledger.createCategory(user.id, { name: 'Clothing', kind: 'EXPENSE', monthlyCapMinor: 30000 }); // $300 cap

  // Cycle A: 2026-10-15 to 2026-11-14
  // Spend $200.00 on 2026-10-20 and $50.00 on 2026-11-14 (last day of Cycle A)
  ledger.recordTransaction(user.id, {
    type: 'EXPENSE',
    amountMinor: 20000,
    accountId: checking.id,
    categoryId: clothing.id,
    occurredOn: '2026-10-20',
    note: 'Winter Jacket',
  });
  ledger.recordTransaction(user.id, {
    type: 'EXPENSE',
    amountMinor: 5000,
    accountId: checking.id,
    categoryId: clothing.id,
    occurredOn: '2026-11-14',
    note: 'Shoes',
  });

  // Refund $50.00 on 2026-11-14 (still inside Cycle A)
  ledger.recordTransaction(user.id, {
    type: 'REFUND',
    amountMinor: 5000,
    accountId: checking.id,
    categoryId: clothing.id,
    occurredOn: '2026-11-14',
    note: 'Returned Shoes',
  });

  const cycleADashboard = ledger.getCycleDashboard(user.id, '2026-11-14');
  assert.equal(cycleADashboard.cycleStart, '2026-10-15');
  assert.equal(cycleADashboard.cycleEnd, '2026-11-14');
  assert.equal(cycleADashboard.totalIncomeMinor, 0); // Refund never inflates income
  assert.equal(cycleADashboard.totalSpentMinor, 20000); // $250 - $50 = $200 net spent

  // Roll over to Cycle B: 2026-11-15 to 2026-12-14
  const cycleBDashboardBefore = ledger.getCycleDashboard(user.id, '2026-11-15');
  assert.equal(cycleBDashboardBefore.cycleStart, '2026-11-15');
  assert.equal(cycleBDashboardBefore.cycleEnd, '2026-12-14');
  assert.equal(cycleBDashboardBefore.totalSpentMinor, 0); // Reset to 0 for new cycle

  // Now record a $100 refund in Cycle B (2026-11-18) for the jacket bought in Cycle A
  ledger.recordTransaction(user.id, {
    type: 'REFUND',
    amountMinor: 10000,
    accountId: checking.id,
    categoryId: clothing.id,
    occurredOn: '2026-11-18',
    note: 'Partial Jacket Refund',
  });

  // Historical Cycle A must remain immutable ($200.00 spent)
  const cycleAAfter = ledger.getCycleDashboard(user.id, '2026-11-10');
  assert.equal(cycleAAfter.totalSpentMinor, 20000);

  // Cycle B reflects -$100.00 net spend without inflating income
  const cycleBAfter = ledger.getCycleDashboard(user.id, '2026-11-18');
  assert.equal(cycleBAfter.totalIncomeMinor, 0);
  assert.equal(cycleBAfter.totalSpentMinor, -10000);
});

test('Semi-monthly budget cycles split months into 1st-15th and 16th-End with accurate cycle-over-cycle deltas', () => {
  const ledger = createLedgerDb(':memory:');
  const user = ledger.createUser({ email: 'semi@example.com', homeCurrencyCode: 'PHP' });
  const updated = ledger.updateUserProfile(user.id, { budgetCycleFrequency: 'SEMI_MONTHLY' });
  assert.equal(updated.budgetCycleFrequency, 'SEMI_MONTHLY');

  assert.deepEqual(ledger.getBudgetCycleWindow('2026-11-10', 1, 'SEMI_MONTHLY'), {
    cycleStart: '2026-11-01',
    cycleEnd: '2026-11-15',
  });
  assert.deepEqual(ledger.getBudgetCycleWindow('2026-11-20', 1, 'SEMI_MONTHLY'), {
    cycleStart: '2026-11-16',
    cycleEnd: '2026-11-30',
  });
  assert.deepEqual(ledger.getBudgetCycleWindow('2024-02-20', 1, 'SEMI_MONTHLY'), {
    cycleStart: '2024-02-16',
    cycleEnd: '2024-02-29',
  });

  const wallet = ledger.createAccount(user.id, { name: 'Payroll', type: 'CASH_CHECKING', initialBalanceMinor: 500000, occurredOn: '2026-11-01' });
  const groceries = ledger.createCategory(user.id, { name: 'Groceries', kind: 'EXPENSE', monthlyCapMinor: 100000 });

  ledger.recordTransaction(user.id, {
    type: 'EXPENSE',
    amountMinor: 25000,
    accountId: wallet.id,
    categoryId: groceries.id,
    occurredOn: '2026-11-15',
    note: 'First half groceries',
  });
  ledger.recordTransaction(user.id, {
    type: 'EXPENSE',
    amountMinor: 40000,
    accountId: wallet.id,
    categoryId: groceries.id,
    occurredOn: '2026-11-16',
    note: 'Second half groceries',
  });

  const secondHalf = ledger.getCycleDashboard(user.id, '2026-11-25');
  assert.equal(secondHalf.cycleStart, '2026-11-16');
  assert.equal(secondHalf.cycleEnd, '2026-11-30');
  assert.equal(secondHalf.totalSpentMinor, 40000);
  assert.equal(secondHalf.previousTotalSpentMinor, 25000);
  assert.equal(secondHalf.spentDeltaMinor, 15000);
});

test('Semi-monthly recurring bills advance 15th -> End of month -> 15th and support variable-amount posting', () => {
  const ledger = createLedgerDb(':memory:');
  const user = ledger.createUser({ email: 'semibill@example.com', homeCurrencyCode: 'PHP' });
  const wallet = ledger.createAccount(user.id, { name: 'Pool', type: 'CASH_CHECKING', initialBalanceMinor: 5000000, occurredOn: '2026-01-01' });
  const billsCat = ledger.createCategory(user.id, { name: 'Utilities', kind: 'EXPENSE', monthlyCapMinor: 2000000 });

  const spay = ledger.createRecurringRule(user.id, {
    title: 'Spay',
    type: 'EXPENSE',
    defaultAmountMinor: 675946,
    accountId: wallet.id,
    categoryId: billsCat.id,
    frequency: 'SEMI_MONTHLY',
    nextDueDate: '2026-01-15',
  });

  // Post Jan 15th with variable amount
  const post1 = ledger.postRecurringRule(user.id, spay.id, { amountMinor: 675946, occurredOn: '2026-01-15' });
  assert.equal(post1.rule.nextDueDate, '2026-01-31');

  // Post Jan 31st with adjusted amount 10,033.77 (1003377 minor)
  const post2 = ledger.postRecurringRule(user.id, spay.id, { amountMinor: 1003377, occurredOn: '2026-01-31' });
  assert.equal(post2.transaction.amountMinor, 1003377);
  assert.equal(post2.rule.nextDueDate, '2026-02-15');

  // Post Feb 15th -> advances to Feb 28th (2026 non-leap year)
  const post3 = ledger.postRecurringRule(user.id, spay.id);
  assert.equal(post3.rule.nextDueDate, '2026-02-28');
});
