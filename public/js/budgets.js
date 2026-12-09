import {
  state,
  showToast,
  openModal,
  closeModal,
  apiFetch,
  handleActionError,
  readErrorMessage,
  withButtonLoading,
} from './state.js';
import { fetchDashboard, renderAll } from './dashboard.js';
import { confirmDialog } from './confirm.js';
import { attachSwipeLeft } from './swipe.js';

function setCategorySwatchColor(color) {
  const next = color || '#6366f1';
  const input = document.getElementById('newCatColor');
  if (input) input.value = next;
  document.querySelectorAll('#catColorSwatches [data-cat-swatch]').forEach((btn) => {
    const active = btn.dataset.catSwatch.toLowerCase() === next.toLowerCase();
    btn.classList.toggle('selected', active);
    btn.setAttribute('aria-checked', String(active));
  });
}

function syncCategoryModalFields() {
  const isIncome = document.getElementById('newCatKind').value === 'INCOME' && !document.getElementById('editCategoryId').value;
  document.getElementById('newCatCapGroup').style.display = isIncome ? 'none' : 'flex';
  document.getElementById('newCatCap').required = !isIncome;
}

export function openAddCategoryModal(defaultKind = 'EXPENSE') {
  document.getElementById('categoryModalTitle').textContent = 'Add Category';
  document.getElementById('editCategoryId').value = '';
  document.getElementById('newCatKindGroup').style.display = 'flex';
  document.getElementById('newCatKind').value = defaultKind;
  document.getElementById('newCatNameGroup').style.display = 'flex';
  document.getElementById('newCatName').required = true;
  document.getElementById('newCatName').value = '';
  document.getElementById('newCatCap').value = '';
  setCategorySwatchColor(defaultKind === 'INCOME' ? '#14b8a6' : '#6366f1');
  syncCategoryModalFields();
  openModal('categoryModalOverlay');
}

function populateRecurringSelects() {
  const d = state.dashboard;
  document.getElementById('newBillAccount').innerHTML = d.accounts
    .map((a) => `<option value="${a.id}">${a.name}</option>`)
    .join('');
  document.getElementById('newBillCategory').innerHTML = d.categories
    .filter((c) => c.kind === 'EXPENSE')
    .map((c) => `<option value="${c.id}">${c.name}</option>`)
    .join('');
}

export function initBudgetAndRecurringHandlers() {
  document.getElementById('openAddCategoryBtn').addEventListener('click', () => openAddCategoryModal('EXPENSE'));
  document.getElementById('newCatKind').addEventListener('change', syncCategoryModalFields);

  const capsGrid = document.getElementById('categoryCapsGrid');
  attachSwipeLeft(capsGrid);

  document.getElementById('catColorSwatches')?.addEventListener('click', (e) => {
    const swatch = e.target.closest('[data-cat-swatch]');
    if (swatch) setCategorySwatchColor(swatch.dataset.catSwatch);
  });

  document.getElementById('toggleCatReorderBtn')?.addEventListener('click', () => {
    const next = !capsGrid.classList.contains('is-reordering');
    capsGrid.classList.toggle('is-reordering', next);
    const btn = document.getElementById('toggleCatReorderBtn');
    if (btn) btn.textContent = next ? 'Done' : 'Reorder';
  });

  document.getElementById('archivedCategoriesWrap')?.addEventListener('click', async (e) => {
    const toggleBtn = e.target.closest('#toggleArchivedCatsBtn');
    if (toggleBtn) {
      const wrap = document.getElementById('archivedCategoriesWrap');
      const list = document.getElementById('archivedCatsList');
      const open = wrap.dataset.open !== '1';
      wrap.dataset.open = open ? '1' : '0';
      list?.classList.toggle('hidden', !open);
      toggleBtn.setAttribute('aria-expanded', String(open));
      const chev = toggleBtn.querySelector('.archived-chevron');
      if (chev) chev.textContent = open ? '▴' : '▾';
      return;
    }

    const restoreBtn = e.target.closest('[data-restore-cat]');
    if (!restoreBtn) return;
    const catId = restoreBtn.dataset.restoreCat;
    const catName = restoreBtn.dataset.catName || 'category';
    try {
      const res = await apiFetch(`/api/categories/${catId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ isArchived: false }),
      });
      if (!res.ok) {
        showToast(await readErrorMessage(res, 'Could not restore category.'), true);
        return;
      }
      showToast(`Restored "${catName}".`);
      await fetchDashboard();
    } catch (err) {
      handleActionError(err, 'Could not restore category.');
    }
  });

  capsGrid.addEventListener('click', async (e) => {
    const moveBtn = e.target.closest('[data-move-cat]');
    if (moveBtn) {
      e.stopPropagation();
      const catId = moveBtn.dataset.catId;
      const dir = moveBtn.dataset.moveCat;
      const expenseCats = (state.dashboard?.categories || []).filter((c) => c.kind === 'EXPENSE');
      const idx = expenseCats.findIndex((c) => c.id === catId);
      const targetIdx = dir === 'up' ? idx - 1 : idx + 1;
      if (idx < 0 || targetIdx < 0 || targetIdx >= expenseCats.length) return;
      const reordered = expenseCats.map((c) => c.id);
      [reordered[idx], reordered[targetIdx]] = [reordered[targetIdx], reordered[idx]];
      const nonExpenseIds = (state.dashboard?.categories || [])
        .filter((c) => c.kind !== 'EXPENSE')
        .map((c) => c.id);
      try {
        const res = await apiFetch('/api/categories/reorder', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ orderedIds: [...reordered, ...nonExpenseIds] }),
        });
        if (!res.ok) {
          showToast(await readErrorMessage(res, 'Could not reorder categories.'), true);
          return;
        }
        await fetchDashboard();
      } catch (err) {
        handleActionError(err, 'Could not reorder categories.');
      }
      return;
    }

    const deleteBtn = e.target.closest('[data-delete-cat]');
    if (deleteBtn) {
      e.stopPropagation();
      const catId = deleteBtn.dataset.deleteCat;
      const catName = deleteBtn.dataset.catName || 'this category';
      const confirmed = await confirmDialog({
        title: `Delete "${catName}"?`,
        message: `This removes "${catName}" from your monthly budgets and quick-entry chips. Past transactions in this category will stay intact in your activity log.`,
        confirmText: 'Delete Category',
        cancelText: 'Cancel',
        tone: 'warning',
      });
      if (!confirmed) return;
      try {
        const res = await apiFetch(`/api/categories/${catId}`, { method: 'DELETE' });
        if (!res.ok) {
          showToast(await readErrorMessage(res, 'Could not delete category.'), true);
          return;
        }
        if (state.selectedCategoryId === catId) {
          state.selectedCategoryId = null;
        }
        if (state.dashboard?.categories) {
          const target = state.dashboard.categories.find((c) => c.id === catId);
          state.dashboard.categories = state.dashboard.categories.filter((c) => c.id !== catId);
          if (target) {
            state.dashboard.archivedCategories = [
              ...(state.dashboard.archivedCategories || []),
              { ...target, isArchived: true },
            ];
          }
          renderAll();
        }
        showToast(`Deleted "${catName}".`);
        await fetchDashboard();
      } catch (err) {
        handleActionError(err, 'Could not delete category.');
      }
      return;
    }

    if (capsGrid.dataset.swipeSuppress === '1') return;
    const openRow = e.target.closest('.swipe-row.is-open');
    if (openRow) {
      openRow.classList.remove('is-open');
      return;
    }

    const card = e.target.closest('[data-edit-cat]');
    if (!card) return;
    document.getElementById('categoryModalTitle').textContent = `Edit ${card.dataset.catName} Budget`;
    document.getElementById('editCategoryId').value = card.dataset.editCat;
    document.getElementById('newCatKindGroup').style.display = 'none';
    document.getElementById('newCatNameGroup').style.display = 'flex';
    document.getElementById('newCatName').required = true;
    document.getElementById('newCatName').value = card.dataset.catName;
    document.getElementById('newCatCapGroup').style.display = 'flex';
    document.getElementById('newCatCap').required = true;
    document.getElementById('newCatCap').value = (Number(card.dataset.catCap) / 100).toFixed(2);
    setCategorySwatchColor(card.dataset.catColor || '#6366f1');
    openModal('categoryModalOverlay');
  });

  document.getElementById('categoryForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const editId = document.getElementById('editCategoryId').value;
    const kind = document.getElementById('newCatKind').value;
    const name = document.getElementById('newCatName').value.trim();
    const capVal = document.getElementById('newCatCap').value;
    const color = document.getElementById('newCatColor')?.value || (kind === 'INCOME' ? '#14b8a6' : '#6366f1');
    const monthlyCapMinor = kind === 'INCOME' && !editId ? null : Math.round(Number(capVal) * 100);

    try {
      if (editId) {
        const res = await apiFetch(`/api/categories/${editId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name, monthlyCapMinor, color }),
        });
        if (!res.ok) {
          showToast(await readErrorMessage(res, 'Could not update category.'), true);
          return;
        }
        closeModal('categoryModalOverlay');
        showToast('Category updated.');
        await fetchDashboard();
      } else {
        const res = await apiFetch('/api/categories', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name, kind, monthlyCapMinor, color }),
        });
        if (!res.ok) {
          showToast(await readErrorMessage(res, 'Could not create category.'), true);
          return;
        }
        const created = await res.json();
        state.selectedCategoryId = created.category.id;
        closeModal('categoryModalOverlay');
        showToast(`Added "${name}" category.`);
        await fetchDashboard();
      }
    } catch (err) {
      handleActionError(err, 'Could not save category.');
    }
  });

  document.getElementById('openAddRecurringBtn').addEventListener('click', () => {
    const d = state.dashboard;
    if (!d || d.accounts.length === 0) {
      showToast('Please add an account first.', true);
      return;
    }
    document.getElementById('recurringModalTitle').textContent = 'Add Recurring Bill';
    document.getElementById('editRuleId').value = '';
    document.getElementById('recurringForm').reset();
    populateRecurringSelects();
    document.getElementById('newBillDate').value = state.referenceDate;
    const freqSelect = document.getElementById('newBillFrequency');
    if (freqSelect) freqSelect.value = state.user?.budgetCycleFrequency === 'SEMI_MONTHLY' ? 'SEMI_MONTHLY' : 'MONTHLY';
    document.getElementById('saveRuleBtn').textContent = 'Save Bill Reminder';
    document.getElementById('deleteRuleBtn').classList.add('hidden');
    openModal('recurringModalOverlay');
  });

  document.getElementById('recurringForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const editRuleId = document.getElementById('editRuleId').value;
    const title = document.getElementById('newBillTitle').value.trim();
    const defaultAmountMinor = Math.round(Number(document.getElementById('newBillAmount').value) * 100);
    const accountId = document.getElementById('newBillAccount').value;
    const categoryId = document.getElementById('newBillCategory').value;
    const frequency = document.getElementById('newBillFrequency')?.value || 'MONTHLY';
    const nextDueDate = document.getElementById('newBillDate').value;

    try {
      const res = await apiFetch(editRuleId ? `/api/recurring/${editRuleId}` : '/api/recurring', {
        method: editRuleId ? 'PATCH' : 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          editRuleId
            ? { title, defaultAmountMinor, accountId, categoryId, nextDueDate }
            : { title, type: 'EXPENSE', defaultAmountMinor, accountId, categoryId, frequency, nextDueDate }
        ),
      });
      if (!res.ok) {
        showToast(await readErrorMessage(res, 'Could not save bill reminder.'), true);
        return;
      }
      document.getElementById('recurringForm').reset();
      closeModal('recurringModalOverlay');
      showToast(editRuleId ? `Updated "${title}".` : `Added "${title}" bill reminder.`);
      await fetchDashboard();
    } catch (err) {
      handleActionError(err, 'Could not save bill reminder.');
    }
  });

  document.getElementById('deleteRuleBtn').addEventListener('click', async () => {
    const editRuleId = document.getElementById('editRuleId').value;
    if (!editRuleId) return;
    try {
      const res = await apiFetch(`/api/recurring/${editRuleId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ isActive: false }),
      });
      if (!res.ok) {
        showToast(await readErrorMessage(res, 'Could not remove bill.'), true);
        return;
      }
      closeModal('recurringModalOverlay');
      showToast('Recurring bill removed.');
      await fetchDashboard();
    } catch (err) {
      handleActionError(err, 'Could not remove bill.');
    }
  });

  const recurringList = document.getElementById('recurringList');
  attachSwipeLeft(recurringList);

  recurringList.addEventListener('click', async (e) => {
    const deleteRuleBtn = e.target.closest('[data-delete-rule]');
    if (deleteRuleBtn) {
      e.stopPropagation();
      const ruleId = deleteRuleBtn.dataset.deleteRule;
      const ruleTitle = deleteRuleBtn.dataset.ruleTitle || 'this bill';
      const confirmed = await confirmDialog({
        title: `Delete "${ruleTitle}"?`,
        message: 'This removes the recurring bill reminder. Existing posted transactions are not affected.',
        confirmText: 'Delete Bill',
        cancelText: 'Cancel',
        tone: 'warning',
      });
      if (!confirmed) return;
      try {
        const res = await apiFetch(`/api/recurring/${ruleId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ isActive: false }),
        });
        if (!res.ok) {
          showToast(await readErrorMessage(res, 'Could not remove bill.'), true);
          return;
        }
        showToast(`Deleted "${ruleTitle}".`);
        await fetchDashboard();
      } catch (err) {
        handleActionError(err, 'Could not remove bill.');
      }
      return;
    }

    if (recurringList.dataset.swipeSuppress === '1') return;
    const openRow = e.target.closest('.swipe-row.is-open');
    if (openRow) {
      openRow.classList.remove('is-open');
      return;
    }
    const editBtn = e.target.closest('[data-edit-rule]');
    if (editBtn) {
      const rule = state.dashboard?.dueRecurringRules.find((r) => r.id === editBtn.dataset.editRule);
      if (!rule) return;
      document.getElementById('recurringModalTitle').textContent = 'Edit Recurring Bill';
      document.getElementById('editRuleId').value = rule.id;
      populateRecurringSelects();
      document.getElementById('newBillTitle').value = rule.title;
      document.getElementById('newBillAmount').value = (rule.defaultAmountMinor / 100).toFixed(2);
      document.getElementById('newBillAccount').value = rule.accountId;
      if (rule.categoryId) document.getElementById('newBillCategory').value = rule.categoryId;
      const freqSelect = document.getElementById('newBillFrequency');
      if (freqSelect) freqSelect.value = rule.frequency || 'MONTHLY';
      document.getElementById('newBillDate').value = rule.nextDueDate;
      document.getElementById('saveRuleBtn').textContent = 'Save Changes';
      document.getElementById('deleteRuleBtn').classList.remove('hidden');
      openModal('recurringModalOverlay');
      return;
    }

    const postBtn = e.target.closest('[data-post-rule]');
    if (postBtn) {
      const rule = state.dashboard?.dueRecurringRules.find((r) => r.id === postBtn.dataset.postRule);
      if (!rule) return;
      document.getElementById('payBillRuleId').value = rule.id;
      document.getElementById('payBillModalTitle').textContent = `Pay ${rule.title}`;
      document.getElementById('payBillAmount').value = (rule.defaultAmountMinor / 100).toFixed(2);
      const payBillAccEl = document.getElementById('payBillAccount');
      if (payBillAccEl) {
        const activeAccounts = (state.dashboard?.accounts || []).filter((a) => !a.isArchived);
        payBillAccEl.innerHTML = activeAccounts
          .map((a) => `<option value="${a.id}">${a.name}</option>`)
          .join('');
        payBillAccEl.value = rule.accountId;
      }
      document.getElementById('payBillDate').value = rule.nextDueDate || state.referenceDate;
      document.getElementById('payBillNote').value = `${rule.title}`;
      openModal('payBillOverlay');
      return;
    }

    const skipBtn = e.target.closest('[data-skip-rule]');
    if (skipBtn) {
      try {
        const res = await apiFetch(`/api/recurring/${skipBtn.dataset.skipRule}/skip`, {
          method: 'POST',
        });
        if (!res.ok) {
          showToast(await readErrorMessage(res, 'Could not skip bill.'), true);
          return;
        }
        showToast('Bill skipped for this cycle.');
        await fetchDashboard();
      } catch (err) {
        handleActionError(err, 'Could not skip bill.');
      }
    }
  });

  document.getElementById('payBillForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const ruleId = document.getElementById('payBillRuleId').value;
    const amountMinor = Math.round(Number(document.getElementById('payBillAmount').value) * 100);
    const accountId = document.getElementById('payBillAccount')?.value || undefined;
    const occurredOn = document.getElementById('payBillDate').value;
    const note = document.getElementById('payBillNote').value.trim();
    if (!ruleId || !Number.isInteger(amountMinor) || amountMinor <= 0) {
      showToast('Please enter a valid positive amount.', true);
      return;
    }
    const submitBtn = document.getElementById('confirmPayBillBtn');
    await withButtonLoading(submitBtn, 'Paying...', async () => {
      try {
        const res = await apiFetch(`/api/recurring/${ruleId}/post`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ amountMinor, ...(accountId ? { accountId } : {}), occurredOn, note }),
        });
        if (!res.ok) {
          showToast(await readErrorMessage(res, 'Could not post bill.'), true);
          return;
        }
        closeModal('payBillOverlay');
        showToast('Bill marked as paid and added to your activity.');
        await fetchDashboard();
      } catch (err) {
        handleActionError(err, 'Could not post bill.');
      }
    });
  });
}
