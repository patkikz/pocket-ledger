import { state, formatMoney, showToast, apiFetch, handleActionError, getTodayIsoDate, withScope } from './state.js';
import { renderProfile } from './profile.js';
import { maybeShowOnboarding } from './onboarding.js';
import { markLocalDashboardFresh } from './realtime.js';
import { refreshInsightsIfActive } from './insights.js';
import { renderGoalsSection } from './goals.js';

let onActivityInvalidate = null;

const TRASH_SVG_MOBILE = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>`;
const TRASH_SVG_DESKTOP = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>`;

export function setActivityInvalidateHandler(fn) {
  onActivityInvalidate = fn;
}

export function syncCategorySelection() {
  if (!state.dashboard) return;
  const neededKind = state.txType === 'INCOME' ? 'INCOME' : 'EXPENSE';
  const matching = state.dashboard.categories.filter((c) => c.kind === neededKind);
  if (!matching.some((c) => c.id === state.selectedCategoryId)) {
    state.selectedCategoryId = matching[0]?.id || null;
  }
}

export function updateKeypadReadout() {
  document.getElementById('keypadAmountReadout').textContent = formatMoney(state.digitsMinor);
  const labels = {
    EXPENSE: 'Save Expense',
    REFUND: 'Save Refund',
    INCOME: 'Save Income',
    TRANSFER: 'Save Transfer',
    CONTRIBUTE: 'Contribute to Household',
  };
  const amountLabel = state.digitsMinor > 0 ? ` (${formatMoney(state.digitsMinor)})` : '';
  document.getElementById('submitTxBtn').querySelector('span').textContent = `${labels[state.txType]}${amountLabel}`;
}

function formatDateHeading(isoDate) {
  if (!isoDate) return '';
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

export function renderTxItems(transactions, containerEl, { showUndo = false, groupByDate = false, emptyMsg = 'No transactions yet.' } = {}) {
  if (transactions.length === 0) {
    containerEl.innerHTML = `<div class="tx-item"><span class="tx-sub">${emptyMsg}</span></div>`;
    return;
  }

  let lastDate = null;
  containerEl.innerHTML = transactions
    .map((t) => {
      const dateHeader = groupByDate && t.occurredOn !== lastDate
        ? `<div class="tx-date-header">${formatDateHeading(t.occurredOn)}</div>`
        : '';
      lastDate = t.occurredOn;

      const isVoid = Boolean(t.voidedAt);
      const isPositive = t.type === 'INCOME' || t.type === 'REFUND';
      const sign = t.type === 'EXPENSE' ? '−' : isPositive ? '+' : '';
      const dotColor = t.categoryColor || (t.type === 'TRANSFER' ? '#38bdf8' : '#94a3b8');
      const title = t.note || t.categoryName || (t.type === 'TRANSFER' ? 'Account Transfer' : t.type);
      const accountInfo =
        t.type === 'TRANSFER'
          ? `${t.accountName} → ${t.transferDestinationAccountName}`
          : `${t.accountName}${t.categoryName ? ` • ${t.categoryName}` : ''}`;
      const subText = groupByDate ? accountInfo : `${t.occurredOn} • ${accountInfo}`;
      const authorLabel = t.authorDisplayName || (t.authorEmail ? t.authorEmail.split('@')[0] : '');
      const authorBadge = state.activeScope === 'household' && authorLabel
        ? ` <span class="tx-author-badge"><span class="tx-author-dot" style="background:${t.authorAvatarColor || '#6366f1'};"></span>${authorLabel}</span>`
        : '';
      const actionsHtml = showUndo
        ? `<div class="tx-actions">
            ${!isVoid && t.type !== 'ADJUSTMENT' ? `<button type="button" class="btn-undo-sm" data-edit-tx="${t.id}">Edit</button>` : ''}
            ${!isVoid ? `<button type="button" class="btn-undo-sm" data-void-tx="${t.id}">Undo</button>` : ''}
          </div>`
        : '';

      const txCardHtml = `<div class="tx-item ${isVoid ? 'voided' : ''} ${showUndo && !isVoid ? 'swipe-card-fg' : ''}">
        <div class="tx-left">
          <span class="tx-dot" style="background:${dotColor};" aria-hidden="true"></span>
          <div style="min-width:0;">
            <div class="tx-title">${title}</div>
            <div class="tx-sub">${subText}${authorBadge}</div>
          </div>
        </div>
        <div class="tx-right">
          <span class="tx-amount ${isPositive ? 'positive' : ''}">${sign}${formatMoney(t.amountMinor)}</span>
          ${actionsHtml}
        </div>
      </div>`;

      if (showUndo && !isVoid) {
        return `${dateHeader}<div class="swipe-row swipe-row-tx">
          <button type="button" class="swipe-delete-action" data-void-tx="${t.id}" aria-label="Undo transaction">
            ${TRASH_SVG_MOBILE}
            <span>Undo</span>
          </button>
          ${txCardHtml}
        </div>`;
      }
      return `${dateHeader}${txCardHtml}`;
    })
    .join('');
}

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatCycleRange(startIso, endIso) {
  if (!startIso || !endIso) return '';
  const [sy, sm, sd] = startIso.split('-').map(Number);
  const [ey, em, ed] = endIso.split('-').map(Number);
  const sMonth = MONTHS_SHORT[sm - 1] || '';
  const eMonth = MONTHS_SHORT[em - 1] || '';
  if (sy === ey && sm === em) {
    return `${sMonth} ${sd} – ${ed}, ${ey}`;
  }
  if (sy === ey) {
    return `${sMonth} ${sd} – ${eMonth} ${ed}, ${ey}`;
  }
  return `${sMonth} ${sd}, ${sy} – ${eMonth} ${ed}, ${ey}`;
}

function syncThumb(thumbId, activeSelector) {
  const thumb = document.getElementById(thumbId);
  const activeBtn = document.querySelector(activeSelector);
  if (!thumb || !activeBtn || activeBtn.offsetWidth === 0) return;
  thumb.style.width = `${activeBtn.offsetWidth}px`;
  thumb.style.transform = `translateX(${activeBtn.offsetLeft}px)`;
}

export function syncScopeThumb() {
  syncThumb('scopePillThumb', '.scope-pill.active');
  syncThumb('modeTabThumb', '#quickEntryOverlay .mode-tabs .tab-btn.active');
  syncThumb('transferSubThumb', '#transferSubRow .sub-tab-btn.active');
}

export function renderScopeSwitcher(user) {
  const scopeBar = document.getElementById('scopeBar');
  if (!scopeBar) return;
  const hh = user?.household || null;
  if (!hh) {
    scopeBar.classList.add('hidden');
    state.activeScope = 'personal';
    return;
  }
  scopeBar.classList.remove('hidden');
  const hhBtn = document.getElementById('scopeHouseholdBtn');
  if (hhBtn) hhBtn.textContent = hh.name || 'Household';
  document.querySelectorAll('.scope-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.scope === state.activeScope);
  });
  requestAnimationFrame(syncScopeThumb);
}

export function renderAll() {
  const d = state.dashboard;
  if (!d) return;

  renderScopeSwitcher(d.user);
  document.getElementById('cycleWindowLabel').textContent = formatCycleRange(d.cycleStart, d.cycleEnd);
  const today = getTodayIsoDate();
  const isCurrentCycle = today >= d.cycleStart && today <= d.cycleEnd;
  document.getElementById('cycleCurrentDot')?.classList.toggle('hidden', !isCurrentCycle);
  document.getElementById('cycleTodayTag')?.classList.toggle('hidden', isCurrentCycle);
  renderProfile(d.user, d.accounts);
  const exportHref = withScope('/api/export.csv');
  document.getElementById('csvExportLink').href = exportHref;
  const profileExport = document.getElementById('profileCsvExportLink');
  if (profileExport) profileExport.href = exportHref;

  document.getElementById('emptyAccountCallout').classList.toggle('hidden', d.accounts.length > 0);
  maybeShowOnboarding(d.user, d.accounts);

  document.getElementById('kpiSafeToSpend').textContent = formatMoney(d.safeToSpendMinor);
  document.getElementById('kpiSafeSub').textContent =
    d.unpaidRecurringMinor > 0
      ? `Includes ${formatMoney(d.unpaidRecurringMinor)} reserved for upcoming bills`
      : 'All due bills for this cycle are paid';

  document.getElementById('kpiTotalSpent').textContent = formatMoney(d.totalSpentMinor);
  const spentTrendEl = document.getElementById('kpiSpentTrend');
  if (d.previousTotalSpentMinor > 0) {
    const delta = d.spentDeltaMinor;
    if (delta < 0) {
      spentTrendEl.textContent = `↓ ${formatMoney(Math.abs(delta))} vs last cycle`;
      spentTrendEl.className = 'stat-trend down';
    } else if (delta > 0) {
      spentTrendEl.textContent = `↑ ${formatMoney(delta)} vs last cycle`;
      spentTrendEl.className = 'stat-trend up';
    } else {
      spentTrendEl.textContent = 'Same as last cycle';
      spentTrendEl.className = 'stat-trend';
    }
  } else {
    spentTrendEl.textContent = '';
    spentTrendEl.className = 'stat-trend';
  }
  document.getElementById('kpiTotalIncome').textContent = formatMoney(d.totalIncomeMinor);
  const unpaidEl = document.getElementById('kpiUnpaidBills');
  if (unpaidEl) unpaidEl.textContent = formatMoney(d.unpaidRecurringMinor);
  document.getElementById('kpiCardDebt').textContent = formatMoney(d.creditCardDebtMinor);

  const splitSection = document.getElementById('householdSplitSection');
  if (splitSection) {
    const summary = d.scope === 'household' ? d.householdSummary : null;
    splitSection.classList.toggle('hidden', !summary);
    if (summary) {
      const splitBar = document.getElementById('householdSplitBar');
      const splitList = document.getElementById('householdSplitList');
      if (splitBar) {
        if (summary.totalContributedMinor > 0) {
          splitBar.innerHTML = summary.members
            .filter((m) => m.contributedMinor > 0)
            .map(
              (m) =>
                `<div class="split-bar-seg" style="width:${m.contributionSharePct}%;background:${m.avatarColor || '#6366f1'};" title="${m.displayName}: ${m.contributionSharePct}%"></div>`
            )
            .join('');
        } else {
          splitBar.innerHTML = `<div class="split-bar-empty"></div>`;
        }
      }
      if (splitList) {
        splitList.innerHTML = summary.members
          .map((m) => {
            const nameEl = document.createElement('span');
            nameEl.textContent = m.displayName;
            const safeName = nameEl.innerHTML;
            return `<div class="split-member-row">
              <div class="split-member-meta">
                <span class="split-member-dot" style="background:${m.avatarColor || '#6366f1'};"></span>
                <span class="split-member-name">${safeName}</span>
                <span class="split-member-share">${m.contributionSharePct}%</span>
              </div>
              <div class="split-member-stats">
                <span class="text-emerald">+${formatMoney(m.contributedMinor)}</span>
                <span class="tx-sub">${formatMoney(m.spentMinor)} spent</span>
              </div>
            </div>`;
          })
          .join('');
      }
    }
  }

  const dueRules = d.dueRecurringRules.filter((r) => r.isDueInCycle);
  const recurringList = document.getElementById('recurringList');
  if (dueRules.length === 0) {
    recurringList.innerHTML = `<div class="tx-card-list"><div class="tx-item"><span class="tx-sub">No upcoming bills due this cycle.</span></div></div>`;
  } else {
    recurringList.innerHTML = dueRules
      .map(
        (r) => `<div class="swipe-row">
          <button type="button" class="swipe-delete-action" data-delete-rule="${r.id}" data-rule-title="${r.title}" aria-label="Delete ${r.title}">
            ${TRASH_SVG_MOBILE}
            <span>Delete</span>
          </button>
          <div class="bill-card swipe-card-fg">
            <div>
              <div style="font-weight:700;font-size:0.92rem;">${r.title} • ${formatMoney(r.defaultAmountMinor)}</div>
              <div class="tx-sub">Due ${r.nextDueDate} from ${r.accountName}</div>
            </div>
            <div style="display:flex;align-items:center;gap:0.45rem;">
              <button type="button" class="btn-mark-paid" data-post-rule="${r.id}">Mark Paid</button>
              <button type="button" class="btn-secondary" data-edit-rule="${r.id}">Edit</button>
              <button type="button" class="btn-secondary" data-skip-rule="${r.id}">Skip</button>
              <button type="button" class="budget-delete-btn" data-delete-rule="${r.id}" data-rule-title="${r.title}" aria-label="Delete ${r.title}" title="Delete bill">${TRASH_SVG_DESKTOP}</button>
            </div>
          </div>
        </div>`
      )
      .join('');
  }

  document.getElementById('categoryCapsGrid').innerHTML = d.categories
    .filter((c) => c.kind === 'EXPENSE')
    .map((c) => {
      const cap = c.monthlyCapMinor || 0;
      const ratio = cap > 0 ? Math.max(0, Math.min(1, c.netSpentMinor / cap)) : 0;
      const isOver = cap > 0 && c.netSpentMinor > cap;
      const barColor = isOver ? 'var(--accent-rose)' : c.color;
      const remLabel =
        c.remainingCapMinor >= 0
          ? `${formatMoney(c.remainingCapMinor)} left`
          : `${formatMoney(Math.abs(c.remainingCapMinor))} over`;
      let trendHtml = '';
      if (c.previousNetSpentMinor > 0) {
        if (c.deltaMinor < 0) {
          trendHtml = `<div class="budget-trend down">↓ ${formatMoney(Math.abs(c.deltaMinor))} vs last cycle</div>`;
        } else if (c.deltaMinor > 0) {
          trendHtml = `<div class="budget-trend up">↑ ${formatMoney(c.deltaMinor)} vs last cycle</div>`;
        }
      }
      const expenseCats = d.categories.filter((cat) => cat.kind === 'EXPENSE');
      const idx = expenseCats.findIndex((cat) => cat.id === c.id);
      const isFirst = idx === 0;
      const isLast = idx === expenseCats.length - 1;
      return `<div class="swipe-row" data-cat-row="${c.id}">
        <button type="button" class="swipe-delete-action" data-delete-cat="${c.id}" data-cat-name="${c.name}" aria-label="Delete ${c.name}">
          ${TRASH_SVG_MOBILE}
          <span>Delete</span>
        </button>
        <div class="budget-card budget-card-btn swipe-card-fg" role="button" tabindex="0" data-edit-cat="${c.id}" data-cat-name="${c.name}" data-cat-cap="${cap}" data-cat-color="${c.color || '#6366f1'}">
          <div class="budget-top">
            <span class="budget-name-wrap">
              <span class="budget-color-dot" style="background:${c.color || '#6366f1'};" aria-hidden="true"></span>
              <span class="budget-name">${c.name}</span>
            </span>
            <div class="budget-top-right">
              <span class="budget-remaining ${isOver ? 'over' : ''}">${remLabel}</span>
              <div class="cat-reorder-controls">
                <button type="button" class="cat-move-btn" data-move-cat="up" data-cat-id="${c.id}" ${isFirst ? 'disabled' : ''} aria-label="Move ${c.name} up" title="Move up">↑</button>
                <button type="button" class="cat-move-btn" data-move-cat="down" data-cat-id="${c.id}" ${isLast ? 'disabled' : ''} aria-label="Move ${c.name} down" title="Move down">↓</button>
              </div>
              <button type="button" class="budget-delete-btn" data-delete-cat="${c.id}" data-cat-name="${c.name}" aria-label="Delete ${c.name}" title="Delete category">${TRASH_SVG_DESKTOP}</button>
            </div>
          </div>
          <div class="progress-track">
            <div class="progress-fill" style="background:${barColor};transform:scaleX(${ratio});"></div>
          </div>
          <div class="budget-meta">${formatMoney(c.netSpentMinor)} spent of ${formatMoney(cap)} · Tap to edit</div>
          ${trendHtml}
        </div>
      </div>`;
    })
    .join('');

  const archivedWrap = document.getElementById('archivedCategoriesWrap');
  if (archivedWrap) {
    const archived = d.archivedCategories || [];
    if (archived.length === 0) {
      archivedWrap.classList.add('hidden');
      archivedWrap.innerHTML = '';
    } else {
      const wasOpen = archivedWrap.dataset.open === '1';
      archivedWrap.classList.remove('hidden');
      archivedWrap.innerHTML = `
        <button type="button" class="archived-toggle-btn" id="toggleArchivedCatsBtn" aria-expanded="${wasOpen}">
          <span>Archived categories (${archived.length})</span>
          <span class="archived-chevron">${wasOpen ? '▴' : '▾'}</span>
        </button>
        <div class="archived-cats-list ${wasOpen ? '' : 'hidden'}" id="archivedCatsList">
          ${archived.map((c) => `
            <div class="archived-cat-pill">
              <span class="archived-cat-info">
                <span class="budget-color-dot" style="background:${c.color || '#6366f1'};" aria-hidden="true"></span>
                <span>${c.name}</span>
              </span>
              <button type="button" class="btn-secondary btn-sm" data-restore-cat="${c.id}" data-cat-name="${c.name}">Restore</button>
            </div>
          `).join('')}
        </div>
      `;
    }
  }

  const activeRecent = d.recentTransactions.filter((t) => !t.voidedAt).slice(0, 5);
  renderTxItems(activeRecent, document.getElementById('recentTxList'), { showUndo: false });

  document.getElementById('netLiquidityLabel').textContent = formatMoney(d.netLiquidityMinor);
  const cashAndSavingsMinor = d.accounts
    .filter((a) => a.type !== 'CREDIT_CARD')
    .reduce((sum, a) => sum + a.cachedBalanceMinor, 0);
  const cardDebtMinor = d.accounts
    .filter((a) => a.type === 'CREDIT_CARD')
    .reduce((sum, a) => sum + Math.max(0, -a.cachedBalanceMinor), 0);
  const summaryMeta = document.getElementById('accountsSummaryMeta');
  if (summaryMeta) {
    summaryMeta.innerHTML = `
      <span class="accounts-meta-pill"><strong>${d.accounts.length}</strong> ${d.accounts.length === 1 ? 'account' : 'accounts'}</span>
      <span class="accounts-meta-pill">Cash &amp; Savings: <strong>${formatMoney(cashAndSavingsMinor)}</strong></span>
      ${cardDebtMinor > 0 ? `<span class="accounts-meta-pill accounts-meta-debt">Card Debt: <strong>${formatMoney(cardDebtMinor)}</strong></span>` : ''}
    `;
  }

  const ACCOUNT_ICONS = {
    CASH_CHECKING: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1"/><path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4"/></svg>',
    SAVINGS: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
    CREDIT_CARD: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/></svg>',
  };

  const accountsGrid = document.getElementById('accountsGrid');
  if (d.accounts.length === 0) {
    accountsGrid.innerHTML = `<div class="account-card"><p class="tx-sub">No accounts yet. Click "+ Add Account" to get started.</p></div>`;
  } else {
    accountsGrid.innerHTML = d.accounts
      .map((a) => {
        const typeLabel =
          a.type === 'CASH_CHECKING' ? 'Cash / Checking' : a.type === 'SAVINGS' ? 'Savings' : 'Credit Card';
        const toneClass =
          a.type === 'CASH_CHECKING' ? 'tone-emerald' : a.type === 'SAVINGS' ? 'tone-sky' : 'tone-amber';
        const isDefault = d.user?.defaultAccountId === a.id;
        const safeLabel = a.type === 'CREDIT_CARD'
          ? 'Credit line'
          : (a.includeInSafeToSpend ? 'In Safe-to-Spend' : 'Excluded from Safe-to-Spend');
        return `<div class="account-card ${toneClass}">
          <div class="account-header">
            <div class="account-title-wrap">
              <span class="account-type-icon ${toneClass}">${ACCOUNT_ICONS[a.type] || ACCOUNT_ICONS.CASH_CHECKING}</span>
              <div>
                <div class="account-name-row">
                  <span class="account-name">${a.name}</span>
                  ${isDefault ? '<span class="account-default-badge">Default</span>' : ''}
                </div>
                <span class="account-type-sub">${typeLabel} · ${safeLabel}</span>
              </div>
            </div>
          </div>
          <div class="account-balance ${a.cachedBalanceMinor < 0 ? 'negative' : ''}">${formatMoney(a.cachedBalanceMinor)}</div>
          <div class="account-actions">
            <button type="button" class="btn-secondary btn-sm account-reconcile-btn" data-reconcile-acc="${a.id}" data-acc-name="${a.name}" data-acc-bal="${a.cachedBalanceMinor}">
              Update Balance
            </button>
            <button type="button" class="btn-secondary btn-sm" data-edit-acc="${a.id}">
              Edit
            </button>
          </div>
        </div>`;
      })
      .join('');
  }

  renderGoalsSection(d.savingsGoals || []);

  const transferSubRow = document.getElementById('transferSubRow');
  const isTransferMode = state.txType === 'TRANSFER' || state.txType === 'CONTRIBUTE';
  if (transferSubRow) {
    transferSubRow.classList.toggle('hidden', !isTransferMode || !d.user?.household);
    transferSubRow.querySelectorAll('.sub-tab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.transferSub === state.txType);
    });
  }
  requestAnimationFrame(syncScopeThumb);
  const sourceLabel = document.getElementById('sourceAccountLabel');
  const destLabel = document.getElementById('destinationAccountLabel');

  const sourceAccounts = state.txType === 'CONTRIBUTE'
    ? (state.personalAccounts || (state.activeScope === 'personal' ? d.accounts : []))
    : d.accounts;

  if (sourceLabel) {
    sourceLabel.textContent = state.txType === 'CONTRIBUTE'
      ? 'From Personal Account'
      : state.txType === 'TRANSFER'
        ? 'From Account'
        : 'Account';
  }
  if (destLabel) {
    destLabel.textContent = state.txType === 'CONTRIBUTE' ? 'To Household Account' : 'To Account';
  }

  document.getElementById('sourceAccountStrip').innerHTML =
    sourceAccounts.length === 0
      ? `<span class="tx-sub">Add an account first</span>`
      : sourceAccounts
          .map((a) => {
            const sel = a.id === state.selectedAccountId ? 'selected' : '';
            return `<button type="button" class="chip ${sel}" data-source-acc="${a.id}">${a.name}</button>`;
          })
          .join('');

  const categorySection = document.getElementById('categorySection');
  const destSection = document.getElementById('destinationAccountSection');
  if (state.txType === 'TRANSFER' || state.txType === 'CONTRIBUTE') {
    categorySection.style.display = 'none';
    destSection.style.display = 'block';
    const destAccounts = state.txType === 'CONTRIBUTE'
      ? (state.householdAccounts || (state.activeScope === 'household' ? d.accounts : []))
      : d.accounts.filter((a) => a.id !== state.selectedAccountId);
    document.getElementById('destinationAccountStrip').innerHTML =
      destAccounts.length === 0
        ? `<span class="tx-sub">${state.txType === 'CONTRIBUTE' ? 'Add a Household account first' : 'Add another account'}</span>`
        : destAccounts
            .map((a) => {
              const sel = a.id === state.selectedDestinationAccountId ? 'selected' : '';
              return `<button type="button" class="chip ${sel}" data-dest-acc="${a.id}">${a.name}</button>`;
            })
            .join('');
  } else {
    categorySection.style.display = 'block';
    destSection.style.display = 'none';
    const neededKind = state.txType === 'INCOME' ? 'INCOME' : 'EXPENSE';
    const catChips = d.categories
      .filter((c) => c.kind === neededKind)
      .map((c) => {
        const sel = c.id === state.selectedCategoryId ? 'selected' : '';
        return `<button type="button" class="chip ${sel}" data-cat-id="${c.id}">
          <span style="width:8px;height:8px;border-radius:99px;background:${c.color};display:inline-block;" aria-hidden="true"></span>
          <span>${c.name}</span>
        </button>`;
      })
      .join('');
    document.getElementById('categoryStrip').innerHTML =
      catChips + `<button type="button" class="chip" data-quick-add-cat="${neededKind}">+ New</button>`;
  }

  updateKeypadReadout();
}

export function applyDashboardData(data) {
  if (!data) return;
  markLocalDashboardFresh();
  state.dashboard = data;
  state.user = data.user;
  state.currencyCode = (data.scope === 'household' && data.household?.currencyCode)
    ? data.household.currencyCode
    : data.user.homeCurrencyCode;

  const activeAccountIds = new Set(data.accounts.filter((a) => !a.isArchived).map((a) => a.id));
  const accountIds = new Set(data.accounts.map((a) => a.id));
  if (!state.selectedAccountId || !accountIds.has(state.selectedAccountId)) {
    state.selectedAccountId = (data.user.defaultAccountId && activeAccountIds.has(data.user.defaultAccountId))
      ? data.user.defaultAccountId
      : data.smartDefaults.accountId;
  }

  const otherAcc = data.accounts.find((a) => a.id !== state.selectedAccountId);
  if (!state.selectedDestinationAccountId || !accountIds.has(state.selectedDestinationAccountId) || state.selectedDestinationAccountId === state.selectedAccountId) {
    state.selectedDestinationAccountId = otherAcc ? otherAcc.id : null;
  }

  syncCategorySelection();
  renderAll();
  refreshInsightsIfActive({ force: true });
  state.activity.loadedOnce = false;
  if (state.activeView === 'history' && onActivityInvalidate) {
    onActivityInvalidate();
  }
}

export async function fetchDashboard() {
  markLocalDashboardFresh();
  const res = await apiFetch(`/api/dashboard?date=${encodeURIComponent(state.referenceDate)}`, {
    cache: 'no-store',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showToast(data.error || 'Could not load dashboard.', true);
    return;
  }
  applyDashboardData(data);
}

function setOverviewCycleLoading(loading) {
  const viewHome = document.getElementById('view-home');
  if (viewHome) {
    viewHome.classList.toggle('is-cycle-loading', loading);
  }
  ['prevCycleBtn', 'nextCycleBtn', 'resetCycleBtn'].forEach((id) => {
    const btn = document.getElementById(id);
    if (btn) btn.disabled = loading;
  });

  if (!loading) return;

  document.getElementById('archivedCategoriesWrap')?.classList.add('hidden');

  const recurringList = document.getElementById('recurringList');
  if (recurringList) {
    recurringList.innerHTML = Array.from({ length: 2 })
      .map(
        () => `<div class="skeleton-bill-card" aria-hidden="true">
          <div style="display:flex;flex-direction:column;gap:0.4rem;width:55%;">
            <div class="skeleton-bar" style="width:65%;"></div>
            <div class="skeleton-bar" style="width:40%;height:10px;"></div>
          </div>
          <div class="skeleton-bar" style="width:68px;height:28px;border-radius:8px;"></div>
        </div>`
      )
      .join('');
  }

  const capsGrid = document.getElementById('categoryCapsGrid');
  if (capsGrid) {
    capsGrid.innerHTML = Array.from({ length: 4 })
      .map(
        () => `<div class="skeleton-budget-card" aria-hidden="true">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;">
            <div class="skeleton-bar" style="width:52%;"></div>
            <div class="skeleton-bar" style="width:24%;"></div>
          </div>
          <div class="skeleton-bar" style="width:100%;height:8px;border-radius:999px;"></div>
          <div class="skeleton-bar" style="width:45%;height:10px;"></div>
        </div>`
      )
      .join('');
  }

  const recentTxList = document.getElementById('recentTxList');
  if (recentTxList) {
    recentTxList.innerHTML = Array.from({ length: 4 })
      .map(
        () => `<div class="skeleton-row" aria-hidden="true">
          <div style="display:flex;flex-direction:column;gap:0.45rem;width:55%;">
            <div class="skeleton-bar" style="width:70%;"></div>
            <div class="skeleton-bar" style="width:45%;height:10px;"></div>
          </div>
          <div class="skeleton-bar" style="width:68px;"></div>
        </div>`
      )
      .join('');
  }
}

export async function loadCycleWithSkeleton() {
  setOverviewCycleLoading(true);
  try {
    await fetchDashboard();
  } catch (err) {
    handleActionError(err, 'Could not load dashboard.');
    renderAll();
  } finally {
    setOverviewCycleLoading(false);
  }
}

export function setAccountsLoading(loading) {
  const viewAccounts = document.getElementById('view-accounts');
  if (viewAccounts) {
    viewAccounts.classList.toggle('is-accounts-loading', loading);
  }
  if (!loading) return;

  const summaryMeta = document.getElementById('accountsSummaryMeta');
  if (summaryMeta) {
    summaryMeta.innerHTML = Array.from({ length: 2 })
      .map(() => `<span class="skeleton-bar" style="width:110px;height:22px;border-radius:999px;"></span>`)
      .join('');
  }

  const accountsGrid = document.getElementById('accountsGrid');
  if (accountsGrid) {
    accountsGrid.innerHTML = Array.from({ length: 3 })
      .map(
        () => `<div class="account-card" aria-hidden="true">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:0.75rem;margin-bottom:0.85rem;">
            <div style="display:flex;flex-direction:column;gap:0.4rem;width:55%;">
              <div class="skeleton-bar" style="width:72%;"></div>
              <div class="skeleton-bar" style="width:45%;height:10px;"></div>
            </div>
            <div class="skeleton-bar" style="width:76px;height:18px;"></div>
          </div>
          <div class="skeleton-bar" style="width:40%;height:10px;"></div>
        </div>`
      )
      .join('');
  }

  const goalsGrid = document.getElementById('goalsGrid');
  if (goalsGrid) {
    goalsGrid.innerHTML = Array.from({ length: 2 })
      .map(
        () => `<div class="goal-card" aria-hidden="true">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;">
            <div class="skeleton-bar" style="width:52%;"></div>
            <div class="skeleton-bar" style="width:36px;"></div>
          </div>
          <div class="skeleton-bar" style="width:100%;height:8px;border-radius:999px;"></div>
          <div class="skeleton-bar" style="width:45%;height:10px;"></div>
        </div>`
      )
      .join('');
  }
}

export async function loadAccountsWithSkeleton() {
  setAccountsLoading(true);
  try {
    await fetchDashboard();
  } catch (err) {
    handleActionError(err, 'Could not load accounts.');
    renderAll();
  } finally {
    setAccountsLoading(false);
  }
}

export function shiftReferenceMonth(deltaSteps) {
  const [y, m, d] = state.referenceDate.split('-').map(Number);
  const freq = state.activeScope === 'household'
    ? (state.dashboard?.household?.budgetCycleFrequency || 'MONTHLY')
    : (state.user?.budgetCycleFrequency || 'MONTHLY');
  let dt;
  if (freq === 'SEMI_MONTHLY') {
    let year = y;
    let monthIdx = m - 1;
    let isSecondHalf = d >= 16;
    const steps = Math.abs(deltaSteps);
    const dir = deltaSteps >= 0 ? 1 : -1;
    for (let i = 0; i < steps; i += 1) {
      if (dir > 0) {
        if (!isSecondHalf) {
          isSecondHalf = true;
        } else {
          isSecondHalf = false;
          monthIdx += 1;
        }
      } else {
        if (isSecondHalf) {
          isSecondHalf = false;
        } else {
          isSecondHalf = true;
          monthIdx -= 1;
        }
      }
    }
    dt = new Date(Date.UTC(year, monthIdx, isSecondHalf ? 16 : 1));
  } else {
    dt = new Date(Date.UTC(y, m - 1 + deltaSteps, Math.min(d, 28)));
  }
  state.referenceDate = dt.toISOString().slice(0, 10);
  document.getElementById('txDateInput').value = state.referenceDate;
  loadCycleWithSkeleton();
}

export function resetToCurrentCycle() {
  const today = getTodayIsoDate();
  const d = state.dashboard;
  if (d && today >= d.cycleStart && today <= d.cycleEnd) return;
  state.referenceDate = today;
  document.getElementById('txDateInput').value = state.referenceDate;
  loadCycleWithSkeleton();
}
