/**
 * Aggregate per-member contributions and spending for a household budget cycle.
 * @param {Array<{user_id: string, role: string, display_name: string|null, email: string, avatar_color: string|null}>} memberRows
 * @param {Array<{user_id: string, type: string, sum_minor: number|string}>} memberTxRows
 */
export function buildHouseholdSummary(memberRows, memberTxRows) {
  const byUser = new Map();
  for (const row of memberTxRows) {
    const uid = row.user_id;
    const amt = Number(row.sum_minor) || 0;
    const entry = byUser.get(uid) || { contributedMinor: 0, spentMinor: 0 };
    if (row.type === 'INCOME') {
      entry.contributedMinor += amt;
    } else if (row.type === 'EXPENSE') {
      entry.spentMinor += amt;
    } else if (row.type === 'REFUND') {
      entry.spentMinor -= amt;
    }
    byUser.set(uid, entry);
  }

  let totalContributedMinor = 0;
  let totalSpentMinor = 0;
  const rawMembers = memberRows.map((m) => {
    const totals = byUser.get(m.user_id) || { contributedMinor: 0, spentMinor: 0 };
    totalContributedMinor += totals.contributedMinor;
    totalSpentMinor += totals.spentMinor;
    return {
      userId: m.user_id,
      displayName: m.display_name || m.email.split('@')[0],
      email: m.email,
      avatarColor: m.avatar_color || '#6366f1',
      role: m.role,
      contributedMinor: totals.contributedMinor,
      spentMinor: totals.spentMinor,
    };
  });

  const members = rawMembers.map((m) => ({
    ...m,
    contributionSharePct:
      totalContributedMinor > 0
        ? Math.round((m.contributedMinor / totalContributedMinor) * 100)
        : 0,
  }));

  return {
    totalContributedMinor,
    totalSpentMinor,
    members,
  };
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatCycleShortLabel(cycleStart, cycleEnd, cycleStartDay, cycleFrequency) {
  const [, sm, sd] = cycleStart.split('-').map(Number);
  const [, em, ed] = cycleEnd.split('-').map(Number);
  const startMon = SHORT_MONTHS[sm - 1] || '';
  const endMon = SHORT_MONTHS[em - 1] || '';
  if (cycleFrequency === 'MONTHLY' && cycleStartDay === 1 && sm === em) {
    return startMon;
  }
  if (sm === em) {
    return `${startMon} ${sd}–${ed}`;
  }
  return `${startMon} ${sd}–${endMon} ${ed}`;
}

/**
 * Build chronological budget cycle windows ending with the window containing `referenceDateStr`.
 */
export function buildCycleWindows(referenceDateStr, cycleStartDay, cycleFrequency, cycleCount, getBudgetCycleWindow) {
  const count = Math.max(2, Math.min(12, Math.floor(Number(cycleCount) || 6)));
  const descWindows = [];
  let cursorDate = referenceDateStr;

  for (let i = 0; i < count; i++) {
    const win = getBudgetCycleWindow(cursorDate, cycleStartDay, cycleFrequency);
    if (descWindows.length > 0 && win.cycleStart === descWindows[descWindows.length - 1].cycleStart) {
      break;
    }
    descWindows.push({
      cycleStart: win.cycleStart,
      cycleEnd: win.cycleEnd,
      label: formatCycleShortLabel(win.cycleStart, win.cycleEnd, cycleStartDay, cycleFrequency),
    });
    const [y, m, d] = win.cycleStart.split('-').map(Number);
    const prevDay = new Date(Date.UTC(y, m - 1, d - 1));
    cursorDate = prevDay.toISOString().slice(0, 10);
  }

  return descWindows.reverse();
}

/**
 * Bucket transactions across cycle windows and summarize latest category breakdown and cycle trends.
 */
function parseIsoDayMs(isoDate) {
  const [y, m, d] = String(isoDate).split('-').map(Number);
  return Date.UTC(y, (m || 1) - 1, d || 1);
}

export function buildSpendingInsights({
  windows,
  txRows,
  categories,
  accounts = [],
  referenceDateStr = null,
}) {
  const buckets = windows.map((w) => ({
    ...w,
    incomeMinor: 0,
    spentMinor: 0,
    catSpend: new Map(),
  }));

  for (const row of txRows) {
    const date = row.occurred_on;
    const amt = Number(row.amount_minor) || 0;
    const bucket = buckets.find((b) => date >= b.cycleStart && date <= b.cycleEnd);
    if (!bucket) continue;

    if (row.type === 'INCOME') {
      bucket.incomeMinor += amt;
    } else if (row.type === 'EXPENSE') {
      bucket.spentMinor += amt;
      if (row.category_id) {
        bucket.catSpend.set(row.category_id, (bucket.catSpend.get(row.category_id) || 0) + amt);
      }
    } else if (row.type === 'REFUND') {
      bucket.spentMinor -= amt;
      if (row.category_id) {
        bucket.catSpend.set(row.category_id, (bucket.catSpend.get(row.category_id) || 0) - amt);
      }
    }
  }

  const cycles = buckets.map((b) => {
    const netMinor = b.incomeMinor - b.spentMinor;
    const savingsRatePct = b.incomeMinor > 0 ? Math.round((netMinor / b.incomeMinor) * 100) : null;
    return {
      cycleStart: b.cycleStart,
      cycleEnd: b.cycleEnd,
      label: b.label,
      incomeMinor: b.incomeMinor,
      spentMinor: b.spentMinor,
      netMinor,
      savingsRatePct,
    };
  });

  const latestBucket = buckets[buckets.length - 1];
  const prevBucket = buckets.length >= 2 ? buckets[buckets.length - 2] : null;
  const catById = new Map(categories.map((c) => [c.id, c]));
  const accById = new Map(accounts.map((a) => [a.id, a]));

  const walletSpend = new Map();
  const latestExpenses = [];
  if (latestBucket) {
    for (const row of txRows) {
      const date = row.occurred_on;
      if (date < latestBucket.cycleStart || date > latestBucket.cycleEnd) continue;
      const amt = Number(row.amount_minor) || 0;
      if (row.type === 'EXPENSE') {
        if (row.account_id) {
          walletSpend.set(row.account_id, (walletSpend.get(row.account_id) || 0) + amt);
        }
        if (amt > 0) {
          const cat = row.category_id ? catById.get(row.category_id) : null;
          const acc = row.account_id ? accById.get(row.account_id) : null;
          latestExpenses.push({
            id: row.id || null,
            occurredOn: date,
            amountMinor: amt,
            note: row.note || '',
            categoryName: cat ? cat.name : 'Uncategorized',
            categoryColor: cat?.color || '#6366f1',
            accountName: acc ? acc.name : '',
          });
        }
      } else if (row.type === 'REFUND' && row.account_id) {
        walletSpend.set(row.account_id, (walletSpend.get(row.account_id) || 0) - amt);
      }
    }
  }

  latestExpenses.sort((a, b) => b.amountMinor - a.amountMinor || (b.occurredOn > a.occurredOn ? 1 : -1));
  const topExpenses = latestExpenses.slice(0, 5);

  let positiveWalletTotal = 0;
  const rawWallets = [];
  for (const [accId, netSpentMinor] of walletSpend.entries()) {
    if (netSpentMinor <= 0) continue;
    const acc = accById.get(accId);
    if (!acc) continue;
    positiveWalletTotal += netSpentMinor;
    rawWallets.push({
      id: acc.id,
      name: acc.name,
      type: acc.type || 'CASH',
      netSpentMinor,
    });
  }
  rawWallets.sort((a, b) => b.netSpentMinor - a.netSpentMinor);
  const walletBreakdown = rawWallets.map((w) => ({
    ...w,
    sharePct: positiveWalletTotal > 0 ? Math.round((w.netSpentMinor / positiveWalletTotal) * 100) : 0,
  }));

  let positiveCatTotal = 0;
  const rawCats = [];
  if (latestBucket) {
    for (const [catId, netSpentMinor] of latestBucket.catSpend.entries()) {
      if (netSpentMinor <= 0) continue;
      const cat = catById.get(catId);
      if (!cat) continue;
      positiveCatTotal += netSpentMinor;
      const previousNetSpentMinor = prevBucket ? (prevBucket.catSpend.get(catId) || 0) : 0;
      rawCats.push({
        id: cat.id,
        name: cat.name,
        color: cat.color || '#6366f1',
        netSpentMinor,
        previousNetSpentMinor,
        deltaMinor: netSpentMinor - previousNetSpentMinor,
      });
    }
  }

  rawCats.sort((a, b) => b.netSpentMinor - a.netSpentMinor);
  const categoryBreakdown = rawCats.map((c) => ({
    ...c,
    sharePct: positiveCatTotal > 0 ? Math.round((c.netSpentMinor / positiveCatTotal) * 100) : 0,
  }));

  const activeCycles = cycles.filter((c) => c.spentMinor > 0 || c.incomeMinor > 0);
  const avgSpentMinor = activeCycles.length > 0
    ? Math.round(activeCycles.reduce((sum, c) => sum + c.spentMinor, 0) / activeCycles.length)
    : 0;
  const latestCycle = cycles[cycles.length - 1] || { spentMinor: 0, incomeMinor: 0, savingsRatePct: null };

  let pace = null;
  if (latestBucket) {
    const startMs = parseIsoDayMs(latestBucket.cycleStart);
    const endMs = parseIsoDayMs(latestBucket.cycleEnd);
    const refIso = referenceDateStr || latestBucket.cycleEnd;
    const rawRefMs = parseIsoDayMs(refIso);
    const clampedRefMs = Math.max(startMs, Math.min(endMs, rawRefMs));
    const DAY_MS = 86400000;
    const totalDays = Math.max(1, Math.round((endMs - startMs) / DAY_MS) + 1);
    const elapsedDays = Math.max(1, Math.round((clampedRefMs - startMs) / DAY_MS) + 1);
    const remainingDays = Math.max(0, totalDays - elapsedDays);
    const dailyBurnMinor = Math.round((latestCycle.spentMinor || 0) / elapsedDays);
    const projectedSpentMinor = dailyBurnMinor * totalDays;
    pace = {
      totalDays,
      elapsedDays,
      remainingDays,
      progressPct: Math.round((elapsedDays / totalDays) * 100),
      dailyBurnMinor,
      projectedSpentMinor,
    };
  }

  return {
    cycles,
    categoryBreakdown,
    walletBreakdown,
    topExpenses,
    pace,
    summary: {
      totalSpentMinor: latestCycle.spentMinor,
      totalIncomeMinor: latestCycle.incomeMinor,
      avgSpentMinor,
      savingsRatePct: latestCycle.savingsRatePct,
      topCategory: categoryBreakdown[0] || null,
    },
  };
}

/**
 * Normalize a savings_goals DB row into the public API object.
 */
export function formatGoalRow(row) {
  const targetAmountMinor = Number(row.target_amount_minor);
  const savedAmountMinor = Number(row.saved_amount_minor);
  const remainingMinor = Math.max(0, targetAmountMinor - savedAmountMinor);
  const percentComplete = targetAmountMinor > 0
    ? Math.min(100, Math.round((savedAmountMinor / targetAmountMinor) * 100))
    : 0;
  return {
    id: row.id,
    userId: row.user_id,
    householdId: row.household_id ?? null,
    name: row.name,
    targetAmountMinor,
    savedAmountMinor,
    remainingMinor,
    percentComplete,
    isCompleted: savedAmountMinor >= targetAmountMinor,
    linkedAccountId: row.linked_account_id ?? null,
    linkedAccountName: row.linked_account_name ?? null,
    targetDate: row.target_date ?? null,
    color: row.color || '#10b981',
    isArchived: Boolean(row.is_archived),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Validate that a value is a non-negative safe integer in minor units.
 */
export function assertNonNegativeIntegerMinor(val, label = 'savedAmountMinor') {
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0) {
    throw new TypeError(`${label} must be a non-negative safe integer in minor units (got ${val})`);
  }
}
