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
import { fetchDashboard } from './dashboard.js';
import { confirmDialog } from './confirm.js';

function escapeText(val) {
  const span = document.createElement('span');
  span.textContent = val == null ? '' : String(val);
  return span.innerHTML;
}

function setGoalSwatchColor(color) {
  const next = color || '#10b981';
  const input = document.getElementById('goalColorInput');
  if (input) input.value = next;
  document.querySelectorAll('#goalColorSwatches [data-goal-swatch]').forEach((btn) => {
    const active = btn.dataset.goalSwatch.toLowerCase() === next.toLowerCase();
    btn.classList.toggle('selected', active);
    btn.setAttribute('aria-checked', String(active));
  });
}

function populateLinkedAccounts(selectedId = '') {
  const select = document.getElementById('goalLinkedAccount');
  if (!select) return;
  const activeAccounts = (state.dashboard?.accounts || []).filter((a) => !a.isArchived);
  select.innerHTML =
    '<option value="">None (track manually)</option>' +
    activeAccounts.map((a) => `<option value="${a.id}">${escapeText(a.name)}</option>`).join('');
  select.value = selectedId || '';
}

function populateContributeSources(goal) {
  const select = document.getElementById('contributeGoalSource');
  if (!select) return;
  const activeAccounts = (state.dashboard?.accounts || []).filter((a) => !a.isArchived);
  if (!goal.linkedAccountId) {
    select.innerHTML = '<option value="">Progress only (link an account to transfer)</option>';
    select.disabled = true;
    return;
  }
  const eligible = activeAccounts.filter((a) => a.id !== goal.linkedAccountId);
  select.disabled = false;
  select.innerHTML =
    '<option value="">Progress only (no transfer)</option>' +
    eligible
      .map((a) => `<option value="${a.id}">${escapeText(a.name)} → ${escapeText(goal.linkedAccountName || 'Goal')}</option>`)
      .join('');
  select.value = eligible[0]?.id || '';
}

export function renderGoalsSection(goals = []) {
  const grid = document.getElementById('goalsGrid');
  if (!grid) return;
  if (!goals || goals.length === 0) {
    grid.innerHTML = `<div class="goal-card"><p class="tx-sub">No savings goals yet. Click "+ Add goal" to set a target.</p></div>`;
    return;
  }
  grid.innerHTML = goals
    .map((g) => {
      const color = escapeText(g.color || '#10b981');
      const metaParts = [];
      if (g.linkedAccountName) metaParts.push(escapeText(g.linkedAccountName));
      if (g.targetDate) metaParts.push(`Target ${escapeText(g.targetDate)}`);
      if (!g.isCompleted) metaParts.push(`${formatMoney(g.remainingMinor)} to go`);
      const metaHtml = metaParts.join(' · ') || 'Manual goal';
      return `<div class="goal-card">
        <div class="goal-header">
          <div class="goal-title-wrap">
            <span class="goal-dot" style="background:${color};"></span>
            <span class="goal-name">${escapeText(g.name)}</span>
          </div>
          ${g.isCompleted ? '<span class="goal-badge-done">Completed</span>' : `<span class="goal-pct">${g.percentComplete}%</span>`}
        </div>
        <div class="goal-amounts">
          <strong>${formatMoney(g.savedAmountMinor)}</strong>
          <span class="tx-sub">of ${formatMoney(g.targetAmountMinor)}</span>
        </div>
        <div class="goal-progress-track" aria-hidden="true">
          <div class="goal-progress-fill" style="width:${g.percentComplete}%;background:${color};"></div>
        </div>
        <div class="goal-meta">${metaHtml}</div>
        <div class="goal-actions">
          <button type="button" class="btn-secondary btn-sm" data-contrib-goal="${g.id}">+ Add Funds</button>
          <button type="button" class="btn-secondary btn-sm" data-edit-goal="${g.id}">Edit</button>
        </div>
      </div>`;
    })
    .join('');
}

export function initGoalHandlers() {
  document.getElementById('goalColorSwatches')?.addEventListener('click', (e) => {
    const swatch = e.target.closest('[data-goal-swatch]');
    if (swatch) setGoalSwatchColor(swatch.dataset.goalSwatch);
  });

  document.getElementById('openAddGoalBtn')?.addEventListener('click', () => {
    document.getElementById('goalModalTitle').textContent = 'Add Savings Goal';
    document.getElementById('editGoalId').value = '';
    document.getElementById('goalForm').reset();
    document.getElementById('goalSavedInput').value = '0';
    populateLinkedAccounts('');
    setGoalSwatchColor('#10b981');
    document.getElementById('saveGoalBtn').textContent = 'Save Goal';
    document.getElementById('deleteGoalBtn').classList.add('hidden');
    openModal('goalModalOverlay');
  });

  document.getElementById('goalsGrid')?.addEventListener('click', (e) => {
    const editBtn = e.target.closest('[data-edit-goal]');
    if (editBtn) {
      const goal = state.dashboard?.savingsGoals?.find((g) => g.id === editBtn.dataset.editGoal);
      if (!goal) return;
      document.getElementById('goalModalTitle').textContent = 'Edit Savings Goal';
      document.getElementById('editGoalId').value = goal.id;
      document.getElementById('goalNameInput').value = goal.name;
      document.getElementById('goalTargetInput').value = (goal.targetAmountMinor / 100).toFixed(2);
      document.getElementById('goalSavedInput').value = (goal.savedAmountMinor / 100).toFixed(2);
      populateLinkedAccounts(goal.linkedAccountId || '');
      document.getElementById('goalTargetDateInput').value = goal.targetDate || '';
      setGoalSwatchColor(goal.color || '#10b981');
      document.getElementById('saveGoalBtn').textContent = 'Save Changes';
      document.getElementById('deleteGoalBtn').classList.remove('hidden');
      openModal('goalModalOverlay');
      return;
    }

    const contribBtn = e.target.closest('[data-contrib-goal]');
    if (contribBtn) {
      const goal = state.dashboard?.savingsGoals?.find((g) => g.id === contribBtn.dataset.contribGoal);
      if (!goal) return;
      document.getElementById('contributeGoalId').value = goal.id;
      document.getElementById('contributeGoalTitle').textContent = `Fund ${goal.name}`;
      document.getElementById('contributeGoalAmount').value = '';
      document.getElementById('contributeGoalDate').value = state.referenceDate;
      document.getElementById('contributeGoalNote').value = '';
      populateContributeSources(goal);
      openModal('contributeGoalOverlay');
    }
  });

  document.getElementById('goalForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const editId = document.getElementById('editGoalId').value;
    const name = document.getElementById('goalNameInput').value.trim();
    const targetAmountMinor = Math.round(Number(document.getElementById('goalTargetInput').value) * 100);
    const savedAmountMinor = Math.round(Number(document.getElementById('goalSavedInput').value || 0) * 100);
    const linkedAccountId = document.getElementById('goalLinkedAccount').value || null;
    const targetDate = document.getElementById('goalTargetDateInput').value || null;
    const color = document.getElementById('goalColorInput').value || '#10b981';

    if (!name || !Number.isInteger(targetAmountMinor) || targetAmountMinor <= 0 || !Number.isInteger(savedAmountMinor) || savedAmountMinor < 0) {
      showToast('Please enter a valid goal name and target amount.', true);
      return;
    }

    const btn = document.getElementById('saveGoalBtn');
    await withButtonLoading(btn, 'Saving…', async () => {
      try {
        const res = await apiFetch(editId ? `/api/goals/${editId}` : '/api/goals', {
          method: editId ? 'PATCH' : 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name,
            targetAmountMinor,
            savedAmountMinor,
            linkedAccountId,
            targetDate,
            color,
          }),
        });
        if (!res.ok) {
          showToast(await readErrorMessage(res, 'Could not save savings goal.'), true);
          return;
        }
        closeModal('goalModalOverlay');
        showToast(editId ? 'Savings goal updated.' : `Added goal "${name}".`);
        await fetchDashboard();
      } catch (err) {
        handleActionError(err, 'Could not save savings goal.');
      }
    });
  });

  document.getElementById('deleteGoalBtn')?.addEventListener('click', async (e) => {
    const editId = document.getElementById('editGoalId').value;
    if (!editId) return;
    const goalName = document.getElementById('goalNameInput').value.trim() || 'this goal';
    const confirmed = await confirmDialog({
      title: `Remove "${goalName}"?`,
      message: 'This archives the goal progress card. Any existing wallet transfers stay intact.',
      confirmText: 'Remove Goal',
      tone: 'danger',
    });
    if (!confirmed) return;

    await withButtonLoading(e.currentTarget, 'Removing…', async () => {
      try {
        const res = await apiFetch(`/api/goals/${editId}`, { method: 'DELETE' });
        if (!res.ok) {
          showToast(await readErrorMessage(res, 'Could not remove savings goal.'), true);
          return;
        }
        closeModal('goalModalOverlay');
        showToast('Savings goal removed.');
        await fetchDashboard();
      } catch (err) {
        handleActionError(err, 'Could not remove savings goal.');
      }
    });
  });

  document.getElementById('contributeGoalForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const goalId = document.getElementById('contributeGoalId').value;
    const amountMinor = Math.round(Number(document.getElementById('contributeGoalAmount').value) * 100);
    const sourceAccountId = document.getElementById('contributeGoalSource').value || null;
    const occurredOn = document.getElementById('contributeGoalDate').value || state.referenceDate;
    const note = document.getElementById('contributeGoalNote').value.trim();

    if (!goalId || !Number.isInteger(amountMinor) || amountMinor <= 0) {
      showToast('Please enter a valid positive amount.', true);
      return;
    }

    const btn = document.getElementById('confirmContributeGoalBtn');
    await withButtonLoading(btn, 'Adding…', async () => {
      try {
        const res = await apiFetch(`/api/goals/${goalId}/contribute`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ amountMinor, sourceAccountId, occurredOn, note }),
        });
        if (!res.ok) {
          showToast(await readErrorMessage(res, 'Could not add funds to goal.'), true);
          return;
        }
        closeModal('contributeGoalOverlay');
        showToast(sourceAccountId ? `Transferred ${formatMoney(amountMinor)} to goal.` : `Added ${formatMoney(amountMinor)} to goal.`);
        await fetchDashboard();
      } catch (err) {
        handleActionError(err, 'Could not add funds to goal.');
      }
    });
  });
}
