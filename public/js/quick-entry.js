import {
  state,
  formatMoney,
  showToast,
  openModal,
  closeModal,
  apiFetch,
  withButtonLoading,
  handleActionError,
  readErrorMessage,
} from './state.js';
import { fetchDashboard, applyDashboardData, renderAll, syncCategorySelection, updateKeypadReadout } from './dashboard.js';

export function initQuickEntryHandlers({ openAddCategoryModal }) {
  document.addEventListener('keydown', (e) => {
    const quickOpen = !document.getElementById('quickEntryOverlay').classList.contains('hidden');
    if (!quickOpen) return;

    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    if (/^[0-9]$/.test(e.key)) {
      e.preventDefault();
      if (state.digitsMinor <= 99999999) {
        state.digitsMinor = state.digitsMinor * 10 + Number(e.key);
        updateKeypadReadout();
      }
    } else if (e.key === 'Backspace') {
      e.preventDefault();
      state.digitsMinor = Math.floor(state.digitsMinor / 10);
      updateKeypadReadout();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('submitTxBtn').click();
    }
  });

  document.getElementById('numpadGrid').addEventListener('pointerdown', (e) => {
    const btn = e.target.closest('[data-key]');
    if (!btn) return;
    e.preventDefault();
    const key = btn.dataset.key;
    if (key === 'BACKSPACE') {
      state.digitsMinor = Math.floor(state.digitsMinor / 10);
    } else if (key === '00') {
      if (state.digitsMinor <= 9999999) state.digitsMinor *= 100;
    } else {
      const digit = Number(key);
      if (state.digitsMinor <= 99999999) {
        state.digitsMinor = state.digitsMinor * 10 + digit;
      }
    }
    updateKeypadReadout();
  });

  async function setQuickEntryMode(nextType) {
    state.txType = nextType;
    const primaryType = nextType === 'CONTRIBUTE' ? 'TRANSFER' : nextType;
    document.querySelectorAll('#quickEntryOverlay .mode-tabs .tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.txType === primaryType);
    });

    const hints = {
      EXPENSE: 'Counts toward your monthly budget · Type numbers or tap below',
      REFUND: 'Reduces spending in this category',
      INCOME: 'Adds to your account and monthly income',
      TRANSFER: 'Moves money between your accounts without affecting budgets',
      CONTRIBUTE: 'Transfers funds from your Personal account into your shared Household pool',
    };
    document.getElementById('typeHintText').textContent = hints[state.txType];

    if (state.txType === 'CONTRIBUTE') {
      try {
        if (!state.personalAccounts) {
          if (state.activeScope === 'personal' && state.dashboard?.accounts) {
            state.personalAccounts = state.dashboard.accounts;
          } else {
            const r = await fetch(`/api/dashboard?scope=personal&date=${encodeURIComponent(state.referenceDate)}`, { cache: 'no-store' });
            if (r.ok) state.personalAccounts = (await r.json()).accounts || [];
          }
        }
        if (!state.householdAccounts) {
          if (state.activeScope === 'household' && state.dashboard?.accounts) {
            state.householdAccounts = state.dashboard.accounts;
          } else {
            const r = await fetch(`/api/dashboard?scope=household&date=${encodeURIComponent(state.referenceDate)}`, { cache: 'no-store' });
            if (r.ok) state.householdAccounts = (await r.json()).accounts || [];
          }
        }
        if (state.personalAccounts?.length) {
          state.selectedAccountId = state.personalAccounts[0].id;
        }
        if (state.householdAccounts?.length) {
          state.selectedDestinationAccountId = state.householdAccounts[0].id;
        }
      } catch {
        // ignore fetch errors; renderAll will show empty hint
      }
    }

    syncCategorySelection();
    renderAll();
  }

  document.querySelector('#quickEntryOverlay .mode-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tx-type]');
    if (!btn) return;
    setQuickEntryMode(btn.dataset.txType);
  });

  document.getElementById('transferSubRow')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-transfer-sub]');
    if (!btn) return;
    setQuickEntryMode(btn.dataset.transferSub);
  });

  document.getElementById('householdSplitContributeBtn')?.addEventListener('click', () => {
    openModal('quickEntryOverlay');
    setQuickEntryMode('CONTRIBUTE');
  });

  document.getElementById('sourceAccountStrip').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-source-acc]');
    if (!btn) return;
    state.selectedAccountId = btn.dataset.sourceAcc;
    if (state.selectedDestinationAccountId === state.selectedAccountId && state.dashboard) {
      const alt = state.dashboard.accounts.find((a) => a.id !== state.selectedAccountId);
      state.selectedDestinationAccountId = alt ? alt.id : null;
    }
    renderAll();
  });

  document.getElementById('destinationAccountStrip').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-dest-acc]');
    if (!btn) return;
    state.selectedDestinationAccountId = btn.dataset.destAcc;
    renderAll();
  });

  document.getElementById('categoryStrip').addEventListener('click', (e) => {
    const addBtn = e.target.closest('[data-quick-add-cat]');
    if (addBtn) {
      openAddCategoryModal(addBtn.dataset.quickAddCat);
      return;
    }
    const btn = e.target.closest('[data-cat-id]');
    if (!btn) return;
    state.selectedCategoryId = btn.dataset.catId;
    renderAll();
  });

  document.getElementById('submitTxBtn').addEventListener('click', async () => {
    if (!state.selectedAccountId) {
      showToast('Please add an account first.', true);
      return;
    }
    if (state.digitsMinor <= 0) {
      showToast('Please enter an amount greater than zero.', true);
      return;
    }
    const payload = {
      type: state.txType,
      amountMinor: state.digitsMinor,
      accountId: state.selectedAccountId,
      transferDestinationAccountId: state.txType === 'TRANSFER' ? state.selectedDestinationAccountId : null,
      categoryId: state.txType === 'TRANSFER' ? null : state.selectedCategoryId,
      occurredOn: document.getElementById('txDateInput').value || state.referenceDate,
      note: document.getElementById('txNoteInput').value.trim(),
    };

    const submitBtn = document.getElementById('submitTxBtn');
    await withButtonLoading(submitBtn, 'Saving…', async () => {
      try {
        if (state.txType === 'CONTRIBUTE') {
          if (!state.selectedDestinationAccountId) {
            showToast('Please add a Household account first.', true);
            return;
          }
          const res = await apiFetch('/api/household/contribute', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              personalAccountId: state.selectedAccountId,
              householdAccountId: state.selectedDestinationAccountId,
              amountMinor: state.digitsMinor,
              occurredOn: document.getElementById('txDateInput').value || state.referenceDate,
              note: document.getElementById('txNoteInput').value.trim(),
            }),
          });
          if (!res.ok) {
            showToast(await readErrorMessage(res, 'Could not contribute to household.'), true);
            return;
          }
          const data = await res.json();
          state.digitsMinor = 0;
          state.personalAccounts = null;
          state.householdAccounts = null;
          document.getElementById('txNoteInput').value = '';
          closeModal('quickEntryOverlay');
          showToast(`Contributed ${formatMoney(data.householdTransaction.amountMinor)} to Household`);
          await fetchDashboard();
          return;
        }

        const res = await apiFetch('/api/transactions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          showToast(await readErrorMessage(res, 'Could not save transaction.'), true);
          return;
        }
        const data = await res.json();

        state.digitsMinor = 0;
        document.getElementById('txNoteInput').value = '';
        closeModal('quickEntryOverlay');

        const remText =
          data.categoryRemainingCapMinor !== null && data.categoryRemainingCapMinor !== undefined
            ? ` • ${formatMoney(data.categoryRemainingCapMinor)} left in category`
            : '';
        showToast(`Saved ${formatMoney(data.transaction.amountMinor)}${remText}`);
        const sameViewedCycle = data.dashboard
          && state.referenceDate >= data.dashboard.cycleStart
          && state.referenceDate <= data.dashboard.cycleEnd;
        if (sameViewedCycle) {
          applyDashboardData(data.dashboard);
        } else {
          await fetchDashboard();
        }
      } catch (err) {
        handleActionError(err, 'Could not save transaction.');
      }
    });
  });
}
